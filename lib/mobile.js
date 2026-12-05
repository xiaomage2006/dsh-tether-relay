/**
 * 手机端（mobile role）：把「远程会话」透明地接到本机的会话服务上。
 *
 * ## 关键约束
 *
 * **这里不创建本地会话、不写会话日志、不复制事件到磁盘。**
 * 所有数据现取现用：前端要列表就转发 `list`，要内容就转发 `read`，要发消息就转发 `prompt`。
 *
 * 旧方案之所以要维护 seq 校准、turn 闭合这些东西，是因为它在本地存了一份副本，
 * 副本必须和源逐字段一致；这里没有副本，那些问题就不存在。
 *
 * ## 为什么包装的是服务方法而不是 RPC
 *
 * 前端最终都要经过 `sessionController` / `sessionQuery` 取数据。在服务层拦截，
 * 不需要知道 RPC 端点的命名空间，也不用猜测 gateway 的仲裁顺序，行为更可预期。
 */

import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { wireLog } from './log.js';

/** 会话打开期间的刷新间隔。quick tunnel 没有 SSE，只能定时拉。 */
const WATCH_POLL_MS = 5_000;

/** 探测失败结果的缓存时间：这段时间内同一个 id 不再重复问电脑。 */
const PROBE_TTL_MS = 30_000;

/**
 * 打开 follow 时最多等电脑连接多久。
 *
 * 前端几乎总是在电脑连上**之前**就订阅了会话流（实测：订阅在 +0 秒，
 * 电脑 +8 秒才连上）。这段窗口里问电脑必然失败，如果就此把会话判成
 * 本地，这条流会一直读本机的空日志——现象就是「消息发出去了，回复永远
 * 不出现」。所以这里给它一个有限的等待时间，等连接建立后再判归属。
 *
 * 只对「本地没有活会话」的 id 生效：真正开着的本地会话立刻就走本地，
 * 不会因为这段等待而卡住界面。
 */
const FOLLOW_WIRE_WAIT_MS = 15_000;

/**
 * 只在开机后这段时间内才做上面的等待（毫秒）。
 *
 * 「订阅早于连接」这个竞态只在**启动瞬间**发生：前端一加载就订阅，
 * 而电脑要几秒后才连上。启动过一次之后电脑若还没连上，那就是它真的
 * 不在线，这时再等 15 秒只会让用户每次点开会话都白等——所以过了这个
 * 窗口就不再等，直接按本地处理。
 */
const FOLLOW_WIRE_WAIT_WINDOW_MS = 120_000;

/** 本进程开始运行的时间，用于上面的窗口判断。 */
const INSTALLED_AT = Date.now();

/** 等待连接时的轮询间隔。 */
const WIRE_POLL_MS = 250;

/** 连续失败几次就认为电脑地址已经变了。5 次 × 2 秒 = 10 秒。 */
const STALE_AFTER_FAILURES = 5;

/**
 * 打开远程会话时先取多少条消息。
 *
 * **必须是整个日志的规模，不能只取尾部窗口。**
 *
 * 原因：网关的 `paginate()`（`history.ts:139-152`）把 **seq 当数组下标**用：
 *
 *     const end = Math.min(throughSeq + 1, ...)
 *     for (let index = end - 1; index >= 0; index--) {
 *       const event = events[index]        // ← 下标是 seq
 *       ... event.type ...
 *     }
 *
 * 它从 `end-1` 往下扫，只有凑满 `maxMessages` 条 message（或 2 个 turn/start）
 * 才会 break。真实客户端传的是 `maxMessages: 500`（`session.ts:55`
 * HISTORY_PAGE_OPTIONS），而只含 50 条 message 的尾部窗口凑不满 500，
 * 循环会一路扫到 index=0 —— 那里是空洞，读 `.type` 立刻崩：
 * `Cannot read properties of undefined (reading 'type')`。
 *
 * 实测（会话 session-ee86a0bc，708 条事件）：
 *   maxMessages=50  → 271 条，seq 437~707，**前面是洞** → 崩
 *   maxMessages=500 → 708 条，seq 0~707，**从 0 连续** → 正常，7.8~15s / 2.1MB
 */
const TAIL_PAGE_MESSAGES = 500;

/**
 * 观察期间轮询用的窗口。
 *
 * 只要够更新界面即可，**不能**用 TAIL_PAGE_MESSAGES 那个规模：一次 8~15 秒，
 * 而轮询间隔只有 5 秒（WATCH_POLL_MS），请求必然堆积、永远跑不完。
 */
const TAIL_POLL_MESSAGES = 50;

/**
 * 从电脑返回的数据造一个 observation。
 *
 * 形状必须与 `sessionQuery.read()` 的返回值一致，前端才会照常渲染：
 * `{source, header, inheritedEventCount, events, cursor, retain, [Symbol.dispose]}`。
 *
 * `events` 用 getter：长轮询把新事件写进 `liveEvents` 后，前端再读就是最新的。
 *
 * @param {any} payload 电脑端返回的快照。
 * @param {() => any[]} liveEvents 返回当前事件数组的函数。
 * @returns {any} 可交给前端的 observation。
 */
/**
 * 把一次远程读的结果包成引擎认识的 observation lease。
 *
 * ## projections 和 inheritedEventCount 不是可选的
 *
 * 网关打开历史时会调 `history/controller.ts:234` 的 `projections()`：
 *
 *     const snapshot = observation.projections
 *     if (snapshot === undefined) throw new RemoteError('session/projections-unavailable', ...)
 *
 * 也就是说**少了 projections 就直接抛**，前端 `doOpen` 接住后置
 * `openState='error'`，用户看到的就是「历史加载失败」。
 * `inheritedEventCount` 则被 `validateAddress` 当身份校验的一部分用
 * （`history.ts:66-99`），缺了会走另一条报错。
 *
 * 所以这两个字段必须一路从电脑端带到这里，不能中途丢。
 *
 * @param {any} payload 电脑端返回的快照。
 * @param {() => any} liveEvents 取当前事件数组的回调。
 * @returns {any} lease。
 */
function makeObservation(payload, liveEvents) {
	let reads = 0;
	const lease = () => ({
		source: 'prepared',
		header: payload.header,
		inheritedEventCount: payload.inheritedEventCount ?? 0,
		get events() {
			// 探针：网关和前端都会读 events，读几次、拿到多大一目了然。
			// 排查「历史加载失败」时，只看到「失败了」而没有这条，
			// 就分不清是根本没读，还是读了之后在别处崩。
			const value = liveEvents();
			reads++;
			if (reads <= 3) wireLog(`[obs] events 第 ${reads} 次读取 → ${Array.isArray(value) ? value.length + ' 项' : typeof value}`);
			return value;
		},
		cursor: payload.cursor,
		// 关键：原样透出，缺失时保持 undefined（让网关照旧报它自己的错，
		// 而不是我们伪造一个空投影把状态藏起来）。
		projections: payload.projections,
		// assistant 流基线。客户端 `transport.ts:221` 在快照帧上要求它存在
		// （`assistantStream: true` 是它自己请求的），否则抛
		// `gateway/internal ... omitted its opted-in opening baseline`。
		// 电脑端有就转传；没有时保持 undefined，由 Host 自己的
		// assistantListener 去补（那条路用真实 ctx，不经过这个代理）。
		assistantStream: payload.assistantStream,
		retain: () => lease(),
		[Symbol.dispose]: () => {}
	});
	return lease();
}

/**
 * 把异常连同**堆栈**一起写进 wire.log。
 *
 * 为什么需要：`wire.log` 原来只记 `error.message`，于是
 * 「Cannot read properties of undefined (reading 'type')」这种话
 * 根本看不出是哪一行、哪个对象是 undefined——只能靠读源码反推。
 * 堆栈一到手就能直接定位，不用再猜。
 *
 * @param {string} where 触发位置。
 * @param {any} error 异常。
 */
function logStack(where, error) {
	const stack = error instanceof Error && typeof error.stack === 'string'
		? error.stack.split('\n').slice(0, 6).join(' | ')
		: String(error);
	wireLog(`${where}: ${error instanceof Error ? error.message : String(error)} <<${stack}>>`);
}

/**
 * 安装手机端代理。
 *
 * @param {any} ctx 插件上下文。
 * @param {import('./client.js').WireClient} wire 电脑端客户端。
 * @returns {() => void} 卸载函数（恢复被包装的方法）。
 */
export function installMobileProxy(ctx, wire, askQueue, onStale) {
	/** @type {Set<string>} 已知的远程会话 id */
	const remoteIds = new Set();
	/**
	 * 没能装上的包装。
	 *
	 * 装不上不是致命错误（缺一个服务还能跑其余部分），但**必须说出来**：
	 * 之前那句「代理已安装」是无条件打的，包装被跳过时日志照样报成功，
	 * 于是「侧边栏是空的」会让人往网络、协议、渲染方向查，全查错。
	 * @type {string[]}
	 */
	const skipped = [];
	/** 电脑是不是连上了。只在配对/重连成功后置位，用来决定新建会话往哪边放。 */
	let linked = false;
	/** 新建会话时 DSH 会先写这几类事件，除此之外都不算"空"。 */
	const INIT_ONLY_TYPES = new Set(['permission/preset', 'sandbox/mode', 'approval/policy']);
	// 远程会话要挂到一个**真实存在**的工作区上。伪造一个 id 塞进 baseline 是不行的：
	// 客户端会拿它去建会话，服务端反手就是 workspace/not-found。
	/**
	 * 电脑端每个工作区目录在平板这边对应的占位工作区 id。
	 *
	 * 键是电脑上的目录（`cwd`），值是平板本地的 workspaceId。
	 *
	 * 为什么要按目录分：平板侧边栏要按「电脑/某工作区」分组显示，并且在哪个
	 * 分组下新建会话就落到那个电脑目录里。而 `workspace/create` 只接受
	 * **平板本地真实存在**的目录（`dsh-workspace/src/index.ts:264-267`
	 * 会先 `realpath` 再 `stat().isDirectory()`），`C:\Users\<用户名>\...` 在平板上
	 * 根本不存在。所以给每个电脑目录在平板本地建一个占位目录，用它登记工作区，
	 * 再把电脑那边的会话注入到对应分组。
	 * @type {Map<string, string>}
	 */
	const workspaceByCwd = new Map();
	/**
	 * 电脑端工作区目录 → 显示名的缓存。
	 *
	 * 名字取电脑端真实工作区标题（default-workspace / DNADrop / readingpaper），
	 * 拼成「电脑/xxx」；拿不到标题时退化成目录最后一级。
	 * @type {Map<string, string>}
	 */
	const nameByCwd = new Map();
	/** @type {Map<string, {header: any, events: any[], cursor: number, inheritedEventCount: number}>} 远程会话的内存快照 */
	const snapshots = new Map();
	// 轮询拿到的最新尾部（前面可能是洞，**不能**交给 paginate）。
	// 只用于让界面看到「agent 正在干活」，和主快照分开存。
	const tails = new Map();
	/**
	 * 远程会话的列表元数据（标题、目录、更新时间）。
	 *
	 * 和 `snapshots` 分开是因为两者寿命差很远：元数据一次 `/list` 就有，
	 * 快照要等真正打开会话才建立。之前 `listSessions` 只认快照，于是
	 * 「刚连上、还没点开任何会话」那段窗口里它一条都吐不出来，前端认为
	 * 那些 id 没有对应记录，整批丢掉——这正是侧边栏空白的直接原因。
	 * @type {Map<string, {title?: string, cwd?: string, updatedAt?: number}>}
	 */
	const remoteMeta = new Map();
	/** @type {Map<string, {remote: boolean, until: number}>} 探测结果负缓存，防止重复试探本地 id */
	const probes = new Map();
	/** @type {Set<string>} 电脑端明确回过「会话不存在」的 id。 */
	const missing = new Set();
	/**
	 * 用户在平板本地新建、明确不转发的会话 id。
	 *
	 * 存在的理由：`promoteIfEmpty` 原本会在本地空会话发出第一条消息时把它
	 * 升级成远程会话。那条逻辑是为**老数据**准备的（插件装上之前就在平板上
	 * 建好、一直没说话的会话），但它同样会命中用户刚新建的本地会话——于是
	 * 前一秒刚在平板上建好的会话，一开口就被拽到电脑上跑。
	 *
	 * `wrapCreate` 走本地分支时把 id 记在这里，`promoteIfEmpty` 见到就绕开。
	 * 只有进程内新建的会话会被记住；插件装上之前的老会话照旧可以升级。
	 * @type {Set<string>}
	 */
	const localOnly = new Set();
	/**
	 * 会话归属判定缓存：id → true（远程）/ false（本地）。
	 *
	 * 结论来自会话日志头部的 cwd，本来就不会变，所以永久缓存。
	 * 缓存的意义在于 `isRemote` 被调用得非常频繁（follow 打开、每次 prompt、
	 * 每次 page），而 `readSession` 要把整份日志解压重放一遍。
	 * @type {Map<string, boolean>}
	 */
	const corpusOwner = new Map();
	/** @type {Map<string, Promise<boolean | undefined>>} 同一 id 并发判定时只读一次盘。 */
	const corpusPending = new Map();
	/** 是否已经用 `listSessions()` 批量填过归属表。 */
	let corpusBulkDone = false;
	/** @type {Promise<void> | null} 批量填充进行中的任务。 */
	let corpusBulkPending = null;
	const restores = [];
	/**
	 * 每条活着的 follow 流各登记一个「请重放」回调。
	 *
	 * 存在的理由：订阅建立时电脑还没连上，首帧 baseline 注入的是空集合；
	 * 远程 id 是之后才拉齐的。没有这个口子，那一帧就永远停在前端内存里，
	 * 表现在界面上就是「侧边栏仍然没有电脑端会话」。
	 * @type {Set<() => void>}
	 */
	const replaySinks = new Set();

	/**
	 * 上一次播报给前端的「谁在跑」，`sessionId → boolean`。
	 *
	 * 为什么要在本地记一份：`/poll` 只在 running **变化时**才提前返回，
	 * 其余时候挂到超时后照样返回完整快照。同一个值会被反复带回来，
	 * 不比对就每轮都发一次，前端每帧都要重算侧边栏。
	 *
	 * 放在工厂作用域而不是 `startAskLoop` 里：消费它的 `announceRunning`
	 * 定义在外面，放里面会取不到（`node --check` 查不出这种错）。
	 *
	 * @type {Map<string, boolean>}
	 */
	const lastRunning = new Map();

	/**
	 * 判断一个 id 是否属于远程。
	 *
	 * 三级判定，顺序不能变：
	 * 1. 已知远程 → 是（最常见路径，零开销）
	 * 2. 本地活会话里有 → 不是（绝不抢本地会话）
	 * 3. 都不确定 → 向电脑探一次。前端可能按 id 直接打开（深链、恢复上次会话），
	 *    此时它还没经过 `list`，不探测的话会被误判成本地而报"会话不存在"。
	 *
	 * 探测结果进负缓存，避免前端连续尝试一堆本地 id 时把电脑打爆。
	 *
	 * @param {string} sessionId 会话 id。
	 * @returns {Promise<boolean>} 是否远程。
	 */
	async function isRemote(sessionId) {
		// **先看本地会话日志里记的 cwd**，这一步必须排在 `remoteIds` 前面。
		//
		// `remoteIds` 只在内存里，进程一重启就空；而旧版 `wrapCreate` 是
		// 无条件转发的，于是**在平板上本地新建**的会话也被登记到电脑，
		// 重启后从 `/list` 又回到 `remoteIds`，此后永远当远程用。
		// 这就是「平板本地新建的会话还是在电脑端跑」的全部原因——
		// 光改 `wrapCreate` 只能管住本次启动之后新建的会话，管不住已经
		// 被污染的旧 id（实测 session-44f8cb43 就是这种）。
		// 本地日志是持久的，正好用来推翻内存里的错误结论。
		const byCorpus = await remoteByCorpus(sessionId);
		if (byCorpus === false) {
			if (remoteIds.delete(sessionId)) {
				wireLog(`[mobile] 会话 ${sessionId} 的本地目录是平板路径，改回本地执行`);
			}
			return false;
		}
		if (remoteIds.has(sessionId)) return true;
		// 本地日志落在占位目录下 = 我们替电脑端工作区建的会话 → 远程。
		// 这一条不需要电脑在线就能判，因此 follow 在连上电脑之前
		// 也能正确认出远程会话（见 wrapFollow 里的连接等待）。
		if (byCorpus === true) return true;
		if (ctx.sessions?.get?.(sessionId) !== undefined) return false;
		// 电脑端已经明确说过这个 id 不存在：不是远程会话，也不必再问一次。
		// 这类 id 多半是平板本地残留或深链里的脏值，反复探测只会刷日志。
		if (missing.has(sessionId)) return false;

		const probe = probes.get(sessionId);
		if (probe !== undefined && probe.until > Date.now()) return probe.remote;

		try {
			await refresh(sessionId);
			probes.delete(sessionId);
			return true;
		} catch (error) {
			// 电脑端说「没这个会话」，就别再当缓存过期的临时失败处理：
			// 记进 missing，之后直接短路，不再每轮都去问一次。
			if (isMissingSession(error, sessionId)) {
				missing.add(sessionId);
				wireLog(`[mobile] 电脑上没有会话 ${sessionId}，不再探测`);
			}
			probes.set(sessionId, { remote: false, until: Date.now() + PROBE_TTL_MS });
			return false;
		}
	}

	/**
	 * 从一条会话的 cwd 判断它该归电脑还是归平板。
	 *
	 * 平板和电脑的路径不可能互相冒充，所以这条判据很硬：
	 * - 落在 `PLACEHOLDER_ROOT` 下 → 我们替电脑端工作区建的会话，远程；
	 * - Windows 盘符（`C:\`、`D:/` 之类）→ 电脑自己的路径，远程；
	 * - 其余绝对路径（`/storage/...`、`/data/...`）→ 平板的路径，本地。
	 *
	 * 拿不准就返回 undefined，绝不硬判：宁可让原有逻辑继续走，
	 * 也不能因为一个模糊的路径把用户的会话判到错的一边。
	 *
	 * @param {string} cwd 会话日志里记的工作目录。
	 * @returns {boolean | undefined} true 远程，false 本地，undefined 未知。
	 */
	function ownerFromCwd(cwd) {
		if (typeof cwd !== 'string' || cwd === '') return undefined;
		if (cwd.startsWith(PLACEHOLDER_ROOT)) return true;
		// Windows 绝对路径：盘符 + 分隔符。
		if (/^[a-zA-Z]:[\\/]/.test(cwd)) return true;
		// 平板的绝对路径。
		if (cwd.startsWith('/')) return false;
		return undefined;
	}

	/**
	 * 按**本地会话日志里记的 cwd** 判断这个 id 到底该归谁执行。
	 *
	 * ## 为什么需要它
	 *
	 * `remoteIds` 是内存态，进程重启即清空；而电脑端 `/list` 会把它那边
	 * 登记过的 id 全部吐回来。旧版 `wrapCreate` 无条件转发，于是
	 * **在平板上本地新建**的会话也被登记到了电脑——重启后它从 `/list`
	 * 重新进入 `remoteIds`，从此每条消息都发给电脑。这就是
	 * 「平板本地新建的会话，还是在电脑端运行」的机械原因。
	 *
	 * 光改 `wrapCreate` 只对本次启动之后新建的会话有效，管不住已经被
	 * 污染的旧 id（实测 session-44f8cb43 正是这种）。会话日志是持久的，
	 * 用它来推翻内存里的错误结论才是一次性、彻底的。
	 *
	 * ## 判据
	 *
	 * 每个会话的 `session.v4.jsonl` 头部都有一个 `cwd`：
	 * - 落在 `PLACEHOLDER_ROOT`（本插件替电脑端工作区建的占位目录）下 → 远程；
	 * - 是别的路径（例如平板自己的 `Download/...`）→ 本地，哪怕 `remoteIds` 里有它；
	 * - 读不到 / 没有 cwd → 不知道，返回 undefined，交给原有逻辑继续判断。
	 *
	 * 平板和电脑的路径不可能互相冒充：电脑是 `C:\...`，平板是 `/storage/...`。
	 *
	 * @param {string} sessionId 会话 id。
	 * @returns {Promise<boolean | undefined>} true 远程，false 本地，undefined 未知。
	 */
	async function remoteByCorpus(sessionId) {
		if (typeof sessionId !== 'string' || sessionId === '') return undefined;
		if (corpusOwner.has(sessionId)) return corpusOwner.get(sessionId);
		// 同一轮里 `isRemote` 会被 follow / prompt / page 一起问，别重复读盘。
		if (corpusPending.has(sessionId)) return corpusPending.get(sessionId);
		// 先用「一次列全部」把整张归属表填好再查。
		//
		// `readSession` 要把整份日志解压重放一遍，几十条会话逐个读会明显拖慢
		// 首屏；`listSessions()` 只取每份日志的头部（含 cwd），一次就读完。
		// 实测 `/list` 一次带 21 条远程会话，逐个 readSession 是不可接受的。
		if (corpusBulkDone === false && !corpusBulkPending) {
			corpusBulkPending = (async () => {
				try {
					const records = await ctx.sessionQuery?.listSessions?.();
					if (Array.isArray(records)) {
						for (const record of records) {
							const id = record?.header?.id;
							const cwd = record?.header?.cwd;
							if (typeof id !== 'string' || id === '') continue;
							if (typeof cwd !== 'string' || cwd === '') continue;
							const verdict = ownerFromCwd(cwd);
							if (verdict === undefined) continue;
							corpusOwner.set(id, verdict);
						}
					}
					corpusBulkDone = true;
				} catch {
					// 列不出来就先算了，下面还有单条兜底。
				} finally {
					corpusBulkPending = null;
				}
			})();
			await corpusBulkPending;
			if (corpusOwner.has(sessionId)) return corpusOwner.get(sessionId);
		}
		const task = (async () => {
			try {
				const snapshot = await ctx.sessionQuery?.readSession?.(sessionId);
				const cwd = snapshot?.session?.cwd;
				if (typeof cwd !== 'string' || cwd === '') return undefined;
				const verdict = ownerFromCwd(cwd);
				if (verdict === undefined) return undefined;
				corpusOwner.set(sessionId, verdict);
				return verdict;
			} catch {
				// 日志还没落盘（刚建好、或纯内存会话）时读不到，属正常，
				// 不缓存成「未知」，好让下一轮再试。
				return undefined;
			}
		})();
		corpusPending.set(sessionId, task);
		try {
			return await task;
		} finally {
			corpusPending.delete(sessionId);
		}
	}

	/**
	 * 判断一个错误是不是「电脑端明确说这个会话不存在」。
	 *
	 * 不能只看 `code === 'not-found'`：路由不存在、文件不存在也回同一个 code。
	 * 区别在消息里带不带这个会话 id——这是服务端唯一稳定的区分方式。
	 *
	 * @param {any} error 抛出的错误。
	 * @param {string} sessionId 会话 id。
	 * @returns {boolean} 是否确认不存在。
	 */
	function isMissingSession(error, sessionId) {
		if (error?.code !== 'not-found') return false;
		return String(error?.message ?? '').includes(sessionId);
	}

	/**
	 * 投影缓存的有效期。
	 *
	 * 投影来自 `/list` 的**完整模式**（1 MB 左右、公网 6–9 秒），不能每次打开
	 * 会话都拉一遍。两分钟内复用同一份：标题、cwd 这类值的实时性要求本来
	 * 就不高，而 `/page` 每 5 秒的轮询会走这里的缓存，不会额外付钱。
	 */
	const PROJECTION_TTL_MS = 120_000;

	/** sessionId → `{projections, at}`。 */
	const projectionBySession = new Map();

	/** 进行中的整份列表请求：多 个会话同时打开时只拉一次 1 MB。 */
	let projectionFetch = null;
	let projectionFetchAt = 0;

	/**
	 * 取某个会话的投影快照。
	 *
	 * ## 为什么投影要从 `/list` 拿，而不是从 `/page`
	 *
	 * 网关打开历史时（`web/controller.ts:50`）同步调用
	 * `projections(observation)`，而它在 `observation.projections === undefined`
	 * 时**直接抛** `session/projections-unavailable`（`history/controller.ts:234`）。
	 * 前端 `doOpen` 接住就置 `openState='error'`，界面上是「历史加载失败」。
	 *
	 * 而 `/page` 和 `/read` 都**不带** projections（实测：`/read` 走
	 * `readSession()`，那是 `corpus.load()`，根本不计算投影）。所以不能指望它们。
	 *
	 * 但 `/list` 的**完整模式**（body `{}`，不是 `{lean:true}`）里每一项都带
	 * `projections: {kind, asOfSeq, values}`——实测 40/40 项都有，字段形状正好
	 * 就是网关要的 `ProjectionSnapshot`。于是投影从列表里取，按会话缓存。
	 *
	 * @param {string} sessionId 会话 id。
	 * @returns {Promise<any>} 投影快照；拿不到就是 `undefined`。
	 */
	async function projectionsFor(sessionId) {
		const hit = projectionBySession.get(sessionId);
		if (hit !== undefined && Date.now() - hit.at < PROJECTION_TTL_MS) return hit.projections;
		const now = Date.now();
		if (projectionFetch === null || now - projectionFetchAt > PROJECTION_TTL_MS) {
			projectionFetchAt = now;
			// 整份列表给**所有**会话共用一份，所以存进 Map 而不是只返回这一个。
			projectionFetch = (async () => {
				try {
					const payload = await wire.request('list', {}, { signal: AbortSignal.timeout(20_000) });
					const sessions = payload?.sessions;
					const items = Array.isArray(sessions)
						? sessions
						: (Array.isArray(sessions?.items) ? sessions.items : []);
					const at = Date.now();
					let cached = 0;
					for (const item of items) {
						if (item?.sessionId === undefined || item.projections === undefined) continue;
						projectionBySession.set(item.sessionId, { projections: item.projections, at });
						cached += 1;
					}
					wireLog(`[mobile] 投影已缓存 ${cached} 条（整份列表，共 ${items.length} 项）`);
				} catch (error) {
					// 投影拿不到**不能**让打开会话整个失败：宁可让网关报它自己的
					// projections-unavailable（至少日志里能对得上），也不要在这里抛。
					wireLog(`[mobile] 拉投影失败: ${error?.message ?? error}`);
				} finally {
					projectionFetch = null;
				}
			})();
		}
		await projectionFetch;
		return projectionBySession.get(sessionId)?.projections;
	}

	/**
	 * 给快照补上投影（若还没有）。
	 *
	 * ## 为什么**不能**在这里等
	 *
	 * 投影的唯一来源是 `/list` 完整模式，实测 1 MB / 6.6–14 秒。而打开会话本身
	 * 已经要 `/page` 2–8 秒。如果这里同步等一次列表，打开一个大会话就要
	 * 20 秒以上，正好撞上超时，用户看到的是「一直转圈」或直接失败——
	 * 那就把「历史加载失败」换成了另一种失败，等于没修好。
	 *
	 * 所以分两种情况：
	 *   - 缓存里有（列表就绪时预热过，或本次已经拉过）→ 立刻补上，零成本
	 *   - 缓存里没有 → **不等**，后台拉一次；本次 observation 先不带投影。
	 *     代价是「冷启动后第一次打开会话仍可能失败」，所以真正的解法是
	 *     `announceRemoteSessions` 之后那次预热——正常使用下缓存早就填好了。
	 *
	 * 直接**原地写回** `snapshot`：`snapshots` 里存的是同一个对象，写回去之后
	 * 后续每 5 秒的 `refresh()` 会通过 `known?.projections` 继承到它。
	 *
	 * @param {any} snapshot 会话快照。
	 * @param {string} sessionId 会话 id。
	 * @returns {any} 同一个快照对象。
	 */
	function ensureProjections(snapshot, sessionId) {
		if (snapshot?.projections !== undefined) return snapshot;
		const hit = projectionBySession.get(sessionId);
		if (hit !== undefined && Date.now() - hit.at < PROJECTION_TTL_MS) {
			snapshot.projections = hit.projections;
			return snapshot;
		}
		// 缓存没有：后台补，不阻塞本次打开。
		void projectionsFor(sessionId).then((projections) => {
			if (projections === undefined || snapshot.projections !== undefined) return;
			snapshot.projections = projections;
			// 写回快照之后，下一次 refresh() 就会通过 known?.projections 带上它，
			// 用户再点一次这个会话就能正常打开了。
			wireLog(`[mobile] 投影补齐 ${sessionId}（asOfSeq=${projections.asOfSeq}），下次打开即生效`);
		}).catch(() => {});
		return snapshot;
	}

	/**
	 * 刷新远程会话的内存快照。
	 * @param {string} sessionId 会话 id。
	 * @returns {Promise<any>} 快照。
	 */
	async function refresh(sessionId, mode = 'open') {
		// **两种模式不能混用**：
		//   'open'  —— 打开会话，网关要 `paginate` 整份连续日志，必须一次要够。
		//   'tail'  —— 观察期间轮询，只要最近一段拿来更新界面。
		const size = mode === 'open' ? TAIL_PAGE_MESSAGES : TAIL_POLL_MESSAGES;
		let page;
		try {
			page = await wire.page(sessionId, {
				maxMessages: size,
				// turnWindow 必须跟 maxMessages 同量级：留小值的话，扫满就截断，
				// 拿回来的又只是一段尾部窗口，前面的洞照样崩。
				turnWindow: { minMessages: size, minTurns: 2 }
			});
		} catch (error) {
			// 分页端点是后加的：对面还是老版本时没有这条路由，会回 not-found，
			// 这时退回整份读是对的，免得一个版本差就把「打不开会话」变成
			// 「列表里少一个会话」。
			//
			// 但**会话本身不存在**也回 not-found，两者不能混：那时再整份读一次
			// 必然也是 404，等于把一个脏 id 的代价翻倍。靠消息区分——
			// 路由缺失是「未知路径」，会话缺失带的是会话 id。
			const text = String(error?.message ?? '');
			if (isMissingSession(error, sessionId)) throw error;
			wireLog(`[mobile] 分页读取不可用，退回整份读取: ${text}`);
			page = undefined;
		}
		if (page === undefined || page === null) {
			const payload = await wire.read(sessionId);
			const snapshot = {
				header: payload.header,
				// 整份读同样要摊开：seq 有缺口时（例如继承/裁剪过的日志）也一样。
				events: alignBySeq(Array.isArray(payload.events) ? payload.events : []),
				cursor: typeof payload.cursor === 'number' ? payload.cursor : -1,
				inheritedEventCount: payload.inheritedEventCount ?? 0,
				projections: payload.projections,
				// 电脑端若带了 assistant 流基线就一并转传；没有就保持 undefined，
				// 由 Host 自己的 assistantListener 去补（那是真实 ctx，不经过我）。
				assistantStream: payload.assistantStream,
				hasMore: false
			};
			snapshots.set(sessionId, snapshot);
			remoteIds.add(sessionId);
			linked = true;
			// 整份读回来的 payload 通常也不带投影（`readSession()` 不算投影），
			// 所以这里统一补齐——否则网关打开历史照样抛。
			return ensureProjections(snapshot, sessionId);
		}
		// records 里每项是 {seq, event}，前端要的是裸事件数组。
		// 注意 `alignBySeq`：网关的 `paginate()` 用 seq 当下标，尾部窗口必须摊开。
		const events = alignBySeq(
			Array.isArray(page.records)
				? page.records.map((record) => record?.event).filter((event) => event !== undefined)
				: []
		);
		const known = snapshots.get(sessionId);
		// 分页结果不带 inheritedEventCount / projections，沿用上一次已知的值，
		// 免得刷新一次就把会话的继承计数抹成 0。投影由 projectionsFor() 从
		// `/list` 完整模式补（`/page` 本身不计算投影）。
		const snapshot = {
			header: page.header ?? known?.header,
			events,
			cursor: typeof page.cursor === 'number' ? page.cursor : -1,
			inheritedEventCount: page.inheritedEventCount ?? known?.inheritedEventCount ?? 0,
			projections: page.projections ?? known?.projections,
			assistantStream: page.assistantStream ?? known?.assistantStream,
			hasMore: page.hasMore === true
		};
		// **轮询结果不覆盖主快照**。
		//
		// 'tail' 模式拿到的只是一段尾部窗口（前面是洞）。如果拿它覆盖
		// snapshots 里那份「从 0 连续」的完整日志，下一次打开会话时
		// `paginate` 又会扫进洞里崩掉——等于把刚修好的毛病重新种回去。
		// 所以轮询只更新「观察用的那份」，主快照保持完整。
		if (mode === 'open') snapshots.set(sessionId, snapshot);
		else tails.set(sessionId, snapshot);
		remoteIds.add(sessionId);
		linked = true;
		if (mode !== 'open') return snapshot;
		return ensureProjections(snapshot, sessionId);
	}

	/**
	 * 把「尾部事件窗口」摊成**按 seq 对齐**的数组。
	 *
	 * ## 为什么必须这样
	 *
	 * 网关的 `history.ts:143-144` 里，`paginate()` 是拿 **seq 当数组下标**用：
	 *
	 *     const end = Math.min(throughSeq + 1, ...)
	 *     for (let index = end - 1; index >= 0; index--) {
	 *       const event = events[index]        // ← 下标是 seq，不是位置
	 *       ... event.type ...
	 *     }
	 *
	 * 也就是说 `observation.events` 必须是「`events[seq]` 就是 seq 那条事件」的
	 * 样子，前面留空才是正常形态。
	 *
	 * 而 `/page` 为了防超时是**尾部优先**的，只回 271 条（实测 seq 437~707）。
	 * 直接把这个数组交出去，`events[0]` 是 seq=437 的那条，`events[100]`
	 * 压根不存在——`paginate` 一读 `.type` 就崩。实测复现的报错正是：
	 *
	 *     Cannot read properties of undefined (reading 'type')
	 *
	 * 所以这里按 seq 回填，缺口留 `undefined`。`paginate` 从尾部往前扫，
	 * 扫到缺口（`cut` 归零）就自然停住并置 `hasMore=true`，正是我们要的
	 * 「先给最近的一段，其余按需再拉」。
	 *
	 * @param {any[]} events 顺序事件，可能只是尾部一段。
	 * @returns {any[]} 以 seq 为下标的数组。
	 */
	function alignBySeq(events) {
		if (!Array.isArray(events) || events.length === 0) return [];
		// 已经对齐就原样返回，避免每次刷新都重建大数组。
		let last = -1;
		let aligned = true;
		for (const event of events) {
			const seq = event?.seq;
			if (typeof seq !== 'number' || seq < 0) continue;
			if (seq <= last) { aligned = false; break; }
			last = seq;
		}
		if (aligned && events[0]?.seq === 0) return events;
		let max = -1;
		for (const event of events) {
			const seq = event?.seq;
			if (typeof seq === 'number' && seq > max) max = seq;
		}
		if (max < 0) return [];
		const out = new Array(max + 1);
		for (const event of events) {
			const seq = event?.seq;
			// `new Array(n)` 本身是稀疏的，显式写 undefined 更清楚：这里就是空洞。
			if (typeof seq === 'number' && seq >= 0) out[seq] = event;
		}
		return out;
	}

	/**
	 * 把 `list()` 的返回值统一成摘要数组。
	 *
	 * 真实引擎返回的是分页对象 `{items: [...]}`（实测），而单元测试里的假实现
	 * 返回裸数组。两种都得认——只认一种的话，`.map` 会直接抛异常，
	 * 连本地会话都一起消失，症状是"整个会话列表空了"。
	 *
	 * @param {any} value 原返回值。
	 * @returns {any[]} 摘要数组。
	 */
	function toItems(value) {
		if (Array.isArray(value)) return value;
		if (Array.isArray(value?.items)) return value.items;
		return [];
	}

	/**
	 * 把合并后的数组装回原返回值的形状，保持对外契约不变。
	 *
	 * @param {any} original 原返回值。
	 * @param {any[]} items 合并后的摘要。
	 * @returns {any} 与 `original` 同形状的结果。
	 */
	function withItems(original, items) {
		if (Array.isArray(original)) return items;
		if (original !== null && typeof original === 'object') return { ...original, items };
		return items;
	}

	/**
	 * 从调用方参数里取出真正的 AbortSignal。
	 *
	 * 实测：`sessionController.list()` 的入参是 options 对象而不是裸 `AbortSignal`。
	 * 把对象直接当 signal 传给 `fetch` 会报
	 * `options.signal?.addEventListener is not a function`，表现为"远程列表永远拉不到"。
	 *
	 * @param {any} value 调用方传入的参数。
	 * @returns {AbortSignal | undefined} 可用的信号。
	 */
	function pickSignal(value) {
		if (value instanceof AbortSignal) return value;
		const candidate = value?.signal;
		return candidate instanceof AbortSignal ? candidate : undefined;
	}

	/** 包装 `sessionController.list`：本地结果 + 远程摘要。 */
	function wrapList() {
		const controller = ctx.sessionController;
		// 服务缺席时不能一声不响地 return：`代理已安装` 那行是无条件打的，
		// 于是日志看着一切正常、侧边栏却是空的，排查时会往完全错的方向找。
		// 这里把「没装上」明确记下来，交给调用方如实汇报。
		if (controller === undefined) {
			skipped.push('list（ctx.sessionController 不存在）');
			return;
		}
		if (typeof controller.list !== 'function') {
			skipped.push('list（sessionController.list 不是函数）');
			return;
		}
		const original = controller.list.bind(controller);
		controller.list = async (options) => {
			const local = await original(options);
			let remote = [];
			let archived = new Set();
			try {
				// 直接用 request 而不是 wire.list()：归档集合在响应外层，
				// wire.list() 只把 sessions 解包出来，会把归档信息丢掉。
				const payload = await wire.request('list', { lean: true }, { signal: pickSignal(options) });
				const sessions = payload?.sessions;
				remote = Array.isArray(sessions) ? sessions : (Array.isArray(sessions?.items) ? sessions.items : []);
				const ids = Array.isArray(payload?.archivedSessionIds)
					? payload.archivedSessionIds
					: (Array.isArray(sessions?.archivedSessionIds) ? sessions.archivedSessionIds : []);
				archived = new Set(ids.map(String));
			} catch (error) {
				// 电脑不可达时，列表仍然要能打开——只是少了远程那部分。
				wireLog(`[mobile] 拉远程列表失败: ${error?.message ?? error}`);
			}
			const localItems = toItems(local);
			// **先摘掉电脑列表里那些其实是平板本地的会话，再算 promoted。**
			//
			// 顺序不能反：`promoted` 是按 `remoteIds` 藏本地行的，如果先算，
			// 一个被旧版误登记进 `remoteIds` 的平板会话会先被当成"已转远程"
			// 藏掉，随后在这里又被判成本地而丢弃——两边都不留，会话直接从
			// 列表里消失。先清 `remoteIds`，promoted 自然算对。
			let reclaimed = 0;
			let hidden = 0;
			const keptRemote = [];
			for (const item of remote) {
				if (item?.sessionId === undefined) continue;
				// 已归档的会话在电脑界面上就不显示了，平板也不显示——
				// 否则「平板看到的」和「电脑看到的」对不上，用户会以为没归档成功。
				if (archived.has(String(item.sessionId))) {
					hidden += 1;
					continue;
				}
				// 本地日志记着平板路径 = 它本来就在本地跑，电脑上的那条是旧版
				// 无条件转发留下的影子。收回本地，并踢出 `remoteIds`，
				// 免得下一轮又把它当远程（见 remoteByCorpus）。
				if (await remoteByCorpus(item.sessionId) === false) {
					remoteIds.delete(item.sessionId);
					reclaimed += 1;
					continue;
				}
				keptRemote.push(item);
			}
			// 已经升级成远程会话的本地行要藏起来：它和远程那条是**同一个 id**，
			// 留着就会在列表里出现两遍，而且本地那份的标题和 cwd 都是旧的。
			// 只在远程确实取到列表时才藏——取不到就保留本地行，免得会话凭空消失。
			const promoted = keptRemote.length > 0
				? localItems.filter((item) => item?.sessionId !== undefined && remoteIds.has(item.sessionId))
				: [];
			const visibleLocal = promoted.length === 0
				? localItems
				: localItems.filter((item) => !promoted.includes(item));
			const localIds = new Set(visibleLocal.map((item) => item?.sessionId));
			const merged = [...visibleLocal];
			for (const item of keptRemote) {
				if (localIds.has(item.sessionId)) continue;
				remoteIds.add(item.sessionId);
				rememberRemoteMeta(item);
				merged.push(item);
			}
			wireLog(`[mobile] list: 本地 ${localItems.length} 条（其中 ${promoted.length} 条已转远程），远程 ${remote.length} 条（隐藏归档 ${hidden} 条，收回本地 ${reclaimed} 条），合计 ${merged.length} 条`);
			return withItems(local, merged);
		};
		restores.push(() => {
			controller.list = original;
		});
	}

	/**
	 * 包装 `sessionController.page`：往回翻页时直接问电脑端要。
	 *
	 * ## 这段为什么必须存在
	 *
	 * 网关的 `paginate()`（`src/history.ts:132-167`）**把 seq 当作数组下标用**：
	 *
	 * ```js
	 * const end = SessionLogOffset(Math.min(throughSeq + 1, beforeSeq ?? throughSeq + 1))
	 * for (let index = end - 1; index >= 0; index--) {
	 *   const event = events[index] as SessionEvent   // ← 空洞在这里抛
	 *   if (turnWindow !== undefined && event.type === 'turn/start') { ... }
	 * ```
	 *
	 * 我们交给网关的 `observation.events` 来自电脑端的**尾部窗口**。为了对齐
	 * seq，`alignBySeq()` 把它摊进 `new Array(maxSeq + 1)`，于是窗口之前的
	 * 位置全是 `undefined`。首屏打开时窗口足够大、`paginate` 从尾部往前扫
	 * 扫不到洞，看起来没事。
	 *
	 * 但一旦用户**往上翻历史**，`session.ts:446` 会把 `beforeSeq: this.baseSeq`
	 * 发下来，`end` 落在窗口内部甚至窗口之前，`events[end - 1]` 就是
	 * `undefined`，立刻抛 `Cannot read properties of undefined (reading 'type')`。
	 *
	 * 实测（真会话 `session-3d1edaa7`，窗口 seq 5613~8732）：
	 *
	 * ```
	 * loadOlder#7  beforeSeq=7957 → OK
	 * loadOlder#8  beforeSeq=7427 → OK
	 * loadOlder#9  beforeSeq=7035 → OK
	 * loadOlder#10 beforeSeq=6597 → OK
	 * loadOlder#11 beforeSeq=6194 → OK  (新首 seq 5617)
	 * loadOlder#12 beforeSeq=5617 → CRASH
	 * ```
	 *
	 * 所以这里绕开本地 `paginate`：只要是往回翻，就直接转给电脑端
	 * `/page`——它原生支持 `beforeSeq`（实测 `beforeSeq=500 → seq 0..499`，
	 * `hasMore=false`），拿回来的就是一段真实、连续、无洞的窗口，
	 * 不需要我们摆平任何下标问题。
	 *
	 * 电脑端不可用或者没带 `beforeSeq` 时，一律走原始实现，行为不变。
	 */
	function wrapPage() {
		const controller = ctx.sessionController;
		if (controller === undefined) {
			skipped.push('page（ctx.sessionController 不存在）');
			return;
		}
		if (typeof controller.page !== 'function') {
			skipped.push('page（sessionController.page 不是函数）');
			return;
		}
		const original = controller.page.bind(controller);
		/**
		 * @param {any} request 网关下发的分页请求。
		 * @param {AbortSignal} [signal] 取消信号。
		 * @returns {Promise<any>} 一页事件。
		 */
		controller.page = async (request, signal) => {
			// 只接管「往回翻」这一种。向前/首次读仍走原始路径：
			// 那条路径已经由 alignBySeq + 大窗口处理过，而且它还要承担
			// throughSeq 截断、cursor 校验等语义，不该在这里重写。
			const beforeSeq = request?.beforeSeq;
			if (typeof beforeSeq !== 'number' || !Number.isSafeInteger(beforeSeq) || beforeSeq < 0) {
				return original(request, signal);
			}
			const sessionId = request?.address?.kind === 'subagent'
				? request.address.childSessionId
				: request?.address?.sessionId;
			if (typeof sessionId !== 'string' || sessionId.length === 0) return original(request, signal);
			let remote = false;
			try {
				remote = await isRemote(sessionId);
			} catch {
				// 探测失败不代表是本地会话，但这个请求继续走本地只会更糟。
				// 交回原始实现，让错误以它原本的形态浮出来。
				return original(request, signal);
			}
			if (!remote) return original(request, signal);

			try {
				const page = await wire.page(sessionId, {
					beforeSeq,
					maxMessages: request.maxMessages,
					turnWindow: request.turnWindow,
					// `throughSeq` 也要一起转：网关用它把这一页的**上界**钉在
					// 某个固定 cut 上（`history.ts:214-218`，且 cursor 超过
					// observation.cursor 会直接 bad-request）。不转的话
					// 电脑端会按「日志末尾」来切，用户正翻到中间时窗口会前后跳。
					...(request.throughSeq === undefined ? {} : { throughSeq: request.throughSeq })
				}, signal);
				const records = Array.isArray(page?.records) ? page.records : [];
				// 电脑端已经把窗口对齐好了；这里**不能再 alignBySeq**，
				// 那会重新造出以 0 起头的大数组，把洞又请回来。
				wireLog(
					`page(${sessionId}) 往回翻 beforeSeq=${beforeSeq}`
					+ ` → seq ${records[0]?.event?.seq ?? '-'}..${records[records.length - 1]?.event?.seq ?? '-'}`
					+ ` (${records.length} 条) hasMore=${page?.hasMore}`
				);
				return {
					cursor: typeof page?.cursor === 'number' ? page.cursor : beforeSeq - 1,
					records,
					hasMore: page?.hasMore === true
				};
			} catch (error) {
				// 电脑端这次没答上来，别硬扛：让原始实现接住，能拿到多少算多少。
				logStack(`page(${sessionId}) 往回翻 beforeSeq=${beforeSeq} 失败`, error);
				throw error;
			}
		};
		restores.push(() => {
			controller.page = original;
		});
	}

	/** 包装 `sessionQuery.read` 与 `observeSession`：远程 id 转发电脑。 */
	function wrapQuery() {
		const query = ctx.sessionQuery;
		if (query === undefined) {
			skipped.push('read/observeSession（ctx.sessionQuery 不存在）');
			return;
		}
		if (typeof query.read === 'function') {
			const original = query.read.bind(query);
			query.read = async (sessionId, options = {}) => {
				if (!(await isRemote(sessionId))) return original(sessionId, options);
				try {
					const snapshot = await refresh(sessionId);
					return makeObservation(snapshot, () => snapshot.events);
				} catch (error) {
					// 这里以前是**静默**往上抛的，结果前端只显示「历史加载失败」，
					// wire.log 一个字都没有，只能靠读源码反推。补上日志。
					logStack(`read(${sessionId}) 失败`, error);
					throw error;
				}
			};
			restores.push(() => {
				query.read = original;
			});
		}
		if (typeof query.observeSession === 'function') {
			const original = query.observeSession.bind(query);
			query.observeSession = async (sessionId, options = {}) => {
				if (!(await isRemote(sessionId))) return original(sessionId, options);
				const projectionMode = options?.projectionMode ?? 'none';
				let snapshot;
				try {
					snapshot = await refresh(sessionId);
				} catch (error) {
					logStack(`observeSession(${sessionId}) 失败`, error);
					throw error;
				}
				// **关键**：网关打开历史时是 projectionMode:'all'，它随后必读
				// observation.projections，缺了就抛 session/projections-unavailable。
				// 所以这里必须把「到底有没有交出去」记下来——不然「历史加载失败」
				// 又变成一个没有证据的猜测。
				wireLog(
					`observeSession(${sessionId}) projectionMode=${projectionMode}`
					+ ` projections=${snapshot.projections === undefined ? '缺失' : `有(asOfSeq=${snapshot.projections.asOfSeq})`}`
					+ ` inherited=${snapshot.inheritedEventCount ?? '缺失'}`
					+ ` events=${snapshot.events?.length ?? 0}`
				);
				const lease = makeObservation(snapshot, () => {
					// 每次都取最新，而不是打开那一刻的那份——否则界面上永远
					// 停在最初的内容上，用户在手机里看不到 agent 在干活。
					//
					// 但**必须保住「完整日志」这个性质**：轮询拿回的是尾部窗口，
					// 前面是洞，直接交出去会让 paginate 再次崩。所以把尾部事件
					// 覆盖到完整日志的副本上，形状仍是 seq 对齐且连续。
					const tail = tails.get(sessionId);
					const base = snapshots.get(sessionId)?.events ?? snapshot.events;
					if (!Array.isArray(tail?.events) || tail.events.length === 0) return base;
					if (!Array.isArray(base) || base.length === 0) return base;
					const merged = base.slice();
					for (const event of tail.events) {
						const seq = event?.seq;
						if (typeof seq !== 'number' || seq < 0) continue;
						// 比完整日志更长（有新事件）时就扩容到 seq 位置。
						// 注意不能跳着写：中间留洞 paginate 立刻崩。
						merged[seq] = event;
					}
					return merged;
				});
				// quick tunnel 上没有 SSE，只能自己定时拉。间隔取 5 秒：
				// 再密就是白烧手机流量，再稀用户会觉得"卡住了"。
				// 注意：拉回来的新内容能不能自动显示，取决于 DSH 前端会不会
				// 重新读这个 observation。万一没自动更新，用户退出会话再点进来
				// 一定能看到最新内容——这一点写进 README 了。
				const timer = setInterval(() => {
					// 轮询只要增量：'tail' 模式，别用打开时的大窗口。
					void refresh(sessionId, 'tail').catch(() => {});
				}, WATCH_POLL_MS);
				timer.unref?.();
				lease[Symbol.dispose] = () => {
					clearInterval(timer);
				};
				return lease;
			};
			restores.push(() => {
				query.observeSession = original;
			});
		}
		if (typeof query.listSessions === 'function') {
			const original = query.listSessions.bind(query);
			query.listSessions = async (signal) => {
				// 直接把远程会话伪装成"持久化记录"，让上层 list() 能枚举到它们。
				const raw = await original(signal);
				const records = toItems(raw);
				const extra = [];
				for (const sessionId of remoteIds) {
					if (records.some((record) => record?.header?.id === sessionId)) continue;
					// 有快照就用快照的 header（字段最全）；没有就用 /list 的元数据现拼一个。
					// 这里**不能**因为"还没打开过"就跳过：上层 list() 会把没有记录的 id
					// 当成不存在，前端随即丢掉整行——用户看到的就是侧边栏空着。
					const snapshot = snapshots.get(sessionId);
					if (snapshot !== undefined) {
						extra.push({ header: snapshot.header, formatStatus: 'current' });
						continue;
					}
					const meta = remoteMeta.get(sessionId);
					if (meta === undefined) continue;
					// header.cwd 必须给：list() 只把带 cwd 的冷记录算进列表
					// （list.js: `else if (record.header.cwd !== undefined) cold.push(record)`）。
					extra.push({
						header: {
							id: sessionId,
							createdAt: meta.updatedAt ?? 0,
							...(meta.cwd === undefined ? {} : { cwd: meta.cwd }),
							...(meta.title === undefined ? {} : { title: meta.title })
						},
						formatStatus: 'current'
					});
				}
				return withItems(raw, [...records, ...extra]);
			};
			restores.push(() => {
				query.listSessions = original;
			});
		}
	}

	/**
	 * 从 `/list` 条目里取标题。
	 *
	 * 两个位置都要认：`lean` 模式把标题提到 `item.title`（电脑端为提速做的），
	 * 完整模式仍留在 `item.projections.values.title`。只认一个的话，
	 * 对方一改模式标题就集体消失，而这种回归很难在日志里看出来。
	 *
	 * @param {any} item `/list` 条目。
	 * @returns {string|undefined} 标题；没有就是个 undefined。
	 */
	function titleOf(item) {
		if (typeof item?.title === 'string' && item.title !== '') return item.title;
		const projected = item?.projections?.values?.title;
		if (typeof projected === 'string' && projected !== '') return projected;
		return undefined;
	}

	/**
	 * 记下一条远程会话的列表元数据。
	 *
	 * 只留列表页真正携带、且后面拼 header 时会用到的三项，不整份存 item——
	 * 那些字段（running/blank 等）随时间变，存下来只会让旧状态借尸还魂。
	 *
	 * @param {any} item 远程 `/list` 的条目。
	 */
	function rememberRemoteMeta(item) {
		const sessionId = item?.sessionId;
		if (typeof sessionId !== 'string' || sessionId === '') return;
		const next = {};
		const title = titleOf(item);
		if (title !== undefined) next.title = title;
		if (typeof item?.cwd === 'string' && item.cwd !== '') {
			next.cwd = item.cwd;
			noteWorkspaceRoot(item.cwd);
		}
		if (typeof item?.updatedAt === 'number') next.updatedAt = item.updatedAt;
		remoteMeta.set(sessionId, next);
	}

	/**
	 * 平板本地给电脑目录建占位工作区的父目录。
	 *
	 * 为什么要占位目录：`workspace/create` 只接受平板本地**真实存在**的目录
	 * （`dsh-workspace/src/index.ts:264-267` 先 `realpath` 再
	 * `stat().isDirectory()`），而 `C:\Users\<用户名>\...` 在平板上根本不存在。
	 * 直接在电脑路径上 create 只会得到 `workspace/invalid-path`。
	 */
	const PLACEHOLDER_ROOT = join(homedir(), '.dsh-tether-relay', 'groups');

	/**
	 * 把电脑端的工作区目录登记进本进程的允许面。
	 *
	 * 【为什么需要】`fs-fence.js` 的白名单原本只认平板本地那几处，电脑端目录
	 * （`C:\…`）一律被判成「范围之外」。而 `read` 虽被本插件接住、字节从电脑取，
	 * 但 `write` / `edit` / `remove` / `search` 仍要过同一道闸门——范围不放行，
	 * 那些动作在远程工作区里就永远失败。
	 *
	 * 【为什么写进 env】闸门是同一个进程里、由别的包各自 import 的模块，
	 * 没有可共享的注册表；`process.env` 是它们唯一共同读得到的地方，且
	 * `fsScopeRoots()` 会以该变量为键重算缓存，故登记后**下一次判定即生效**。
	 *
	 * @param {string} dir 电脑端目录；空串/非字符串一律忽略。
	 */
	function noteWorkspaceRoot(dir) {
		if (typeof dir !== 'string' || dir === '') return;
		const known = String(process.env.DSHM_WORKSPACE_ROOTS || '').split(/[\r\n]+/).filter((one) => one !== '');
		if (known.indexOf(dir) >= 0) return;
		known.push(dir);
		process.env.DSHM_WORKSPACE_ROOTS = known.join('\n');
	}

	/** 已登记的占位工作区的路径与标题，注入时补条目要用。 @type {Map<string, {path: string, title: string}>} */
	const workspaceInfo = new Map();

	/**
	 * 正在创建中的分组：电脑目录 → 那次创建的 promise。
	 *
	 * 用来做并发去重。`ensureWorkspaceFor` 要经历 mkdir、create、rename 三个 await，
	 * 期间同一目录被再次请求（`buildFrame`、`refreshNow`、upsert 分支都会调）
	 * 就会重复建一遍。真机日志实证：三个分组各打印了两遍「已就绪」。
	 * @type {Map<string, Promise<string | null>>}
	 */
	const workspacePending = new Map();

	/**
	 * 把任意字符串压成一个安全的目录名。
	 *
	 * 电脑路径里有 `:` `\` 这些在平板文件系统里非法或会被误解释的字符，
	 * 所以不直接用原路径，而是「可读片段 + 路径短哈希」：可读片段方便人在
	 * `~/.dsh-tether-relay/groups/` 下认出来，短哈希保证不同路径不会撞车
	 * （`D:\a\b` 和 `D:\a-b` 那种只靠替换分隔符会撞的情况）。
	 *
	 * @param {string} key 电脑目录或空串。
	 * @param {string} label 可读名。
	 * @returns {string} 目录名。
	 */
	function slugOf(key, label) {
		const readable = String(label).replace(/[^A-Za-z0-9\u4e00-\u9fa5._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
		let hash = 0;
		for (const ch of key) hash = (Math.imul(hash, 31) + ch.codePointAt(0)) | 0;
		return `${readable === '' ? 'group' : readable}-${(hash >>> 0).toString(16).padStart(8, '0')}`;
	}

	/**
	 * 取电脑目录对应的显示名。
	 *
	 * 优先用电脑端的真实工作区标题（default-workspace / DNADrop / readingpaper），
	 * 拿不到就退化成目录最后一级——分隔符两种都要认，因为电脑是 Windows。
	 *
	 * @param {string} key 电脑目录或空串。
	 * @returns {string} 显示名。
	 */
	function displayNameOf(key) {
		const cached = nameByCwd.get(key);
		if (cached !== undefined) return cached;
		if (key === '') return '';
		const tail = key.split(/[\\/]/).filter((part) => part !== '').pop();
		return tail === undefined || tail === '' ? key : tail;
	}

	/**
	 * 确保某个电脑目录在平板这边有一个对应的工作区。
	 *
	 * 同一个目录重复调用会复用（`workspace/create` 按路径去重），不会越建越多。
	 *
	 * @param {string} key 电脑目录；空串表示「不知道目录」的兜底分组。
	 * @returns {Promise<string | null>} 平板本地 workspaceId，失败为 null。
	 */
	async function ensureWorkspaceFor(key) {
		// 先看「已经建好的」和「正在建的」。
		//
		// 必须把进行中的 promise 也认下来，否则并发会重复干活：`buildFrame`、
		// `refreshNow`、upsert 分支都会调这里，而「查 Map → await create → 写 Map」
		// 是三段式的——两个调用都在 await 前看到 Map 是空的，就各自发起一次 create。
		// 真机日志实证：三个分组每个都打印了两遍「已就绪远程分组」。
		// 服务端按路径去重，所以没有建出重复工作区，但白跑了一倍的 create/rename。
		const known = workspaceByCwd.get(key);
		if (known !== undefined) return known;
		const pending = workspacePending.get(key);
		if (pending !== undefined) return pending;
		const controller = ctx.workspaceController;
		if (controller === undefined) return null;
		const label = displayNameOf(key);
		const title = key === '' ? '电脑' : `电脑/${label}`;
		const path = key === '' ? homedir() : join(PLACEHOLDER_ROOT, slugOf(key, label));
		const task = (async () => {
		try {
			mkdirSync(path, { recursive: true });
			const created = await controller.create?.({ path });
			const workspaceId = created?.workspace?.workspaceId;
			if (typeof workspaceId !== 'string') return null;
			workspaceByCwd.set(key, workspaceId);
			workspaceInfo.set(workspaceId, { path, title });
			// create() 只有 `path` 一个参数（`WorkspaceCreateRequest` 就一个字段），
			// 标题会变成目录最后一级，所以名字只能事后改。
			//
			// 什么时候**不**改名：用户自己就把这个目录登记成工作区、还起过名字，
			// 那是他的东西。判据用「标题是否仍等于自动生成的默认名」——只有还是
			// 默认名才动。不能只看 `created.created`：第二次启动复用的是同一个
			// 工作区，只看它永远改不到，表现为「改了名但不生效」。
			const current = created.workspace.title;
			const renameable = created.created === true
				|| current === undefined
				|| current === basename(path)
				|| current === path;
			if (renameable && current !== title) {
				await controller.rename?.({ workspaceId, title }).catch?.((error) => {
					wireLog(`[mobile] 工作区改名失败（不影响使用）: ${error?.message ?? error}`);
				});
			}
			wireLog(`[mobile] 已就绪远程分组「${title}」（${key === '' ? '兜底' : key}）→ ${workspaceId}`);
			return workspaceId;
		} catch (error) {
			wireLog(`[mobile] 建远程分组失败（${key === '' ? '兜底' : key}）: ${error?.message ?? error}`);
			return null;
		} finally {
			// 无论成败都把占位撤掉：失败时要允许下次重试，成功时 Map 里已经有真值了。
			workspacePending.delete(key);
		}
		})();
		workspacePending.set(key, task);
		return task;
	}

	/**
	 * 把电脑端工作区的真实标题记下来，供「电脑/xxx」分组命名用。
	 *
	 * `/list` 只回会话，工作区表在 `/diag/workspaces`。标题拿不到不是错误——
	 * 分组名会退化成目录最后一级，功能不受影响，所以失败只记日志不抛。
	 *
	 * @returns {Promise<void>} 完成。
	 */
	async function rememberWorkspaceNames() {
		let diag;
		try {
			// 必须带超时：这只是一个「让分组名更漂亮」的可选步骤，
			// 实测首次要 5.1 秒（后续 1.2-1.4 秒）。不设上限的话，
			// 它会把后面的播报和重放一起拖住，用户看到的就是首屏白等。
			diag = await wire.diagWorkspaces(AbortSignal.timeout(4_000));
		} catch (error) {
			wireLog(`[mobile] /diag/workspaces 不可用，分组名用目录名: ${error?.message ?? error}`);
			return;
		}
		const workspaces = Array.isArray(diag?.workspaces) ? diag.workspaces : [];
		for (const workspace of workspaces) {
			if (typeof workspace?.path !== 'string' || workspace.path === '') continue;
			const title = typeof workspace.title === 'string' ? workspace.title.trim() : '';
			if (title !== '') nameByCwd.set(workspace.path, title);
		}
	}

	/**
	 * 按目录把远程会话 id 分到各自的工作区。
	 *
	 * @param {Iterable<string>} ids 远程会话 id。
	 * @returns {Promise<Map<string, string[]>>} 本地 workspaceId → 该组下的会话 id。
	 */
	async function groupByWorkspace(ids) {
		const groups = new Map();
		for (const sessionId of ids) {
			const cwd = remoteMeta.get(sessionId)?.cwd ?? '';
			const workspaceId = await ensureWorkspaceFor(cwd);
			if (workspaceId === null) continue;
			const bucket = groups.get(workspaceId);
			if (bucket === undefined) groups.set(workspaceId, [sessionId]);
			else bucket.push(sessionId);
		}
		return groups;
	}

	/**
	 * 某个本地工作区当前该显示哪些远程会话。
	 *
	 * upsert 帧只带一个工作区，无脑把所有远程 id 都塞进去会让同一条会话
	 * 同时出现在多个分组里。
	 *
	 * @param {string} workspaceId 本地工作区 id。
	 * @returns {Promise<string[]>} 属于它的远程会话 id。
	 */
	async function remoteIdsForWorkspace(workspaceId) {
		const groups = await groupByWorkspace([...remoteIds]);
		return groups.get(workspaceId) ?? [];
	}

	/**
	 * 把远程会话按目录注入到各自的「电脑/xxx」分组里。
	 *
	 * 三件事一起做：
	 * 1. 已有的本地工作区原样保留，只把**属于它**的远程 id 并进去
	 *    （不能把所有远程 id 都塞给第一个工作区，否则一条会话会同时出现在
	 *    多个分组里，用户看到的是重复行）；
	 * 2. 已经登记过、但这帧里还没出现的工作区，按登记信息补一条条目——
	 *    否则刚建好的分组要等引擎下一次推帧才显示，表现为「新建的分组一闪就没」；
	 * 3. 什么都不满足时（一个工作区都没有、也没有远程会话）原样返回，
	 *    不给空帧。
	 *
	 * @param {any} value baseline 的 value。
	 * @param {Map<string, string[]>} groups 本地 workspaceId → 该组下的会话 id。
	 * @returns {any} 新的 value。
	 */
	function injectIntoBaseline(value, groups) {
		const items = Array.isArray(value?.items) ? value.items : [];
		const stamp = new Date().toISOString();
		const seen = new Set();
		const merged = items.map((item) => {
			const workspaceId = item?.workspaceId;
			if (typeof workspaceId !== 'string') return item;
			seen.add(workspaceId);
			const extra = groups.get(workspaceId);
			if (extra === undefined) return item;
			return { ...item, sessionIds: mergeIds(item.sessionIds, extra) };
		});
		// 引擎还没推出来的分组（刚 create 完那一刻）补在这里。
		for (const [workspaceId, extra] of groups) {
			if (seen.has(workspaceId)) continue;
			const info = workspaceInfo.get(workspaceId);
			merged.push({
				workspaceId,
				path: info?.path ?? '',
				title: info?.title ?? '电脑',
				sessionIds: [...extra],
				createdAt: stamp,
				updatedAt: stamp
			});
		}
		if (merged.length === items.length && merged.every((item, index) => item === items[index])) {
			return value;
		}
		return { ...value, items: merged };
	}

	/**
	 * 合并会话 id 并去重。
	 *
	 * 工作区后续的 upsert 可能已经带上我们注入过的 id，无脑追加会重复。
	 *
	 * @param {string[]} existing 原有 id。
	 * @param {string[]} extra 追加 id。
	 * @returns {string[]} 去重后的 id。
	 */
	function mergeIds(existing, extra) {
		const seen = new Set(Array.isArray(existing) ? existing : []);
		for (const id of extra) seen.add(id);
		return [...seen];
	}

	/**
	 * 包装 `workspace.follow`：让远程会话出现在侧边栏的会话列表里。
	 *
	 * 这是前端会话列表的**真正数据源**（实测抓包确认：`workspace/follow` 的 baseline，
	 * 每个工作区的 `sessionIds` 决定该组下显示哪些会话），只包装
	 * `sessionController.list` 是不够的——那条路径前端只在别处用。
	 *
	 * 注入发生在引擎完成 `access.allows` 过滤**之后**，所以不会被权限判断丢掉。
	 *
	 * 注意：**每一帧都要注入**。新建会话、工作区增删都会推新的 baseline/upsert，
	 * 只在第一帧注入的话，用户一新建会话、远程会话就会从列表里消失。
	 */
	function wrapWorkspace() {
		const workspace = ctx.workspaceController;
		if (workspace === undefined || typeof workspace.follow !== 'function') {
			wireLog('[mobile] 没有 workspace.follow，远程会话将不会出现在侧边栏');
			return;
		}
		const original = workspace.follow.bind(workspace);
		// 记一次「流被打开过」。前端在插件装好**之前**就已经订阅了这条流，
		// 所以如果这里一次都不打印，就说明前端的订阅发生在代理安装之前，
		// 我们注入的 sessionIds 永远到不了界面——这是"侧边栏空着"的直接证据，
		// 必须无条件记下来，不能只藏在某个分支里。
		let followOpened = 0;
		/**
		 * 把远程会话塞进 baseline / replace 帧的共同出口。
		 *
		 * 首帧和重放都走这里，避免两条路径注入逻辑走偏。
		 * @param {'baseline'|'replace'} type 帧类型。
		 * @param {any} rawValue 未注入的 value。
		 * @returns {Promise<any>} 注入后的帧。
		 */
		const buildFrame = async (type, rawValue) => {
			// 按目录分组会顺带把还没建的分组建出来，所以不需要单独判「有没有工作区」。
			const groups = await groupByWorkspace([...remoteIds]);
			return {
				type,
				value: injectIntoBaseline(rawValue, groups)
			};
		};

		/**
		 * 最近一帧未经注入的 baseline/replace。
		 *
		 * 重放要用它：不能凭空造帧，只能拿引擎真正给过的那份状态重新注入一次。
		 * @type {any}
		 */
		let lastBaseline = null;

		workspace.follow = async function* (signal) {
			followOpened += 1;
			wireLog(`[mobile] follow 订阅进入（第 ${followOpened} 次），远程会话 ${remoteIds.size} 条`);
			// 还没有远程 id 时就先问一次电脑。**不能加 `wire.ready === true` 这个条件**：
			// 代理现在装得比连接早（否则前端订阅不到 follow），而前端几乎总是
			// 在电脑连上之前就订阅了。加上这个条件等于把唯一一次补课机会掐掉——
			// 日志实证：08:50:05 订阅进入时「远程会话 0 条」，紧接着
			// 「拉远程列表失败: 电脑还没连上」，于是 wrapFollow 判成本地流，
			// 之后 08:50:15 远程列表到了也没人回头重判，
			// 用户在界面上看到的就是「消息发出去了，回复永远不来」。
			// `wire.list()` 在未连接时会立刻抛「电脑还没连上」，代价只是
			// 一行日志，不会真的等满 3 秒。
			if (remoteIds.size === 0) {
				try {
					const timeout = AbortSignal.timeout(3_000);
					const base = pickSignal(signal);
					const items = await wire.list(base === undefined ? timeout : AbortSignal.any([base, timeout]));
					for (const item of items) {
						if (item?.sessionId === undefined) continue;
						// 同 refreshNow：电脑回的 cwd 若是平板路径，这条本来就是
						// 本地会话，绝不能因为拉过一次列表就把它变成远程。
						if (ownerFromCwd(item?.cwd) === false) {
							remoteIds.delete(item.sessionId);
							continue;
						}
						remoteIds.add(item.sessionId);
						rememberRemoteMeta(item);
					}
				} catch (error) {
					wireLog(`[mobile] follow 前拉远程列表失败: ${error?.message ?? error}`);
				}
			}

			// 这条流在连上电脑**之前**就订阅了（日志实证：进入时「远程会话 0 条」，
			// 紧跟着「拉远程列表失败: 电脑还没连上」）。等远程 id 拉齐后再靠改标题
			// 触发 upsert 也不够——upsert 只带单个工作区，前端那份列表不会重算会话归属。
			// 所以这里留一个重放入口：外部调 replay() 时，把最近一帧 baseline
			// 用**当前**的 remoteIds 重新注入后推出去。
			const iterator = original(signal)[Symbol.asyncIterator]();
			/** 等待被推出去的重放请求。 */
			const replayWaiters = [];
			let wakeReplay = null;
			const sink = () => {
				replayWaiters.push(true);
				wakeReplay?.();
			};
			replaySinks.add(sink);
			/** 已经发出但还没消费的那次 next()。重放插队时要把它留住，否则会丢帧。 */
			let pendingNext = null;
			try {
				while (true) {
					if (replayWaiters.length > 0) {
						replayWaiters.shift();
						// 还没有任何 baseline 时无从重放；等首帧到达时自然会带上当前 id。
						if (lastBaseline !== null) {
							wireLog(`[mobile] 重放 baseline 以带出远程会话（${remoteIds.size} 条）`);
							yield await buildFrame('replace', lastBaseline);
						}
						continue;
					}
					if (pendingNext === null) pendingNext = iterator.next();
					const wake = new Promise((resolve) => {
						wakeReplay = resolve;
					});
					const winner = await Promise.race([
						pendingNext.then((result) => ({ kind: 'frame', result })),
						wake.then(() => ({ kind: 'replay' }))
					]);
					wakeReplay = null;
					if (winner.kind === 'replay') continue;
					pendingNext = null;
					const { value: frame, done } = winner.result;
					if (done === true) return;
					if (frame?.type === 'baseline' || frame?.type === 'replace') {
						const rawValue = frame.value ?? {};
						lastBaseline = rawValue;
						yield await buildFrame(frame.type, rawValue);
						continue;
					}
					if (frame?.type === 'upsert' && frame.workspace !== undefined) {
						// 只并进**属于这个工作区**的远程 id。之前是把全部远程 id 都塞进来，
						// 分组之后那样做会让同一条会话出现在每个分组里。
						const extra = await remoteIdsForWorkspace(String(frame.workspace.workspaceId ?? ''));
						yield {
							type: 'upsert',
							workspace: {
								...frame.workspace,
								sessionIds: mergeIds(frame.workspace.sessionIds, extra)
							}
						};
						continue;
					}
					yield frame;
				}
			} finally {
				replaySinks.delete(sink);
				// 可能攥着一次没消费的 next()，不放回去会漏掉那一帧。
				if (pendingNext !== null) pendingNext.catch(() => {});
				// **不能 await 它**：我们可能正卡在一个 pending 的 next() 上，
				// 底层流的 return() 要等那个 next() 先结算，于是谁也动不了。
				// 真机上表现为「刷新一下，侧边栏就再也不更新了」。
				// 这里只发关闭请求，不等结果；底层流自己会随 signal 收尾。
				Promise.resolve()
					.then(() => iterator.return?.())
					.catch(() => {});
			}
		};
		restores.push(() => {
			workspace.follow = original;
		});
	}

	/**
	 * 让远程会话的文件预览回到电脑上去读。
	 *
	 * ## 这是两道关，缺一不可
	 *
	 * 前端预览一张文件卡片走的是网关的 `workspaceFiles/read`，而网关在
	 * **真正调用 `read` 之前**先解析 `workspaceFileScope` 这个 lookup
	 * （`dsh-api-gateway/src/index.ts:1078`，解析不出来就抛
	 * `gateway/lookup-not-found`）。核心的解析器只认两种身份：
	 * 本机活会话（`ctx.sessions.get`）和本机落盘的会话
	 * （`sessionPersistence.stat`）。远程会话两者都不是——它的日志在电脑上，
	 * 平板这边压根没有记录，于是解析必然返回 `undefined`，用户看到的就是
	 * 「读取失败：... lookup provider "workspaceFileScope" did not resolve
	 * the requested identity」。
	 *
	 * 所以第一道关是**接管这个 lookup**：认出远程会话，给它一个带电脑端
	 * `cwd` 的 scope。`typert.lookups.configure()` 就是为此留的口子——
	 * `LookupStore.get()` 会用配置的 resolver 覆盖原 provider 的 `resolve`
	 * （`dsh-typert-registry/src/service.ts:256-266`），而网关拿 lookup 正是
	 * 走的 `get()`，所以这里配上去立刻生效。
	 *
	 * 第二道关是**接管 `read` 本身**。给了 scope 只是让请求能进到方法里，
	 * 方法随后会拿 `workspaceRoot` 去本机文件系统开文件——而
	 * `C:\Users\<用户名>\...` 在平板上根本不存在。真正的字节在电脑上，
	 * 必须转给 `/file`（电脑端 `server.js` 的 `ENDPOINTS.file` 早就写好了，
	 * 只是从来没被调用过）。
	 *
	 * ## 为什么 scope 要给平板上真实存在的目录
	 *
	 * 不能直接把 `C:\Users\<用户名>\xxx` 当 `workspaceRoot` 塞回去：`read` 之外
	 * 还有 `stat` / `list` / `search` / `changes`，它们都会拿这个根去做
	 * `realpath`。给一个平板上不存在的路径，那些方法会以更难懂的方式炸掉。
	 * 这里复用 `workspaceByCwd` 里已经建好的占位目录——那正是当初为了让
	 * 「电脑/某工作区」能在侧边栏显示而按 cwd 建的本地目录。
	 */
	function wrapWorkspaceFiles() {
		const files = ctx.workspaceFiles;
		if (files === undefined) {
			skipped.push('workspaceFiles（ctx.workspaceFiles 不存在）');
			return;
		}
		if (typeof files.read !== 'function') {
			skipped.push('workspaceFiles（read 不是函数）');
			return;
		}

		/**
		 * 远程会话 id → 该给网关的 workspaceRoot。
		 *
		 * **必须是平板上真实存在的目录。** `read` 之外的 `stat` / `list` /
		 * `search` / `changes` 都会拿这个根去 `realpath`；给一个
		 * `C:\Users\<用户名>\...` 会让它们以更难懂的方式炸掉。所以优先取占位目录
		 * ——注意 `workspaceByCwd` 存的是 **workspaceId**，不是路径，
		 * 真正落到磁盘的位置要从 `workspaceInfo` 查。
		 *
		 * 拿不到占位时才退回电脑端原始 cwd：那种情况下 `read` 仍会被下面
		 * 的包装接住、不会去开这个路径，退回只是让 lookup 有个非空值。
		 *
		 * @param {string} sessionId 会话 id。
		 * @returns {Promise<string|null>} 工作区根；不是远程会话就返回 null。
		 */
		const scopeRootOf = async (sessionId) => {
			let remote = false;
			try {
				remote = await isRemote(sessionId);
			} catch {
				return null;
			}
			if (!remote) return null;
			const cwd = remoteMeta.get(sessionId)?.cwd ?? '';
			// 先按 cwd 找占位工作区，再换成它真实的磁盘路径。
			if (cwd !== '') {
				const workspaceId = workspaceByCwd.get(cwd);
				if (typeof workspaceId === 'string' && workspaceId !== '') {
					const path = workspaceInfo.get(workspaceId)?.path;
					if (typeof path === 'string' && path !== '') return path;
				}
			}
			// 占位还没建出来（刚连上、还没跑过一轮 workspace 同步）：
			// 退回 cwd 让 lookup 先过关，`read` 由下面的包装兜住。
			return cwd === '' ? null : cwd;
		};

		// ── 第一道关：接管 workspaceFileScope 的解析 ──
		//
		// `configure` 必须在 `typert` 就绪后才能调，而它在 `apply()` 返回时
		// 未必已注册（核心的 workspace-files 服务也可能装得晚），所以包在
		// inject 里等。
		ctx.inject(['typert'], (scoped) => {
			const typert = scoped.typert;
			if (typert?.lookups === undefined || typeof typert.lookups.configure !== 'function') {
				skipped.push('workspaceFileScope（ctx.typert.lookups.configure 不可用）');
				return;
			}
			scoped.effect(
				() => typert.lookups.configure('workspaceFileScope', async (sessionId) => {
					// 本地会话一律交回核心原本的判据：这里只补远程那一种身份，
					// 别的绝不插手，免得把本机工作区的解析改坏。
					if (typeof sessionId !== 'string' || sessionId === '') return undefined;
					const remoteRoot = await scopeRootOf(sessionId);
					if (remoteRoot !== null) return { sessionId, workspaceRoot: remoteRoot };
					// 本地会话：与核心 `resolve` 逐字等价。
					if (typeof files.scopeOf === 'function') return files.scopeOf(sessionId);
					return undefined;
				}),
				'dsh-tether-relay: workspaceFileScope 远程解析'
			);
		});

		// ── 第二道关：把 read 转到电脑端 ──
		const original = files.read.bind(files);
		/**
		 * @param {any} scope 网关解析出来的 `{sessionId, workspaceRoot}`。
		 * @param {string} path 相对工作区根的路径。
		 * @param {any} [range] `{offset, limit}` 分片。
		 * @param {AbortSignal} [signal] 取消信号。
		 * @returns {Promise<any>} 文件页。
		 */
		files.read = async (scope, path, range, signal) => {
			const sessionId = scope?.sessionId;
			if (typeof sessionId !== 'string' || sessionId === '') return original(scope, path, range, signal);
			let remote = false;
			try {
				remote = await isRemote(sessionId);
			} catch {
				// 探测失败不代表本地，但这个请求继续走本地只会拿到 ENOENT。
				// 交回原实现，让错误以它本来的形态浮出来。
				return original(scope, path, range, signal);
			}
			if (!remote) return original(scope, path, range, signal);

			try {
				const page = await wire.file(sessionId, path, range ?? {}, signal);
				// 电脑端回的是它自己的 `WorkspaceFileText`，字段与核心一致
				// （`absolutePath` / `version` / `bytes` / `offset` / `text` /
				// `lines` / `eof`），原样交回去即可。
				wireLog(`file(${sessionId}) 读电脑端 ${path} → ${page?.lines ?? 0} 行`);
				return page;
			} catch (error) {
				logStack(`file(${sessionId}) 读电脑端 ${path} 失败`, error);
				throw error;
			}
		};
		restores.push(() => {
			files.read = original;
		});

		// ── 第三道关：把 readBytes 转到电脑端（产物预览：图片 / PDF / Word） ──
		//
		// `read` 只管文本，`readBytes` 才是取原始字节的那条路。不接管它，
		// 产物预览就会拿电脑端的路径去平板本地开文件——必然 ENOENT，用户
		// 看到的是"打开失败"，而不是会话里那个文件。
		const originalBytes = typeof files.readBytes === 'function' ? files.readBytes.bind(files) : undefined;
		if (originalBytes === undefined) {
			skipped.push('workspaceFiles.readBytes（不是函数，产物预览仍走本地）');
		} else {
			/**
			 * @param {any} scope 网关解析出来的 `{sessionId, workspaceRoot}`。
			 * @param {string} path 相对工作区根的路径。
			 * @param {any} options `{baseFile?, range?}`。
			 * @param {AbortSignal} [signal] 取消信号。
			 * @returns {Promise<any>} 字节页。
			 */
			files.readBytes = async (scope, path, options, signal) => {
				const sessionId = scope?.sessionId;
				if (typeof sessionId !== 'string' || sessionId === '') return originalBytes(scope, path, options, signal);
				let remote = false;
				try {
					remote = await isRemote(sessionId);
				} catch {
					return originalBytes(scope, path, options, signal);
				}
				if (!remote) return originalBytes(scope, path, options, signal);

				try {
					const range = options?.range ?? {};
					/* 与 `list` 同样的折算：电脑端只认**相对工作区根**的路径。
					 * 产物预览的 `path` 来自 `dsh-resource://file/…` 地址的 path 段，
					 * 与文件树的根同源，所以可能是平板的占位绝对路径
					 * （`.../workspaces/<id>/x.png`）或电脑自己的 cwd
					 * （`C:\...\x.png`）。原样发过去，前者必然
					 * `no entry at "/data/..."`。实测电脑端收相对路径正常。 */
					let rel = typeof path === 'string' ? path : '';
					const root = scope?.workspaceRoot;
					if (typeof root === 'string' && root !== '' && rel.startsWith(root)) {
						rel = rel.slice(root.length);
					}
					rel = rel.replace(/^[/\\]+/, '').replace(/[/\\]+$/, '');
					const wirePath = rel === '' ? '.' : rel;
					const page = await wire.bytes(
						sessionId,
						wirePath,
						{
							baseFile: options?.baseFile,
							offset: range.offset,
							length: range.length
						},
						signal
					);
					wireLog(`bytes(${sessionId}) 读电脑端 ${path} → ${page?.data?.length ?? 0} 字节`);
					/* 电脑端回的除 `data` 外与核心 `WorkspaceFileBytes` 同形
					 * （`absolutePath` / `version` / `size` / `offset` / `eof`），
					 * `data` 已在 `wire.bytes` 里解回 `Uint8Array`。 */
					return page;
				} catch (error) {
					logStack(`bytes(${sessionId}) 读电脑端 ${path} 失败`, error);
					throw error;
				}
			};
			restores.push(() => {
				files.readBytes = originalBytes;
			});
		}

		// ── 第四道关：把 list 转到电脑端（侧边栏文件树） ──
		//
		// 远程会话的 `workspaceRoot` 在平板上是个占位目录（当初为了让 `stat` /
		// `list` 的 `realpath` 不炸才建的），里面什么都没有。不接管 `list`，
		// 文件树展开任何一级都是空目录——用户会以为电脑上那个工作区是空的。
		//
		// 空串路径就是工作区根本身，侧边栏第一次展开传的正是空串，别当成非法值。
		const originalList = typeof files.list === 'function' ? files.list.bind(files) : undefined;
		if (originalList === undefined) {
			skipped.push('workspaceFiles.list（不是函数，文件树仍看平板本地占位目录）');
		} else {
			/**
			 * @param {any} scope 网关解析出来的 `{sessionId, workspaceRoot}`。
			 * @param {string} path 相对工作区根的路径；空串表示根。
			 * @param {AbortSignal} [signal] 取消信号。
			 * @returns {Promise<any>} `{path, entries, truncated}`。
			 */
			files.list = async (scope, path, signal) => {
				const sessionId = scope?.sessionId;
				if (typeof sessionId !== 'string' || sessionId === '') return originalList(scope, path, signal);
				let remote = false;
				try {
					remote = await isRemote(sessionId);
				} catch {
					return originalList(scope, path, signal);
				}
				if (!remote) return originalList(scope, path, signal);

				try {
					/* 传给电脑端的必须是**相对工作区根**的路径，且不能是空串。
					 *
					 * 上游 `face.ts` 传下来的是**平板上的绝对路径**：根是那个占位
					 * 目录（`.../workspaces/<id>`），子目录是 `根/子目录`。电脑端
					 * 只认相对路径，收到 POSIX 绝对路径会回
					 * `no entry at "/data/..."`；而空串会被当成"没给 path"回
					 * 400 `path is required`——那正是侧边栏第一次展开必挂的原因。
					 *
					 * 所以这里统一折算：先剥掉占位根前缀得到相对段，空的就是根，
					 * 根再换成 `.`（电脑端认它，回的 `path` 仍是空串，形状不变）。
					 * 电脑端自己的绝对路径（`C:\...`）原样放行——它认得并会自己截。 */
					let rel = typeof path === 'string' ? path : '';
					const root = scope?.workspaceRoot;
					if (typeof root === 'string' && root !== '' && rel.startsWith(root)) {
						rel = rel.slice(root.length);
					}
					rel = rel.replace(/^[/\\]+/, '').replace(/[/\\]+$/, '');
					const wirePath = rel === '' ? '.' : rel;
					const listing = await wire.dir(sessionId, wirePath, signal);
					wireLog(`dir(${sessionId}) 列电脑端 ${path === '' ? '(根)' : path} → ${listing?.entries?.length ?? 0} 项`);
					/* 电脑端回的除 `workspaceRoot` 外与核心 `WorkspaceDirectoryListing`
					 * 同形（`path` / `entries` / `truncated`），原样交回去。 */
					return listing;
				} catch (error) {
					logStack(`dir(${sessionId}) 列电脑端 ${path} 失败`, error);
					throw error;
				}
			};
			restores.push(() => {
				files.list = originalList;
			});
		}
	}

	/**
	 * 把一个空的本地会话升级成远程会话。
	 *
	 * 只对**没有任何本地事件**的会话动手：有历史就不能挪，否则用户看到的内容
	 * 会凭空少一截。空会话升级是安全的——电脑那边会按同一个 id 建一个。
	 * @param {string} sessionId 会话 id。
	 * @returns {Promise<boolean>} 升级成功返回 true。
	 */
	async function promoteIfEmpty(sessionId) {
		// 用户在平板上刚新建、明确要本地跑的会话：绝不升级。
		// 这是「平板本地新建的会话必须在平板端运行」这条要求的第二道闸门——
		// `wrapCreate` 拦住了创建时的转发，这里拦住第一条消息时的升级。
		if (localOnly.has(sessionId)) return false;
		// 会话日志明确记着平板路径 = 它本来就在本地跑过，不该被搬走。
		// `localOnly` 只在内存里，重启就没了；这条检查补上那个缺口
		// （实测 session-44f8cb43 就是这样被反复搬回电脑的）。
		if (await remoteByCorpus(sessionId) === false) return false;
		if (!linked) {
			// 用户可能刚打开 app，一个会话都还没点开过，所以 linked 还是 false。
			// 这里主动探一次：能拉到远程列表就说明电脑在，可以升级。
			try {
				await wire.list();
				linked = true;
			} catch (error) {
				wireLog(`[mobile] 电脑连不上，新会话只能留在本地: ${error?.message ?? error}`);
				return false;
			}
		}
		try {
			// sessionQuery 上没有 read()，真名是 readSession()。
			const snapshot = await ctx.sessionQuery.readSession(sessionId);
			const events = Array.isArray(snapshot?.events) ? snapshot.events : [];
			// 新建的会话不是"零事件"——DSH 会先写几条初始化配置。
			// 只有这几类可以当空会话处理，出现任何别的类型就说明真有内容了，
			// 那就不能挪（挪了用户会看到内容凭空少一截）。
			const onlySetup = events.every((event) => INIT_ONLY_TYPES.has(event?.type));
			if (!onlySetup) return false;
			remoteIds.add(sessionId);
			wireLog(`[mobile] 本地空会话升级为远程会话: ${sessionId}`);
			return true;
		} catch (error) {
			wireLog(`[mobile] 升级检查失败，按本地处理: ${error?.message ?? error}`);
			return false;
		}
	}

	/**
	 * 这个 workspaceId 是不是本插件为电脑端建的「电脑/xxx」占位分组。
	 *
	 * 只有挂在这些分组下的新建会话才该转发到电脑，其余一律留在平板本地。
	 * `workspaceByCwd` 与 `workspaceInfo` 是同一批占位分组的两种视图，两个都查
	 * 一遍——只查一个的话，另一处尚未写入时会把本该远程的会话误判成本地。
	 *
	 * @param {string} [workspaceId] 前端带上来的本地 workspaceId。
	 * @returns {boolean} true 表示属于电脑端占位分组。
	 */
	function isDesktopGroupWorkspace(workspaceId) {
		if (typeof workspaceId !== 'string' || workspaceId === '') return false;
		if (workspaceInfo.has(workspaceId)) return true;
		for (const id of workspaceByCwd.values()) {
			if (id === workspaceId) return true;
		}
		return false;
	}

	/**
	 * 包装 `sessionController.create`：在平板点「新会话」时，让电脑端建会话。
	 *
	 * ## 只拦「电脑/xxx」分组下的新会话
	 *
	 * 用户在平板上点「新会话」，绝大多数时候想要的就是**平板本地**的会话，
	 * 跟电脑无关。所以这里先判 `request.workspaceId` 是不是我们建的占位分组：
	 * 不是就原样交给本地实现，一个字节都不碰。
	 *
	 * 以前这里是无条件转发（建完立刻 `wire.create` 并拉进 `remoteIds`），
	 * 后果是平板本地新建的会话被登记成电脑会话，此后每条消息都由电脑执行——
	 * 会话建在平板上，却跑在电脑上。
	 *
	 * ## 为什么必须在 `create` 这一步拦
	 *
	 * 平板上新建的会话如果留本地，`cwd` 是平板沙箱里的目录，电脑根本没有那个
	 * 路径；之后每次 `prompt` 都要靠 `promoteIfEmpty` 事后补救，而且电脑端
	 * 记录下来的 `cwd` 是错的，历史里显示的项目目录也就不对。
	 *
	 * 在 `create` 这一步就转发，电脑端用它自己的目录解析并挂进工作区分组。
	 *
	 * ## 两台机器必须用同一个 id
	 *
	 * `/create` 端点**要求**带上 `sessionId`，而且响应里不回 id（只回
	 * `{ok, created}`，见 `server.js` 的 `ENDPOINTS.create`）。所以 id 必须在
	 * 平板这边先定下来，再拿它去电脑上登记——这样两端就是同一条会话，
	 * 后续 `prompt` / `read` 才对得上。
	 *
	 * ## 目录从哪来
	 *
	 * 只从电脑端已登记的工作区里选（`/list` 不含目录，要走 `/diag/workspaces`），
	 * 并排除已被归档的。**绝不能把平板的路径原样发给电脑**——那会在电脑上
	 * 建出一堆空目录。
	 *
	 * ## 失败要退回本地
	 *
	 * 电脑连不上时不能把「新会话」彻底堵死，否则用户连本地会话都建不了。
	 * 任何一步失败都记日志并走原始实现，行为和装插件之前一致。
	 */
	function wrapCreate() {
		const controller = ctx.sessionController;
		if (controller === undefined || typeof controller.create !== 'function') {
			wireLog('[mobile] sessionController.create 不可用，新会话不会被转发');
			return;
		}
		const original = controller.create.bind(controller);
		controller.create = async (request = {}) => {
			// 本地已有这个会话（或探测失败）就按本地处理，别抢。
			const named = request?.sessionId;
			if (named !== undefined && ctx.sessions?.get?.(named) !== undefined) {
				return original(request);
			}
			// **只有挂在「电脑/xxx」分组下的新建会话才转发到电脑。**
			//
			// 以前的写法是无条件转发，后果是：用户在平板上随便点「新会话」，
			// 插件把它登记到电脑、拉进 `remoteIds`，此后这条会话的每一条消息
			// 都由电脑执行——用户明明是在平板本地新建的，跑到了电脑上。
			// 那正是「平板本地新建的会话必须在平板端运行」这条要求被违反的
			// 全部原因，根子就在这里这一句 `wire.create`。
			//
			// 判据只能是「这个 workspaceId 是不是我们自己建的占位分组」：
			// 平板上原生分组的 id 不在 `workspaceInfo` 和 `workspaceByCwd` 里，
			// 会被判成本地，走原始实现。
			if (!isDesktopGroupWorkspace(request?.workspaceId)) {
				const local = await original(request);
				// 记住「这是用户自己要的本地会话」：`promoteIfEmpty` 见到就绕开，
				// 不会在它发出第一条消息时被偷偷搬到电脑上。
				if (typeof local?.sessionId === 'string') {
					localOnly.add(local.sessionId);
					// 直接钉住归属：这条会话是本机新建的，cwd 必然是平板路径，
					// 不必等日志落盘再读一遍。以后电脑端 `/list` 里就算混进这个 id，
					// `remoteByCorpus` 也会当场把它判回本地并踢出 `remoteIds`。
					corpusOwner.set(local.sessionId, false);
					remoteIds.delete(local.sessionId);
					// 这一行是必须的：以前这个分支一句话都不打，日志里看不出
					// 「到底拦住了没有」，只能靠猜。现在每次本地新建都留证。
					wireLog(`[mobile] 新会话建在本地（workspaceId=${request?.workspaceId ?? '未带'}）: ${local.sessionId}`);
				}
				return local;
			}
			let cwd;
			try {
				// 前端在某个分组下点「新建会话」时会把那个分组的 workspaceId 带上来
				// （`dsh-client-ui-workspace/src/client/navigation.ts:255`）。
				// 既然上面已经确认它是「电脑/xxx」分组，这里就能精确取到该分组
				// 对应的电脑目录，不必再靠兜底。
				cwd = await pickRemoteCwd(request?.workspaceId);
			} catch (error) {
				wireLog(`[mobile] 取电脑工作区失败: ${error?.message ?? error}`);
				cwd = undefined;
			}
			// 先按本地建，拿到平板这边的会话 id；再用同一个 id 去电脑登记。
			// 这样即使电脑连不上，用户也拿到了一个可用的本地会话。
			const created = await original(request);
			const sessionId = created?.sessionId;
			if (sessionId === undefined) return created;
			try {
				const result = await wire.create(sessionId, cwd);
				remoteIds.add(sessionId);
				corpusOwner.set(sessionId, true);
				// 立刻记下它的目录：这条会话是本机新建的，`/list` 还没回它，
				// 不记的话它会被分到兜底组，用户看到的是「刚建的会话跑到别的分组里」。
				if (typeof cwd === 'string' && cwd !== '') {
					remoteMeta.set(sessionId, { ...(remoteMeta.get(sessionId) ?? {}), cwd });
					noteWorkspaceRoot(cwd);
				}
				wireLog(`[mobile] 已在电脑上登记会话 ${sessionId}（${cwd ?? '电脑默认目录'}，created=${result?.created}）`);
			} catch (error) {
				wireLog(`[mobile] 电脑端登记失败，会话留在本地: ${error?.message ?? error}`);
			}
			return created;
		};
		restores.push(() => {
			controller.create = original;
		});
	}

	/**
	 * 从电脑端已登记的工作区里挑一个目录。
	 *
	 * `/list` 只回会话，不带目录；工作区表在 `/diag/workspaces` 里。
	 * 已归档的会话 id 也一并拿来，用于判断工作区是否还有活会话。
	 *
	 * @param {string} [preferredWorkspaceId] 前端带上来的本地 workspaceId。
	 * @returns {Promise<string | undefined>} 电脑上的目录，或 undefined 表示让它用默认目录。
	 */
	async function pickRemoteCwd(preferredWorkspaceId) {
		// 用户就在「电脑/DNADrop」这个分组里点的「新建会话」——直接落到 D:\GitHub\DNADrop。
		if (typeof preferredWorkspaceId === 'string') {
			for (const [cwd, workspaceId] of workspaceByCwd) {
				if (workspaceId === preferredWorkspaceId && cwd !== '') return cwd;
			}
		}
		const payload = await wire.request('list', { lean: true });
		const archived = new Set(
			(Array.isArray(payload?.archivedSessionIds) ? payload.archivedSessionIds : []).map(String),
		);
		let diag;
		try {
			diag = await wire.diagWorkspaces();
		} catch (error) {
			wireLog(`[mobile] /diag/workspaces 不可用，新会话用电脑默认目录: ${error?.message ?? error}`);
			return undefined;
		}
		const workspaces = (Array.isArray(diag?.workspaces) ? diag.workspaces : [])
			.filter((workspace) => typeof workspace?.path === 'string' && workspace.path !== '');
		if (workspaces.length === 0) return undefined;
		// 全部会话都归档的工作区等于"看不见的工作区"，不再往里建新会话。
		const alive = workspaces.filter((workspace) => {
			const ids = Array.isArray(workspace?.sessionIds) ? workspace.sessionIds : [];
			if (ids.length === 0) return true;
			return ids.some((id) => !archived.has(String(id)));
		});
		const pool = alive.length > 0 ? alive : workspaces;
		return pool[0].path;
	}

	/** 包装 `sessionController.prompt`：远程 id 转发电脑。 */
	function wrapPrompt() {
		const controller = ctx.sessionController;
		if (controller === undefined || typeof controller.prompt !== 'function') {
			skipped.push('prompt（sessionController.prompt 不可用）');
			return;
		}
		const original = controller.prompt.bind(controller);
		controller.prompt = async (request, source) => {
			const sessionId = request?.sessionId;
			// 前端这次提交的身份。**一定要往下传**，否则电脑端会随机另造一个
			// （`server.js:573` 的兜底），平板那条本地回显就永远撤不掉。
			//
			// 平板前端在发消息**之前**就先插了一条本地回显，并给这次提交生成了
			// 一个 `requestId`（前端叫 `rpcId`）。电脑端写持久事件时会把它记进
			// `user/message.source.rpcId`（`api-session-controller/src/index.ts:457`），
			// 平板收到后靠它把本地那条回显**撤掉**（`session.ts:936-965`）。
			// 两边 id 对不上，回显就撤不掉——界面表现就是**发了一条消息，
			// 却出现两条一模一样的**。
			const requestId = typeof request?.requestId === 'string' ? request.requestId : undefined;
			if (sessionId !== undefined && !(await isRemote(sessionId))) {
				// 用户在手机上点「New Session」得到的是本地会话，发出去只会用手机
				// 自己的模型——手机通常没配 key，表现就是一条莫名其妙的报错，
				// 而电脑那边什么都没发生。既然他开着这个插件，本意就是遥控电脑。
				//
				// 所以：只要电脑连得上，而且这个会话还是空的（没有本地历史，
				// 升级不会丢东西），就把它升级成远程会话，消息交给电脑执行。
				if (await promoteIfEmpty(sessionId)) {
					const text = (request?.content ?? [])
						.filter((part) => part?.type === 'text')
						.map((part) => part.text ?? '')
						.join('');
					const result = await wire.prompt(sessionId, text, requestId);
					return { accepted: true, remote: result?.result };
				}
				return original(request, source);
			}
			if (sessionId === undefined) {
				return original(request, source);
			}
			wireLog(`[mobile] 转发消息到电脑: ${sessionId}`);
			const text = (request?.content ?? [])
				.filter((part) => part?.type === 'text')
				.map((part) => part.text ?? '')
				.join('');
			const result = await wire.prompt(sessionId, text, requestId);
			return { accepted: true, remote: result?.result };
		};
		restores.push(() => {
			controller.prompt = original;
		});
	}

	/**
	 * 轮询电脑推来的提问，交给本机前端弹卡片。
	 *
	 * 手机端引擎和电脑端是两个进程，前端只认**自己这个引擎**发出的
	 * `user-questions/request`。所以转发分两步：电脑把问题推到线上，
	 * 这里再用本机 `userQuestions.ask()` 触发一次，让手机前端弹出同一张卡片。
	 *
	 * 本机弹不出来（没有前端在听）时立刻 `decline`，把问题交回电脑自己的界面——
	 * 宁可电脑上弹，也不能两边都不弹。
	 *
	 * @returns {() => void} 停止轮询。
	 */
	function startAskLoop() {
		if (askQueue === undefined) {
			wireLog('[mobile] 没有提问队列，提问不会转到手机');
			return () => {};
		}
		const abort = new AbortController();
		/** 已处理过的提问 id，避免重投时重复弹卡片。 */
		const seen = new Set();
		/** 连续失败次数。攒够了就说明电脑端八成换了地址，得重新解析。 */
		let failures = 0;

		(async () => {
			while (!abort.signal.aborted) {
				// 代理现在装得比连接早，所以这里会经历一段「还没连上」。
				// 那不算失败：不计数、不打日志，安静等连接流程把客户端填进来。
				// 否则每次启动都会先刷 5 条失败，再误触发一次地址重解析。
				if (wire.ready !== true) {
					await new Promise((done) => setTimeout(done, 1_000));
					continue;
				}
				let batch;
				try {
					batch = await wire.poll([], abort.signal);
				} catch (error) {
					if (abort.signal.aborted) return;
					failures += 1;
					wireLog(`[mobile] 提问轮询失败（第 ${failures} 次）: ${error?.message ?? error}`);
					// 只退避重试是不够的：电脑端重启后会换一条隧道，手机攥着旧地址
					// 会一直撞在死胡同里。连错几次就重新解析一次地址。
					if (failures >= STALE_AFTER_FAILURES && onStale !== undefined) {
						failures = 0;
						wireLog('[mobile] 连续失败太多次，重新解析电脑地址');
						try {
							await onStale();
						} catch (retryError) {
							wireLog(`[mobile] 重新解析失败: ${retryError?.message ?? retryError}`);
						}
						continue;
					}
					await new Promise((done) => setTimeout(done, 2_000));
					continue;
				}
				failures = 0;
				// 电脑端已经在本机处理掉的，从手机队列里剔掉，卡片随之消失。
				if (Array.isArray(batch.alive)) {
					const dropped = askQueue.retain(batch.alive);
					if (dropped > 0) wireLog(`[mobile] 电脑端已处理 ${dropped} 条，收起对应卡片`);
				}
				// 电脑上谁在跑 → 播报给前端，侧边栏据此转圈。
				//
				// 前端更新 running **只认** `api-session/status` 这一个事件
				// （`dsh-api-session-controller` 的客户端 `index.ts:127`），
				// 而 `api-session/added` 只在 `refreshNow()` 时发一次、
				// 且只在连接建立那一刻调用（`runtime.js:1172`）。
				//
				// 所以不在这里补发的话，转圈状态会冻结在「刚连上电脑」那一瞬：
				// 之后电脑上开跑平板不转，跑完了平板还在转。
				announceRunning(batch.running);
				for (const ask of batch.asks ?? []) {
					if (ask?.id === undefined || seen.has(ask.id)) continue;
					seen.add(ask.id);
					if (seen.size > 256) seen.delete(seen.values().next().value);
					handleAsk(ask, askQueue).catch((error) => {
						wireLog(`[mobile] 处理提问失败: ${error?.message ?? error}`);
					});
				}
			}
		})();

		return () => abort.abort();
	}

	/**
	 * 把「电脑上谁在跑」播报给本机前端。
	 *
	 * 前端侧边栏的转圈只由 `api-session/status` 驱动
	 * （`dsh-api-session-controller/src/client/index.ts:127` → `handleSessionStatus`）。
	 * 这个事件在白名单里（`remote-events.ts:34`，`mode: 'emit'`），
	 * 所以插件可以直接发，不需要改任何外部契约。
	 *
	 * 差分：只在值真的变了才发。`/poll` 没变化时会把同一个值反复带回来
	 * （它挂到超时后仍然返回完整快照），照单全发等于每轮都让前端重算侧边栏。
	 *
	 * 从差分表里消失的 id 不做处理：电脑端只是不再报告它，不代表"跑完了"，
	 * 更不代表它被删了——擅自补一条 `false` 会在下次刷新前把它误标成空闲。
	 *
	 * @param {[string, boolean][]|undefined} pairs 电脑端给的 `[sessionId, running]` 列表。
	 * @returns {void}
	 */
	function announceRunning(pairs) {
		if (!Array.isArray(pairs) || pairs.length === 0) return;
		if (typeof ctx.emit !== 'function') return;
		let changed = 0;
		for (const pair of pairs) {
			if (!Array.isArray(pair) || pair.length < 2) continue;
			const [sessionId, running] = pair;
			if (typeof sessionId !== 'string' || sessionId === '') continue;
			const next = running === true;
			if (lastRunning.get(sessionId) === next) continue;
			lastRunning.set(sessionId, next);
			try {
				ctx.emit('api-session/status', sessionId, next);
				changed += 1;
			} catch (error) {
				wireLog(`[mobile] 播报运行状态 ${sessionId} 失败: ${error?.message ?? error}`);
			}
		}
		if (changed > 0) wireLog(`[mobile] 已播报 ${changed} 条会话的运行状态`);
	}

	/**
	 * 把一个远程提问变成手机上的卡片，等回答再回传。
	 *
	 * @param {any} ask 电脑推来的提问。
	 * @param {any} questions 本机 userQuestions 服务。
	 * @returns {Promise<void>} 完成。
	 */
	async function handleAsk(ask, queue) {
		if (queue === undefined) {
			// 没有队列（理论上不该发生）：直接交回电脑端，别让提问悬空。
			await wire.answer(ask.id, null);
			return;
		}
		// **不走 `userQuestions.ask()`**：DSH 的提问卡片绑在会话上，
		// 手机端不持有会话，调了也只会拿回 NO_PROVIDER。改由本插件的浮层收集答案。
		const payload = await queue.wait(ask);
		if (payload === undefined) {
			wireLog(`[mobile] 提问 ${ask.id} 在手机上超时未答，交回电脑`);
			await wire.answer(ask.id, null);
			return;
		}
		// 提问回 answers，审批回 outcome，原样透传给电脑端。
		const count = Array.isArray(payload.answers) ? payload.answers.length : 0;
		wireLog(`[mobile] 已回答 ${ask.id}（${count} 项${payload.outcome === undefined ? '' : `，审批 ${payload.outcome}`}）`);
		await wire.answer(ask.id, payload);
	}

	/**
	 * 把电脑上的会话逐条播报给本机 Host，让它们进入会话列表。
	 *
	 * 为什么非 emit 不可：侧边栏渲染时，一个 `workspace.sessionIds` 里的 id
	 * 必须能在会话列表里查到"摘要"，查不到就被静默跳过（core 的 tree.ts：
	 * `const summary = list.byId[id]; if (summary === undefined) continue`）。
	 * 而 `list.byId` 只有两个来源——启动/重连时拉一次 `session.list`，以及
	 * `api-session/added` 播报。插件装好时那次拉取早已过去，电脑那时还没连上，
	 * 所以只有播报这条路能把摘要补进去。
	 *
	 * `api-session/added` 在平台的白名单里（remote-events.ts），本机会话正是
	 * 靠它出现在侧边栏上的，所以这条通道对我们是通的、且不需要改任何外部契约。
	 *
	 * 只播报未归档的会话：已归档的连 id 都不进 remoteIds，这里也自然拿不到。
	 *
	 * @param {any[]} items 远程 `/list` 里通过归档过滤的条目。
	 */
	function announceRemoteSessions(items) {
		if (!Array.isArray(items) || items.length === 0) return;
		if (typeof ctx.emit !== 'function') {
			wireLog('[mobile] ctx.emit 不可用，无法播报远程会话（侧边栏会缺行）');
			return;
		}
		let announced = 0;
		for (const item of items) {
			const sessionId = item?.sessionId;
			if (typeof sessionId !== 'string' || sessionId === '') continue;
			// 结构必须贴 SessionSummary：少 agentAvailable/running/blank 会被前端
			// 当成残缺行。标题不在 summary 上，要单独放进 projections 的值里。
			const title = titleOf(item);
			const summary = {
				sessionId,
				updatedAt: typeof item?.updatedAt === 'number' ? item.updatedAt : 0,
				agentAvailable: item?.agentAvailable === true,
				formatStatus: 'current',
				running: item?.running === true,
				// `blank` 必须照抄电脑端的值，**不能**硬编码成 false。
				//
				// 电脑端界面上看不见"刚建好还没发第一句"的空会话：前端靠
				// `manager.ts:291 effectiveBlank()` = `summary.blank && !engaged`
				// 把它过滤掉（`lineage.ts:29` 也注明 "lists hide blank sessions"）。
				// 我原来写死 false，等于把电脑端已隐藏的空会话强行变成正常行——
				// 于是平板比电脑多出一条（实测：DNADrop 下电脑端 1 条，平板 2 条，
				// 多出来的那条是 session-47b30f4d，blank:true / title:null）。
				blank: item?.blank === true,
				...(typeof item?.cwd === 'string' && item.cwd !== '' ? { cwd: item.cwd } : {}),
				...(title === undefined
					? {}
					: { projections: { kind: 'cached', asOfSeq: 0, values: { title } } })
			};
			try {
				ctx.emit('api-session/added', summary);
				announced += 1;
			} catch (error) {
				wireLog(`[mobile] 播报远程会话 ${sessionId} 失败: ${error?.message ?? error}`);
			}
		}
		wireLog(`[mobile] 已播报 ${announced} 条远程会话给本机会话列表`);
	}

	/**
	 * 包装 `sessionController.follow`：把远程会话的「实时事件流」接到电脑端。
	 *
	 * ## 为什么必须包它
	 *
	 * 前端打开会话后，**后续所有更新都从这条流进来**，而不是靠重新读快照：
	 *
	 *     transport.js:98   async *follow(request, signal) {
	 *     transport.js:100      for await (const frame of this.remote.session.follow({...}))
	 *
	 * 流的核心在 `index.js:2685` 那句 `yield* queue.items()`——队列由本机
	 * 的 `EventListener` 灌数据。远程会话的事件根本不发生在本机，所以这条
	 * 队列**永远是空的**：快照能出来（那是 `usingObservation` 从我们代理拿的），
	 * 之后的新内容却一条都到不了。
	 *
	 * 症状就是：电脑端明明回复了、`turn/end` 都写完了，平板界面上却一直没有。
	 * `api-session/activity` 救不了——`manager.js:636-638` 只 `recordMutation`，
	 * 不碰已打开会话的内容。
	 *
	 * ## 帧格式（`typert.host.js:4138` / `:4114`）
	 *
	 *     {type:'snapshot', header, cursor, records, hasMore, projections, assistantStream?}
	 *     {type:'event', event: SessionWireEvent}
	 *     {type:'assistant-stream', frame: SessionAssistantStreamFrame}
	 *
	 * 客户端 `journal-stream.js:196-213` 对 event 帧有两条硬约束：
	 *   - `cursor <= lastCursor` → **直接丢弃**（不报错，静默丢）
	 *   - `first > lastCursor + 1` → 判为缺口，触发一次 repair 重拉
	 * 所以这里必须严格「从快照 cursor 之后、逐条连续」地吐，既不能重也不能跳。
	 *
	 * ## 为什么用轮询
	 *
	 * quick tunnel 上没有 SSE/WebSocket 推给我们，`/poll` 那条长轮询是给
	 * askQueue 用的。这里用 5 秒一次的 `/page` 增量，够接近实时，
	 * 也不额外占用电脑端的常连接。
	 */
	function wrapFollow() {
		const controller = ctx.sessionController;
		if (controller === undefined) {
			skipped.push('follow（ctx.sessionController 不存在）');
			return;
		}
		if (typeof controller.follow !== 'function') {
			skipped.push('follow（sessionController.follow 不是函数）');
			return;
		}
		const original = controller.follow.bind(controller);
		/**
		 * 远程会话的 follow：先出快照，再按 5 秒轮询增量吐 event 帧。
		 *
		 * @param {any} request 网关下发的 follow 请求。
		 * @param {AbortSignal} [signal] 取消信号。
		 * @returns {AsyncGenerator<any>} 帧序列。
		 */
		controller.follow = async function* followRemote(request, signal) {
			const sessionId = request?.address?.kind === 'subagent'
				? request.address.childSessionId
				: request?.address?.sessionId;
			if (typeof sessionId !== 'string' || sessionId.length === 0) {
				yield* original(request, signal);
				return;
			}
			let remote = false;
			try {
				// 归属判定本身不依赖电脑在线（读本地会话日志），先做掉。
				const verdict = await remoteByCorpus(sessionId);
				remote = await isRemote(sessionId);
				// 还没连上电脑时不急着定案：再等一会儿。
				//
				// 这一段的必要性有日志实证：08:50:05 follow 订阅进来，
				// 那时电脑还没连上（08:50:13 才「已连上电脑」），
				// `isRemote` 拿不到远程列表、探测也失败，于是判成本地流；
				// 08:50:15 远程列表就绪，用户 08:50:16 发的消息也确实转发到
				// 电脑执行了——但平板这条流从没改判，回复一条都显示不出来。
				//
				// 所以这里等到电脑就绪再重判一次。三种情况不等：
				// 已判远程（没什么可等的）、会话日志已明确说是平板本地、
				// 本机还有活会话（用户眼前这个必须立刻响应）。
				if (!remote
					&& verdict !== false
					&& wire.ready !== true
					&& Date.now() - INSTALLED_AT < FOLLOW_WIRE_WAIT_WINDOW_MS
					&& ctx.sessions?.get?.(sessionId) === undefined) {
					const deadline = Date.now() + FOLLOW_WIRE_WAIT_MS;
					while (wire.ready !== true && Date.now() < deadline && !signal?.aborted) {
						await new Promise((done) => setTimeout(done, WIRE_POLL_MS));
					}
					if (wire.ready === true) {
						remote = await isRemote(sessionId);
						if (remote) wireLog(`[mobile] follow(${sessionId}) 等待连接后改判为远程会话`);
					}
				}
			} catch {
				yield* original(request, signal);
				return;
			}
			if (!remote) {
				yield* original(request, signal);
				return;
			}

			// 打开：拿一份完整快照（含 projections / assistantStream，缺了前端会抛）。
			let snapshot;
			try {
				snapshot = await refresh(sessionId);
			} catch (error) {
				logStack(`follow(${sessionId}) 打开失败`, error);
				throw error;
			}
			const records = Array.isArray(snapshot.events)
				? snapshot.events.filter((event) => event !== undefined).map((event) => ({ type: 'event', event }))
				: [];
			// 快照的 cursor 必须取**这批记录里最大的 seq**，而不是 snapshot.cursor。
			// snapshot.cursor 是电脑端日志末尾，可能比我们这页的末尾更靠后；
			// 用它当起点会让「5 秒后拉到的增量」全被判成 <= lastCursor 而丢掉。
			let lastCursor = records.length === 0
				? (typeof snapshot.cursor === 'number' ? snapshot.cursor : -1)
				: records[records.length - 1].event.seq;
			// `assistantStream` 基线：**必须给**，不能省。
			//
			// 客户端 `transport.js:103` 把 `assistantStream: true` 写死在请求里
			// （不是我们能关的开关），紧接着 `:109-111` 就规定：
			//
			//     if (frame.assistantStream === undefined)
			//         throw new RemoteError('gateway/internal',
			//             'session assistant stream omitted its opted-in opening baseline')
			//
			// 「你要了，就得给」，缺了直接抛——这正是平板报的那句错。
			// 而 `/page` 和 `/read` 都不带这个字段（它只属于 follow 自己），
			// 所以电脑端正常回的包里没有，只能由我们补。
			//
			// `{revision: 0}` 是 schema 合法的「没有进行中尝试」基线：
			// `typert.host.js:815-825` 里 `activeAttempt` 是 `.optional()`，
			// 缺了就等于「此刻没有正在流式输出的这一轮」。
			//
			// 含义要说清楚：它**不代表**电脑端正在生成的文字会实时流到平板。
			// 我们的增量来自 5 秒轮询，流式内容要等它落成 `assistant/message`
			// 那条持久事件才会出现——显示会「整段蹦出来」，而不是一个字一个字出。
			// 这不是撒谎，是给不出没有的东西；给 0 比抛异常让会话打不开强得多。
			//
			// revision 必须与后续帧自洽：客户端 `:126` 要求
			// `frame.revision === (上次 revision ?? 0) + 1`。我们不产
			// `assistant-stream` 帧，所以不会有 revision 冲突。
			const assistantStream = snapshot.assistantStream === undefined
				? { revision: 0 }
				: snapshot.assistantStream;
			// `projections` 在 `ensureProjections()` 里可能是「后台补、本次先空」，
			// 而 schema 里它是必需对象（`typert.host.js:496`）。缺了就退化成一个
			// 空投影，别让 schema 校验在序列化那一步把整个会话打不开。
			const projections = snapshot.projections === undefined
				? { asOfSeq: lastCursor, values: {} }
				: snapshot.projections;
			wireLog(
				`follow(${sessionId}) 打开 → ${records.length} 条, cursor=${lastCursor}`
				+ ` projections=${snapshot.projections === undefined ? '缺失(补空)' : '有'}`
				+ ` assistantStream=${snapshot.assistantStream === undefined ? '缺失(补 revision=0)' : '有'}`
			);
			yield {
				type: 'snapshot',
				header: snapshot.header,
				cursor: lastCursor,
				records,
				hasMore: snapshot.hasMore === true,
				projections,
				assistantStream
			};

			// 之后每 5 秒问一次电脑端「快照之后有没有新事件」。
			let failures = 0;
			while (!signal?.aborted) {
				await new Promise((done) => setTimeout(done, WATCH_POLL_MS));
				if (signal?.aborted) return;
				let page;
				try {
					// 参数与 `refresh(id, 'tail')` 保持一致（那套已在真机跑通）。
					//
					// 刻意**不带** `beforeSeq`：带了会走进 wrapPage 的「往回翻」分支，
					// 而这里要的是「最新的一段」。也不要走 `refresh('tail')`——
					// 它失败时会退回整份 `/read`（实测 27 秒 / 2 MB），
					// 放在 5 秒一轮的轮询里等于每轮都可能把电脑端拖死。
					page = await wire.page(sessionId, {
						maxMessages: TAIL_POLL_MESSAGES,
						turnWindow: { minMessages: TAIL_POLL_MESSAGES, minTurns: 2 }
					}, signal);
					failures = 0;
				} catch (error) {
					if (signal?.aborted) return;
					failures += 1;
					// 偶发超时不要打断前端：这条流一断，界面就停在原地。
					if (failures <= STALE_AFTER_FAILURES) continue;
					logStack(`follow(${sessionId}) 轮询连续失败 ${failures} 次`, error);
					throw error;
				}
				const incoming = Array.isArray(page?.records)
					? page.records
						.map((record) => record?.event)
						.filter((event) => event !== undefined && typeof event.seq === 'number')
						.sort((left, right) => left.seq - right.seq)
					: [];
				for (const event of incoming) {
					// 严格递增：`journal-stream.js:196` 对 <= lastCursor 的帧静默丢弃。
					if (event.seq <= lastCursor) continue;
					// 跳号会让客户端判缺口并重拉。这里不硬造，记一笔后把游标推过去，
					// 让客户端自己的 repair 逻辑去补（它比我们更清楚要不要重开窗口）。
					if (event.seq !== lastCursor + 1) {
						wireLog(`follow(${sessionId}) 缺口 ${lastCursor + 1}..${event.seq - 1}，交给客户端 repair`);
					}
					lastCursor = event.seq;
					yield { type: 'event', event };
				}
			}
		};
		restores.push(() => {
			controller.follow = original;
		});
	}

	wrapList();
	wrapQuery();
	wrapPage();
	wrapFollow();
	wrapPrompt();
	wrapCreate();
	wrapWorkspace();
	wrapWorkspaceFiles();
	const stopAskLoop = startAskLoop();

	wireLog(
		skipped.length === 0
			? '[mobile] 代理已安装（list/read/observeSession/listSessions/prompt/create/workspace.follow/ask/workspaceFiles.read）'
			: `[mobile] 代理部分安装，以下没装上: ${skipped.join('；')}`
	);

	/**
	 * 代理装好、握手成功之后，主动催一次界面刷新。
	 *
	 * 为什么需要这一步：`workspace.follow` 是**长连接生成器**，前端在页面
	 * 加载时就把它订阅住了，之后只消费流里的帧。我们的注入逻辑是"每来一帧
	 * 就往里塞远程 sessionIds"，所以只要没有新帧，前端就永远停在订阅那一刻
	 * 的列表上——表现就是"代理明明装好了，侧边栏却一个电脑端会话都没有"。
	 *
	 * 所以这里不等前端自己动，主动制造一次服务端变更：
	 * 对「电脑」工作区做一次同名 rename。工作区变更会被推成 upsert 帧，
	 * 流经我们的包装时带出远程 sessionIds，前端于是重新渲染列表。
	 *
	 * 只改标题、且改的是我们自己建的那个工作区，用户的真实数据不受影响。
	 *
	 * @returns {Promise<void>} 完成（失败只记日志，不影响已建立的功能）。
	 */
	async function refreshNow() {
		// 先把远程 id 拉齐：注入要用它，空着就白催一次。
		try {
			const timeout = AbortSignal.timeout(8_000);
			// 用 request 而不是 wire.list()：归档集合在响应外层，
			// list() 只解包 sessions，会把 archivedSessionIds 丢掉。
			// 丢掉的后果不是"少显示"，而是**归档会话被注入回侧边栏**——
			// 那直接违反了「平板只显示电脑上未归档的会话」这条要求。
			const payload = await wire.request('list', { lean: true }, { signal: timeout });
			const sessions = payload?.sessions;
			const items = Array.isArray(sessions)
				? sessions
				: (Array.isArray(sessions?.items) ? sessions.items : []);
			const archivedIds = Array.isArray(payload?.archivedSessionIds)
				? payload.archivedSessionIds
				: (Array.isArray(sessions?.archivedSessionIds) ? sessions.archivedSessionIds : []);
			const archived = new Set(archivedIds.map(String));
			let added = 0;
			let hidden = 0;
			let reclaimed = 0;
			/** @type {any[]} 通过归档过滤、真正要露出来的条目（播报要用原始元数据）。 */
			const visible = [];
			for (const item of items) {
				if (item?.sessionId === undefined) continue;
				// 归档的不进 remoteIds：它一旦进去，之后每一帧 baseline 都会被注入。
				if (archived.has(String(item.sessionId))) {
					hidden += 1;
					continue;
				}
				// **这里是每一轮都会把「平板本地会话」重新塞回 remoteIds 的地方。**
				//
				// 旧版 `wrapCreate` 无条件转发，电脑上因此躺着若干平板会话；
				// 只要这里不加判别地 `remoteIds.add`，它们就会在每次刷新时复活，
				// 于是 `isRemote` 一律为真、消息一律发去电脑——
				// 「平板本地新建的会话还是在电脑端跑」就是这么持续下去的。
				// 判据用电脑端自己回的 `cwd`（`/list` 带这个字段），
				// 不必读本地日志，也就不受任何磁盘 IO 影响。
				if (ownerFromCwd(item?.cwd) === false) {
					remoteIds.delete(item.sessionId);
					reclaimed += 1;
					continue;
				}
				if (!remoteIds.has(item.sessionId)) added += 1;
				remoteIds.add(item.sessionId);
				rememberRemoteMeta(item);
				visible.push(item);
			}
			wireLog(`[mobile] 远程列表就绪：${remoteIds.size} 条（新增 ${added} 条，隐藏归档 ${hidden} 条，收回本地 ${reclaimed} 条）`);
			// 后台预热投影缓存。
			//
			// 投影只能在 `/list` 的**完整模式**里拿到，而它要 1 MB / 6.6–14 秒。
			// 如果等用户点开会话时才现拉，那一次打开就会多等十几秒——
			// 正好撞上 `/page` 本来就要 2–8 秒的预算，很容易被 AbortSignal 掐掉
			// （实测日志里就有 `分页读取不可用，退回整份读取: This operation was aborted`）。
			//
			// 所以趁会话列表刚就绪、用户还在看列表时就先拉一遍。
			// 不 await：它慢它的，不能挡住"会话先出来"这件事。
			void projectionsFor(String(visible[0]?.sessionId ?? '')).catch(() => {});
			// 只把 id 塞进工作区是不够的：侧边栏每一行还要在会话列表里有一条"摘要"，
			// 没有摘要的 id 会被前端直接丢掉（tree.ts 里那句 `summary === undefined → continue`）。
			// 摘要只能由 Host 播报出来，所以这里逐条 emit 一次。
			//
			// 播报放在「取分组名」**之前**：取名字要走一次 /diag/workspaces，
			// 实测首次 5.1 秒。它只影响分组标题好不好看，不该挡住「会话先出来」。
			announceRemoteSessions(visible);
			// 分组名要跟电脑上的工作区标题一致（「电脑/DNADrop」而不是
			// 「电脑/GitHub」这种目录最后一级）。标题只存在于 `/diag/workspaces`，
			// 拿不到就退化成目录最后一级，不影响分组本身。
			await rememberWorkspaceNames();
		} catch (error) {
			wireLog(`[mobile] 主动刷新时拉远程列表失败: ${error?.message ?? error}`);
			return;
		}
		if (remoteIds.size === 0) {
			wireLog('[mobile] 电脑上还没有会话，跳过刷新');
			return;
		}
		// 按目录把每个「电脑/xxx」分组都建出来（顺带改名）。
		// 已经有时不再靠改标题触发 upsert：rename 只改标题、会话归属没变，
		// 前端那份列表不会因此重算（日志实证：upsert 触发了，侧边栏依旧空着）。
		// 真正有效的是让每条活着的 follow 流重放一帧 baseline。
		const controller = ctx.workspaceController;
		if (controller === undefined) {
			skipped.push('refreshNow（ctx.workspaceController 不存在）');
			return;
		}
		await groupByWorkspace([...remoteIds]);
		if (replaySinks.size === 0) {
			wireLog('[mobile] 主动刷新：当前没有活跃的 follow 流可重放');
			return;
		}
		for (const sink of replaySinks) {
			try {
				sink();
			} catch (error) {
				wireLog(`[mobile] 请求重放失败: ${error?.message ?? error}`);
			}
		}
		wireLog(`[mobile] 主动刷新：已请求 ${replaySinks.size} 条 follow 流重放（远程 ${remoteIds.size} 条）`);
	}

	return {
		uninstall: () => {
			stopAskLoop();
			for (const restore of restores.reverse()) {
				try {
					restore();
				} catch (error) {
					wireLog(`[mobile] 卸载失败: ${error?.message ?? error}`);
				}
			}
		},
		refreshNow
	};
}
