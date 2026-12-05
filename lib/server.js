/**
 * 电脑端（desktop role）：把本机真实的 DSH 会话以 HTTP 暴露出去。
 *
 * 这里**不复制、不改写、不缓存任何会话数据**——每个端点都直接转发到引擎自己的服务，
 * 也就是说远端看到的就是本机看到的那一份。这是整个方案不出现一致性 bug 的根本原因：
 * 手机端没有副本，就没有"副本落后/超前"这回事。
 */

import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { join } from 'node:path';

/**
 * 提问等手机回答的默认超时。
 *
 * 60 秒是有意的折中：太短会在用户掏手机时白白弹到电脑上，太长会让电脑端一直干等。
 * 超时**不是错误**，只是把问题交回本机前端。
 */
const ASK_TIMEOUT_MS = 60_000;

/** 同一提问重投间隔：足够手机端去重，又不至于真丢了就没人知道。 */
const ASK_REDELIVER_MS = 3_000;

import { STATE_DIR, wireLog } from './log.js';
import {
	ENDPOINTS,
	POLL_HOLD_MS,
	PROTO_VERSION,
	ROUTE_PREFIX,
	WireError,
	isId,
	readJsonBody,
	statusOfCode,
	toErrorBody,
	writeJson
} from './proto.js';

/** 长轮询期间检查新事件的间隔。够小以至于感觉是实时，够大以至于不空转 CPU。 */
const POLL_TICK_MS = 120;

/** 算投影最多等多久。超了就当这份没有，别让一次大会话把整页拖住。 */
const PROJECTION_TIMEOUT_MS = 8_000;

/**
 * 把引擎对象里可 JSON 化的部分取出来。
 *
 * `read()` 返回的 observation 带 `projections`，其中可能含函数或循环引用。
 * 直接 `JSON.stringify` 会抛，所以这里逐字段尝试，失败就**丢掉该字段而不是丢掉整个响应**。
 *
 * @param {any} observation 从 readSession 归一化出来的观察结果。
 * @returns {{header: any, events: any[], cursor: number, inheritedEventCount: number, projections?: any}}
 */
function serializeObservation(observation) {
	const payload = {
		header: observation.header,
		events: observation.events,
		cursor: observation.cursor,
		inheritedEventCount: observation.inheritedEventCount ?? 0
	};
	if (observation.projections !== undefined) {
		try {
			// 探一次：不可序列化就整块不用，别让前端拿到半个 projections。
			JSON.stringify(observation.projections);
			payload.projections = observation.projections;
		} catch {
			/* 丢掉 projections，header + events 足够渲染 */
		}
	}
	return payload;
}

/**
 * 取一个会话的投影基线，给 `/page`、`/read` 补上前端必需的那一块。
 *
 * 前端打开会话时会 `usingObservation({projection:true})`，拿到 observation 后再调
 * `projections(observation)`；observation 上没有 `projections` 就直接抛
 * `session/projections-unavailable`，界面显示「历史加载失败」——**每一条都这样**。
 *
 * 核心的 `sessionController.page` 只在地址是 subagent 时才带投影
 * （`projection: request.address.kind === 'subagent'`），普通会话一律
 * `projectionMode: 'none'`，所以 page 天生没有 projections，必须在这里单独取。
 *
 * 平坦到尾部：同一个租约里既拿到 projections 也拿到 inheritedEventCount，
 * 比先 observe 再 listSessions 省一次会话定位。
 *
 * 用 `observeSession(..., {projectionMode:'all'})` 拿租约，取完**必须 dispose**，
 * 否则定位会话后每个会话泄漏一个租约。
 *
 * @param {any} ctx 插件上下文。
 * @param {string} sessionId 会话 id。
 * @returns {Promise<{projections?: any, inheritedEventCount?: number}>} 取不到时返回空对象。
 */
async function readProjectionExtras(ctx, sessionId) {
	const observe = ctx.sessionQuery?.observeSession;
	if (typeof observe !== 'function') return {};
	const startedAt = Date.now();
	let lease;
	try {
		lease = await observe.call(ctx.sessionQuery, sessionId, {
			projectionMode: 'all',
			signal: AbortSignal.timeout(PROJECTION_TIMEOUT_MS)
		});
	} catch (error) {
		// 投影是锦上添花：拿不到就让前端退回"没有投影"，不要把它升级成整页失败。
		wireLog(`[projection] 取投影失败（${error?.message ?? error}），本页不带 projections`);
		return {};
	}
	try {
		const extras = {};
		const snapshot = lease?.projections;
		if (snapshot !== undefined && snapshot !== null) {
			// 探一次可序列化性：投影里有函数/循环引用时整块丢掉，
			// 别让 writeJson 在最后一步抛，那样连 header 和 events 都发不出去。
			try {
				JSON.stringify(snapshot);
				extras.projections = {
					asOfSeq: snapshot.asOfSeq,
					values: snapshot.values
				};
			} catch {
				wireLog('[projection] 投影不可序列化，本页不带 projections');
			}
		}
		if (typeof lease?.inheritedEventCount === 'number') {
			extras.inheritedEventCount = lease.inheritedEventCount;
		}
		// 记耗时：这是唯一"真的去算投影"的地方。
		// 大会话上如果显示成几秒，就得改成"打开时算一次、翻页复用"。
		const spent = Date.now() - startedAt;
		if (spent >= 1_000) wireLog(`[projection] ${sessionId} 算投影耗时 ${spent}ms`);
		return extras;
	} finally {
		try {
			lease?.[Symbol.dispose]?.();
		} catch {
			/* 租约释放失败不该影响已经取到的数据 */
		}
	}
}

/**
 * 读出某个会话在 `sinceSeq` 之后的事件。
 *
 * 增量靠事件的 `seq` 过滤，不依赖任何本地计数器——`seq` 是引擎自己写的权威值，
 * 我们只读不推算。
 *
 * @param {any} ctx 插件上下文。
 * @param {string} sessionId 会话 id。
 * @param {number} sinceSeq 已经拿到的最后一个 seq。
 * @returns {Promise<{events: any[], cursor: number}>} 增量事件与最新游标。
 */
/**
 * 电脑上有没有这个会话。
 *
 * 手机端可能带着一个它自己在本地新建的 id 过来，电脑这边没有。
 * @param {any} ctx 插件上下文。
 * @param {string} sessionId 会话 id。
 * @returns {Promise<boolean>} 存在返回 true。
 */
async function sessionExists(ctx, sessionId) {
	try {
		const loaded = await ctx.sessionQuery.readSession(sessionId);
		return loaded !== undefined && loaded !== null;
	} catch {
		return false;
	}
}

async function readEventsSince(ctx, sessionId, sinceSeq) {
	// sessionQuery 上没有 read()。真实方法 readSession(id) 只吃一个参数，
	// 返回 {session, inheritedEventCount, events}，也没有可 dispose 的租约。
	const loaded = await ctx.sessionQuery.readSession(sessionId);
	const all = Array.isArray(loaded?.events) ? loaded.events : [];
	const events = all.filter((event) => typeof event?.seq === 'number' && event.seq > sinceSeq);
	const last = all.length === 0 ? -1 : (all[all.length - 1].seq ?? -1);
	return { events, cursor: last };
}

/**
 * 把一个按 `cwd` 建出来的会话挂到对应的工作区上。
 *
 * **这是在补核心留下的一个坑。** `sessionController.create()` 的语义是：
 * 传 `workspaceId` 才 attach，只传 `cwd` 就**不 attach**
 * （`dsh-api-session-controller/src/commands.ts:120-158`，`workspace` 为
 * `undefined` 时整段 `attachSession` 被跳过）。
 *
 * 于是手机端从「电脑 / 某文件夹」分组里新建的会话在电脑上成了**孤儿**：
 * 会话文件真实存在、`/list` 也能查到、`cwd` 也正确，但它不在任何工作区的
 * `sessionIds` 里。而电脑端侧边栏是**按工作区分组渲染**的
 * （`workspace.sessionIds` 就是那份唯一的成员账本），所以这个会话在电脑上
 * "看不见"——用户报的「平板新建的会话电脑端没出现」就是这一步造成的。
 *
 * 做法：按 `cwd` 找到已登记的工作区，没有就用同一个目录建一个
 * （`create()` 对同一路径是幂等的，不会建出重复分组），再 attach。
 * 全程只补成员关系，**不碰会话日志、不碰任何已有成员顺序**。
 *
 * 任何失败都只记日志、不抛：会话本身已经建好且能用，成员关系补不上
 * 最多是分组里不显示，不该让整条消息发不出去。
 *
 * @param {any} ctx 插件上下文。
 * @param {string} sessionId 刚建出来的会话 id。
 * @param {string} cwd 这个会话所在的目录（电脑上的真实路径）。
 * @returns {Promise<void>} 完成后无需返回值。
 */
async function attachToWorkspaceByCwd(ctx, sessionId, cwd) {
	const registry = ctx.workspaceRegistry;
	if (registry === undefined || typeof registry.create !== 'function') {
		return;
	}
	// 已经是某个工作区的成员就别再动：`attachSession` 会把 id 插到
	// `sessionIds` 最前面，无脑重挂会打乱用户排好的顺序。
	try {
		const owned = registry.list?.() ?? [];
		for (const workspace of owned) {
			if (Array.isArray(workspace?.sessionIds) && workspace.sessionIds.includes(sessionId)) return;
		}
		let target;
		try {
			target = await registry.resolveByPath?.(cwd);
		} catch {
			// `resolveByPath` 在目录不存在时会 reject；交给下面的 create 去报。
			target = undefined;
		}
		if (target === undefined) target = await registry.create(cwd);
		if (target === undefined) return;
		await target.attachSession(sessionId);
		wireLog(`[分组] 会话 ${sessionId} 已挂到「${target.title ?? target.path}」`);
	} catch (error) {
		wireLog(`[分组] 挂分组失败（不影响会话本身）: ${error?.message ?? error}`);
	}
}

/**
 * 让电脑上存在这个 id 的会话，并把它挂进对应分组。
 *
 * 两条路要用它：
 * 1. `ENDPOINTS.create`——平板刚点完「新会话」，**还没有任何消息**就要同步；
 * 2. `ENDPOINTS.prompt` 的懒建——老客户端没走 create 时兜底。
 *
 * 幂等：会话已存在就只补分组归属（`attachToWorkspaceByCwd` 对已是成员的
 * 会话直接返回），所以重复调用安全。
 *
 * @param {any} ctx 插件上下文。
 * @param {string} sessionId 会话 id（两端同一个）。
 * @param {string|undefined} cwd 电脑上的目录；缺省时落到电脑默认工作区。
 * @param {string} tag 日志前缀。
 * @returns {Promise<{created: boolean}>} 这次是否真的新建了。
 */
async function ensureSessionOnDesktop(ctx, sessionId, cwd, tag) {
	if (await sessionExists(ctx, sessionId)) {
		if (cwd !== undefined) await attachToWorkspaceByCwd(ctx, sessionId, cwd);
		return { created: false };
	}
	wireLog(`[${tag}] 电脑上没有 ${sessionId}，按这个 id 建一个`);
	if (cwd !== undefined) wireLog(`[${tag}] 新建会话落在目录: ${cwd}`);
	await ctx.sessionController.create({ sessionId, cwd });
	if (cwd !== undefined) await attachToWorkspaceByCwd(ctx, sessionId, cwd);
	return { created: true };
}

/**
 * 电脑上每个会话是否正在跑，作为 `[id, running]` 列表。
 *
 * 手机端要靠它让侧边栏转圈。**不能读 `session.running`**：那是落盘的字段，
 * agent 跑完不会把它拨回去，读它等于永远转圈。真正的活口是引擎里那个
 * agent 实例的 `status`，它随一轮结束回到 `idle`。
 *
 * 遍历源用 `sessions.list()`：核心的 session 服务只暴露 `get()` / `list()`
 * （`dsh-session/lib/index.js:2072` / `:2079`），**没有 `entries()`**。
 * 写成 `entries()` 会恒返回空列表，侧边栏就再也不会转圈。
 *
 * @param {any} ctx 插件上下文。
 * @returns {Array<[string, boolean]>} 会话 id 与是否在跑。
 */
function readRunning(ctx) {
	const out = [];
	const sessions = ctx?.sessions;
	const agents = ctx?.agents;
	if (sessions === undefined || typeof agents?.get !== 'function') return out;
	let listed;
	try {
		listed = typeof sessions.list === 'function' ? sessions.list() : undefined;
	} catch {
		return out;
	}
	if (!Array.isArray(listed)) return out;
	for (const session of listed) {
		const id = session?.id;
		if (typeof id !== 'string' || id === '') continue;
		out.push([id, agents.get(id)?.status === 'running']);
	}
	return out;
}

/**
 * `readRunning()` 的可比字符串，用来判断"转圈状态变了没有"。
 *
 * 轮询本来只在有新事件时才回话，可"跑完了但没新事件"也是一种变化——
 * 不比较这个键，侧边栏的圈会一直转下去。
 *
 * @param {any} ctx 插件上下文。
 * @param {Array<[string, boolean]>} [running] 已经算好的列表，省一次枚举。
 * @returns {string} 稳定可比的键。
 */
function readRunningKey(ctx, running = readRunning(ctx)) {
	return running
		.filter(([, isRunning]) => isRunning)
		.map(([id]) => id)
		.sort()
		.join(',');
}

/**
 * 创建一个电脑端服务实例。
 *
 * @param {any} ctx 插件上下文。
 * @param {{token: string, port?: number, bind?: string}} options 令牌与监听参数。
 * @returns {{origin: string, token: string, close: () => Promise<void>, server: http.Server}}
 */
export function createDesktopServer(ctx, options) {
	const token = options.token;
	const bind = options.bind ?? '127.0.0.1';

	/** @type {Map<string, boolean>} 当前被客户端关注的会话，决定长轮询要不要唤醒。 */
	const watched = new Map();

	/** @type {Set<() => void>} 正在挂起的轮询，事件到达时立刻唤醒它们。 */
	const waiters = new Set();

	/** 唤醒所有挂起的轮询。 */
	function wakeAll() {
		for (const wake of [...waiters]) wake();
	}

	/**
	 * 等手机回答的提问。
	 *
	 * 键盘上的人只在一台设备前，所以这里的关键不是"怎么问"，而是**问不到时怎么办**：
	 * `pushAsk()` 超时返回 `undefined`，调用方据此 `next()` 交回本机前端，
	 * 绝不把电脑端也锁死。
	 *
	 * @type {Map<string, { payload: any, settle: (answer: any) => void }>}
	 */
	const pendingAsks = new Map();

	/** 最近一次收到手机轮询的时刻，用来判断"手机是不是真的在用"。 */
	let lastPollAt = 0;

	/** 手机在读的长轮询间隔远小于这个值；超过说明它已经走了。 */
	const PHONE_ONLINE_MS = 60_000;

	/**
	 * 手机现在是否在线。
	 * @returns {boolean} 最近一分钟内有没有轮询过。
	 */
	/**
	 * 撤掉一条还没被回答的待决项。
	 *
	 * 用在"本机先答了"的情形：既然结果已经定了，手机那张卡就该消失，
	 * 否则用户点下去没有任何反应，还会以为插件坏了。
	 *
	 * @param {string} id 待决项 id。
	 * @returns {boolean} 是否真的撤掉了。
	 */
	function cancelAsk(id) {
		const item = pendingAsks.get(id);
		if (item === undefined) return false;
		item.settle(undefined);
		return true;
	}

	function isPhoneOnline() {
		return lastPollAt !== 0 && Date.now() - lastPollAt < PHONE_ONLINE_MS;
	}

	/**
	 * 把一个提问推给手机，等它回答。
	 *
	 * @param {any} payload 要展示的内容（questions 等）。
	 * @param {{ timeoutMs?: number, signal?: AbortSignal }} [options] 超时与取消。
	 * @returns {Promise<any | undefined>} 答案；超时或取消返回 undefined。
	 */
	function pushAsk(payload, options = {}) {
		const id = `ask-${randomBytes(8).toString('hex')}`;
		const timeoutMs = options.timeoutMs ?? ASK_TIMEOUT_MS;
		return new Promise((resolve) => {
			let done = false;
			const finish = (answer) => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				pendingAsks.delete(id);
				options.signal?.removeEventListener?.('abort', onAbort);
				wakeAll();
				resolve(answer);
			};
			const onAbort = () => finish(undefined);
			const timer = setTimeout(() => finish(undefined), timeoutMs);
			options.signal?.addEventListener?.('abort', onAbort, { once: true });
			pendingAsks.set(id, { payload, settle: finish });
			options.onPending?.(id);
			wireLog(`[desktop] 提问待手机回答: ${id}`);
			// 立刻唤醒挂起的长轮询，别等下一个 tick。
			wakeAll();
		});
	}

	/**
	 * 授权检查。没有令牌一律 401——隧道地址暴露在公网，这是唯一一道门。
	 * @param {import('node:http').IncomingMessage} req 请求。
	 * @returns {boolean} 是否放行。
	 */
	function authorized(req) {
		const header = req.headers.authorization ?? '';
		if (!header.startsWith('Bearer ')) return false;
		const given = Buffer.from(header.slice(7));
		const want = Buffer.from(token);
		return given.length === want.length && given.equals(want);
	}

	/**
	 * 工作区诊断：磁盘上真实持久化的那份工作区表 + 每个会话实际的 cwd。
	 *
	 * 为什么直接读 `storages/workspace.json` 而不是问引擎：远端要做的是"分组显示哪个路径"
	 * 这种静态判断，必须看到**落盘的那一份**；引擎内存里的列表可能带着本次运行新建、
	 * 还没落盘的工作区，拿它做判断会在重启后对不上。
	 *
	 * 只读：不写任何文件，也不触发引擎的任何变更。
	 *
	 * @param {any} ctx 插件上下文。
	 * @returns {Promise<{ok: boolean, workspaces: any[], sessionCwd: Record<string, string>}>} 诊断结果。
	 */
	async function readWorkspacesDiag(ctx) {
		// STATE_DIR 是 `~/.dsh/dsh-tether-relay`，工作区表在它旁边的 `storages/` 下。
		const workspaceFile = join(STATE_DIR, '..', 'storages', 'workspace.json');
		let workspaces = [];
		let archivedSessionIds = [];
		try {
			const raw = await readFile(workspaceFile, 'utf8');
			const parsed = JSON.parse(raw);
			const table = parsed?.tables?.workspaces;
			if (table !== null && typeof table === 'object') {
				workspaces = Object.entries(table).map(([workspaceId, item]) => ({
					workspaceId,
					title: typeof item?.title === 'string' ? item.title : '',
					path: typeof item?.path === 'string' ? item.path : '',
					sessionIds: Array.isArray(item?.sessionIds) ? item.sessionIds : []
				}));
			}
			// 归档集合和 workspaces 在同一个文件里，一次解析就都拿到，不必再读一遍。
			const archived = parsed?.global?.archivedSessionIds;
			if (Array.isArray(archived)) archivedSessionIds = archived.map(String);
		} catch (error) {
			// 文件不存在或不是合法 JSON 时返回空表，而不是 500：
			// 远端据此就能判断"一个都没登记"，报错反而让它分不清是坏了还是没登记。
			wireLog(`[desktop] 读工作区表失败: ${error instanceof Error ? error.message : String(error)}`);
		}

		/** @type {Record<string, string>} */
		const sessionCwd = {};
		try {
			const listed = await ctx.sessionController.list(undefined);
			// 引擎可能直接给数组，也可能给 `{items: [...]}`；两种都吃，不靠调用点猜。
			const sessions = Array.isArray(listed) ? listed : (listed?.items ?? []);
			for (const session of sessions) {
				const id = session?.sessionId;
				if (typeof id !== 'string' || id === '') continue;
				const cwd = session?.cwd ?? session?.projections?.values?.workingDirectory;
				if (typeof cwd === 'string' && cwd !== '') sessionCwd[id] = cwd;
			}
		} catch (error) {
			wireLog(`[desktop] 读会话 cwd 失败: ${error instanceof Error ? error.message : String(error)}`);
		}

		return { ok: true, workspaces, sessionCwd, archivedSessionIds };
	}

	/**
	 * 只取归档集合，供 `list` 用。
	 *
	 * 为什么不走 `ctx.workspaceController`：它只有 `archiveSession` / `unarchiveSession`，
	 * 调用它们会**改状态**，只读接口不能这么干；`follow` 是流式订阅，塞进一次性请求会漏订阅。
	 * 磁盘上那份 `global.archivedSessionIds` 才是权威且可安全读取的来源。
	 *
	 * 读失败一律返回空数组：远端据此表现为"没有归档"，而不是整条 list 挂掉。
	 *
	 * @returns {string[]} 归档会话 id。
	 */
	function readArchivedIds() {
		try {
			const workspaceFile = join(STATE_DIR, '..', 'storages', 'workspace.json');
			const parsed = JSON.parse(readFileSync(workspaceFile, 'utf8'));
			const archived = parsed?.global?.archivedSessionIds;
			return Array.isArray(archived) ? archived.map(String) : [];
		} catch (error) {
			wireLog(`[desktop] 读归档集合失败: ${error instanceof Error ? error.message : String(error)}`);
			return [];
		}
	}

	/**
	 * 就地裁掉列表里的 `projections`，只把标题提成顶层 `title`。
	 *
	 * 线上瓶颈就在这一块：40 条会话的 `projections` 合计 1.03 MB，占整个响应
	 * 99%（实测 1,042,067 B 里 1,031,866 B 是它）。远端的侧边栏只用得到
	 * sessionId / cwd / 更新时间，这份投影它一个字段都不读。
	 *
	 * 可以就地改：`sessionController.list()` 返回的是引擎每轮新拼的数组，
	 * 不是共享状态。
	 *
	 * @param {any} sessions `list()` 的返回值，可能带 `items`，也可能是裸数组。
	 * @returns {boolean} 真裁到了东西才返回 true。
	 */
	function shaveProjections(sessions) {
		const items = Array.isArray(sessions)
			? sessions
			: (Array.isArray(sessions?.items) ? sessions.items : null);
		if (items === null) return false;
		let touched = 0;
		for (const item of items) {
			if (item === null || typeof item !== 'object') continue;
			const projections = item.projections;
			if (projections === undefined) continue;
			// 侧边栏要靠标题区分会话，而整份 projections 占了响应 99%，只把 title 提出来。
			const title = projections?.values?.title;
			if (typeof title === 'string' && title !== '') item.title = title;
			delete item.projections;
			touched += 1;
		}
		return touched > 0;
	}

	/**
	 * 处理一个 API 请求。
	 * @param {import('node:http').IncomingMessage} req 请求。
	 * @param {import('node:http').ServerResponse} res 响应。
	 */
	async function handle(req, res) {
		const url = new URL(req.url ?? '/', 'http://localhost');
		const path = url.pathname;

		if (path === `${ROUTE_PREFIX}${ENDPOINTS.health}`) {
			writeJson(res, 200, { ok: true, version: PROTO_VERSION });
			return;
		}
		if (!path.startsWith(ROUTE_PREFIX)) {
			writeJson(res, 404, { ok: false, code: 'not-found', message: '未知路径' });
			return;
		}
		if (!authorized(req)) {
			writeJson(res, 401, { ok: false, code: 'unauthorized', message: '令牌无效' });
			return;
		}

		const action = path.slice(ROUTE_PREFIX.length);
		try {
			switch (action) {
				case ENDPOINTS.hello:
					writeJson(res, 200, { ok: true, version: PROTO_VERSION, role: 'desktop' });
					return;
				case ENDPOINTS.list: {
					const signal = abortSignalFrom(res);
					// 线上瓶颈就在这一块：40 条会话的 `projections` 合计 1.03 MB，
					// 占整个响应 99%（实测 1,042,067 B 里 1,031,866 B 是它）。
					// 远端的侧边栏只用得到 sessionId / cwd / 更新时间，这份投影
					// 它一个字段都不读——传过去纯粹是在隧道上磨时间。
					//
					// GET 读不了请求体，所以 GET 只认 `?lean=1`；POST 两种都认。
					// 不给 lean 就维持原样，老客户端行为完全不变。
					const listQuery = url.searchParams.get('lean');
					const wantsLean = listQuery === '1' || listQuery === 'true' || listQuery === 'yes';
					// 请求体可能为空（GET 或裸 POST），readJsonBody 对空体返回 {}。
					let listBody = {};
					try {
						listBody = await readJsonBody(req);
					} catch {
						// 体不合法也照样给列表，lean 判定退回 query 参数。
					}
					const lean = wantsLean || listBody?.lean === true;
					const sessions = await ctx.sessionController.list(signal);
					// 引擎的 list 不过滤归档会话（实测：9 条归档里 8 条仍在列表中），
					// 所以把归档集合一并捎给远端，让它自己决定怎么显示。
					// 两处都放：顶层给新客户端，sessions 内给只读 `sessions` 字段的老客户端。
					const archivedSessionIds = readArchivedIds();
					if (lean && shaveProjections(sessions) === true) {
						wireLog('[list] lean 模式：已裁掉 projections');
					}
					writeJson(res, 200, {
						ok: true,
						archivedSessionIds,
						sessions: sessions !== null && typeof sessions === 'object'
							? { ...sessions, archivedSessionIds }
							: sessions
					});
					return;
				}
				case ENDPOINTS.read: {
					const body = await readJsonBody(req);
					if (!isId(body.sessionId)) throw new WireError('bad-request', '缺少 sessionId');
					const loaded = await ctx.sessionQuery.readSession(body.sessionId);
					const events = Array.isArray(loaded?.events) ? loaded.events : [];
					// readSession 走 corpus.load()，根本不计算投影；前端要的那一块得单独取。
					const readExtras = await readProjectionExtras(ctx, body.sessionId);
					writeJson(res, 200, {
						ok: true,
						...serializeObservation({
							header: loaded?.session,
							events,
							cursor: events.length === 0 ? -1 : (events[events.length - 1].seq ?? -1),
							inheritedEventCount: loaded?.inheritedEventCount ?? 0
						}),
						...readExtras
					});
					return;
				}
				case ENDPOINTS.page: {
					// 分页读历史——大会话唯一打得开的读法。
					//
					// 复用核心自己的 sessionController.page，它内部是 paginate()：
					// 从尾部往前按消息边界切、可停在某一轮开头，边界语义与电脑端 Web 一致。
					// 不要在这里自己写切分逻辑，否则翻页边界会和 Web 端不一致。
					const body = await readJsonBody(req);
					if (!isId(body.sessionId)) throw new WireError('bad-request', '缺少 sessionId');
					const request = { address: { kind: 'session', sessionId: body.sessionId } };
					if (body.beforeSeq !== undefined) {
						if (!Number.isSafeInteger(body.beforeSeq) || body.beforeSeq < 0) {
							throw new WireError('bad-request', 'beforeSeq 必须是非负整数');
						}
						request.beforeSeq = body.beforeSeq;
					}
					if (body.maxMessages !== undefined) {
						if (!Number.isSafeInteger(body.maxMessages) || body.maxMessages <= 0) {
							throw new WireError('bad-request', 'maxMessages 必须是正整数');
						}
						request.maxMessages = body.maxMessages;
					}
					if (body.turnWindow !== null && typeof body.turnWindow === 'object') {
						const { minMessages, minTurns } = body.turnWindow;
						if (Number.isSafeInteger(minMessages) && minMessages > 0
							&& Number.isSafeInteger(minTurns) && minTurns > 0) {
							request.turnWindow = { minMessages, minTurns };
						}
					}
					if (typeof ctx.sessionController?.page !== 'function') {
						throw new WireError('unsupported', '电脑端核心没有 sessionController.page');
					}
					const result = await ctx.sessionController.page(request, new AbortController().signal);
					// 顺手带 header：分页结果本身不含 header，而前端打开会话需要它
					// （cwd、标题等）。**绝对不能用 readSession 取 header**——那是全量读，
					// 大会话立刻又变回 12 秒。listSessions() 只列 header、不碰事件本体。
					let header;
					try {
						const listed = await ctx.sessionQuery?.listSessions?.();
						const found = Array.isArray(listed)
							? listed.find((item) => (item?.header?.id ?? item?.id) === body.sessionId)
							: undefined;
						header = found?.header ?? found;
					} catch {
						// 拿不到 header 不算致命，前端会退回用列表摘要里的信息。
					}
					// 分页结果本身不带投影（核心只在 subagent 地址下才算），
					// 而前端没有投影就直接判「历史加载失败」。单独取一份补上。
					//
					// 但投影是**从日志头一直折到当前 cut** 才算得出来的，翻一页算一遍
					// 在大会话上是纯浪费。所以默认只在"最新那一页"（没带 beforeSeq）
					// 算一次；往更早翻的页不带 projections，前端沿用上一页已知的那份。
					// 需要强制时用 body.projection 覆盖：true 强制算、false 强制不算。
					const wantProjections = body.projection === true
						|| (body.projection !== false && body.beforeSeq == null);
					const extras = wantProjections ? await readProjectionExtras(ctx, body.sessionId) : {};
					writeJson(res, 200, { ok: true, result, header, ...extras });
					return;
				}
				case ENDPOINTS.poll: {
					const body = await readJsonBody(req);
					lastPollAt = Date.now();
					const resume = await pollOnce(body, res);
					if (!res.writableEnded) writeJson(res, 200, { ok: true, ...resume });
					return;
				}
				case ENDPOINTS.prompt: {
					const body = await readJsonBody(req);
					if (!isId(body.sessionId)) throw new WireError('bad-request', '缺少 sessionId');
					const text = typeof body.text === 'string' ? body.text : '';
					if (text === '' && !Array.isArray(body.content)) {
						throw new WireError('bad-request', 'prompt 内容为空');
					}
					const content = Array.isArray(body.content)
						? body.content
						: [{ type: 'text', text }];
					// 手机端建的会话电脑这边可能还没有（老客户端只走 prompt、
					// 不发 create）。不带目录的话会用电脑默认工作区建会话——
					// 消息到了电脑却不在用户选的文件夹里。`workspaceId` 与
					// `cwd` 互斥，手机端只会给 `cwd`。
					//
					// 已在电脑上的会话也会走一遍：顺手补分组归属，存量孤儿
					// 因此能自己长回来，不用手动改存储文件。
					const promptCwd = typeof body.cwd === 'string' && body.cwd !== '' ? body.cwd : undefined;
					await ensureSessionOnDesktop(ctx, body.sessionId, promptCwd, 'prompt');
					// 第二个参数是 AbortSignal，不是来源标记。DSH 内部第一行就是
					// signal.throwIfAborted()，给个字符串会直接抛
					// "signal.throwIfAborted is not a function"——消息根本发不出去。
					const result = await ctx.sessionController.prompt(
						{
							sessionId: body.sessionId,
							content,
							mode: body.mode === 'steer' ? 'steer' : 'followup',
							requestId: isId(body.requestId) ? body.requestId : `wire-${randomBytes(8).toString('hex')}`
						},
						// 给一个永不触发的 signal。别在半路 abort：prompt 返回后
						// agent 还会跑很久，abort 掉可能把正在跑的那一轮掐了。
						new AbortController().signal
					);
					writeJson(res, 200, { ok: true, result });
					return;
				}
				case ENDPOINTS.create: {
					/**
					 * 只建会话，不要求先有消息。
					 *
					 * 用户报的「平板在电脑文件夹里新建会话，电脑端没有出现」：
					 * 以前建会话是平板本地的事，电脑端只会在**第一条消息**到达时
					 * 才通过 `/prompt` 的懒建认识这个 id，而且懒建出来的是孤儿
					 * （只给 cwd 时核心不 attach 工作区）。电脑端侧边栏按工作区
					 * 分组渲染，孤儿不属于任何组，于是"看不见"。
					 *
					 * 这里让创建本身就同步：平板建完立刻带着同一个 sessionId 和
					 * 文件夹目录来登记，电脑端随即存在这条会话且已在对应分组里。
					 */
					const body = await readJsonBody(req);
					if (!isId(body.sessionId)) throw new WireError('bad-request', '缺少 sessionId');
					const cwd = typeof body.cwd === 'string' && body.cwd !== '' ? body.cwd : undefined;
					const { created } = await ensureSessionOnDesktop(ctx, body.sessionId, cwd, 'create');
					writeJson(res, 200, { ok: true, created });
					return;
				}
				case ENDPOINTS.answer: {
					const body = await readJsonBody(req);
					if (typeof body.askId !== 'string' || body.askId === '') {
						throw new WireError('bad-request', '缺少 askId');
					}
					const pending = pendingAsks.get(body.askId);
					if (pending === undefined) {
						// 超时或已经答过了。手机晚到的回答不该报错——它只是在跟时间赛跑。
						writeJson(res, 200, { ok: true, expired: true });
						return;
					}
					// 手机接了却答不了（本机弹不出卡片）时明确声明，让电脑端立刻交回本机前端，
					// 不必干等到超时。
					if (body.decline === true) {
						pending.settle(undefined);
					} else {
						// 提问和审批共用这条回传通道：提问带 answers，审批带 outcome。
						// 没有的字段不要塞进去，否则调用方分不清"没有"和"空"。
						const settled = { answers: Array.isArray(body.answers) ? body.answers : [] };
						if (typeof body.outcome === 'string') settled.outcome = body.outcome;
						pending.settle(settled);
					}
					writeJson(res, 200, { ok: true });
					return;
				}
				case '/diag/workspaces': {
					writeJson(res, 200, await readWorkspacesDiag(ctx));
					return;
				}
				case ENDPOINTS.file: {
					const body = await readJsonBody(req);
					if (!isId(body.sessionId)) throw new WireError('bad-request', '缺少 sessionId');
					if (typeof body.path !== 'string' || body.path === '') {
						throw new WireError('bad-request', '缺少 path');
					}
					const files = ctx.workspaceFiles;
					if (files === undefined) {
						throw new WireError('unsupported', '本机没有 workspaceFiles 服务');
					}
					// 会话 header 里的 cwd 才是这个会话真正的工作区根。
					const loaded = await ctx.sessionQuery?.readSession(body.sessionId);
					const root = loaded?.session?.cwd ?? ctx.sandboxPolicy?.workspaceRoot;
					if (typeof root !== 'string' || root === '') {
						throw new WireError('not-found', '查不到这个会话的工作目录');
					}
					const scope = { sessionId: body.sessionId, workspaceRoot: root };
					const range = {};
					if (typeof body.offset === 'number') range.offset = body.offset;
					if (typeof body.limit === 'number') range.limit = body.limit;
					const page = await files.read(scope, body.path, range, undefined);
					writeJson(res, 200, { ok: true, ...page, workspaceRoot: root });
					return;
				}
				case ENDPOINTS.bytes: {
					const body = await readJsonBody(req);
					if (!isId(body.sessionId)) throw new WireError('bad-request', '缺少 sessionId');
					if (typeof body.path !== 'string' || body.path === '') {
						throw new WireError('bad-request', '缺少 path');
					}
					const files = ctx.workspaceFiles;
					if (files === undefined) {
						throw new WireError('unsupported', '本机没有 workspaceFiles 服务');
					}
					if (typeof files.readBytes !== 'function') {
						throw new WireError('unsupported', '这个版本的 workspaceFiles 没有 readBytes');
					}
					const loaded = await ctx.sessionQuery?.readSession(body.sessionId);
					const root = loaded?.session?.cwd ?? ctx.sandboxPolicy?.workspaceRoot;
					if (typeof root !== 'string' || root === '') {
						throw new WireError('not-found', '查不到这个会话的工作目录');
					}
					const scope = { sessionId: body.sessionId, workspaceRoot: root };
					const options = {};
					if (typeof body.baseFile === 'string' && body.baseFile !== '') options.baseFile = body.baseFile;
					if (typeof body.offset === 'number' || typeof body.length === 'number') {
						options.range = {};
						if (typeof body.offset === 'number') options.range.offset = body.offset;
						if (typeof body.length === 'number') options.range.length = body.length;
					}
					// 字节必须 base64：data 是 Uint8Array，JSON 直接塞会变成 {"0":137,"1":80,...}。
					const page = await files.readBytes(scope, body.path, options, undefined);
					writeJson(res, 200, {
						ok: true,
						...page,
						data: Buffer.from(page.data).toString('base64'),
						encoding: 'base64',
						workspaceRoot: root
					});
					return;
				}
				case ENDPOINTS.dir: {
					const body = await readJsonBody(req);
					if (!isId(body.sessionId)) throw new WireError('bad-request', '缺少 sessionId');
					// path 允许空串：空串就是工作区根，侧边栏第一次展开传的正是空串。
					if (typeof body.path !== 'string') throw new WireError('bad-request', '缺少 path');
					const files = ctx.workspaceFiles;
					if (files === undefined) throw new WireError('unsupported', '本机没有 workspaceFiles 服务');
					if (typeof files.list !== 'function') {
						throw new WireError('unsupported', '这个版本的 workspaceFiles 没有 list');
					}
					const loaded = await ctx.sessionQuery?.readSession(body.sessionId);
					const root = loaded?.session?.cwd ?? ctx.sandboxPolicy?.workspaceRoot;
					if (typeof root !== 'string' || root === '') {
						throw new WireError('not-found', '查不到这个会话的工作目录');
					}
					const scope = { sessionId: body.sessionId, workspaceRoot: root };
					// 核心的 `inspect()` 见到空路径直接抛 `gateway/bad-request: path is required`
					// （`dsh-api-workspace-files/src/index.ts:450`），所以"允许空串"必须由这里
					// 自己翻译成 `.`——否则侧边栏第一次展开就吃一个英文 400。
					const target = body.path === '' ? '.' : body.path;
					// 目录清单本来就是纯 JSON（path/entries/truncated），不要再编码。
					const listing = await files.list(scope, target, undefined);
					writeJson(res, 200, { ok: true, ...listing, workspaceRoot: root });
					return;
				}
				default:
					writeJson(res, 404, { ok: false, code: 'not-found', message: `未知端点 ${action}` });
					return;
			}
		} catch (error) {
			const body = toErrorBody(error);
			wireLog(`[desktop] ${action} 失败: ${body.code} ${body.message}`);
			// 状态码跟着 code 走：404 才能让平板把「文件不在」和「服务炸了」分开。
			if (!res.writableEnded) writeJson(res, statusOfCode(body.code), body);
		}
	}

	/**
	 * 单次长轮询：等到有新事件、或等到超时、或客户端断开。
	 *
	 * @param {any} body 客户端上报的会话游标列表。
	 * @param {import('node:http').ServerResponse} res 响应。
	 * @returns {Promise<{updates: any[], cursor: Record<string, number>}>} 本批增量。
	 */
	async function pollOnce(body, res) {
		const wanted = Array.isArray(body.watch) ? body.watch : [];
		/** @type {Record<string, number>} 客户端声明的游标 */
		const cursors = {};
		for (const item of wanted) {
			if (!isId(item?.sessionId)) continue;
			cursors[item.sessionId] = typeof item.cursor === 'number' ? item.cursor : -1;
			watched.set(item.sessionId, true);
		}

		const deadline = Date.now() + POLL_HOLD_MS;
		let lastAlive = [...pendingAsks.keys()].join(',');
		// 转圈状态也要按"变了才回话"处理，所以循环外记一份基线。
		let lastRunning = readRunningKey(ctx);
		const aborted = new AbortController();
		res.on('close', () => aborted.abort());

		while (Date.now() < deadline && !aborted.signal.aborted) {
			const updates = [];
			for (const [sessionId, since] of Object.entries(cursors)) {
				if (aborted.signal.aborted) break;
				// 先看引擎自己的 seq：没变就立刻跳过，避免每 120ms 全量重读一遍事件。
				// 冷会话不在内存里，`get()` 为 undefined，此时不可能有新事件，同样跳过。
				const liveSeq = ctx.sessions.get(sessionId)?.seq ?? -1;
				if (liveSeq <= since) continue;
				let fresh;
				try {
					fresh = await readEventsSince(ctx, sessionId, since);
				} catch (error) {
					// 会话被删/被换走不是致命错误，跳过它，别让整条长轮询炸掉。
					wireLog(`[desktop] poll 读 ${sessionId} 失败: ${error.message}`);
					continue;
				}
				if (fresh.events.length > 0) {
					cursors[sessionId] = fresh.cursor;
					updates.push({ sessionId, events: fresh.events, cursor: fresh.cursor });
				}
			}
			const asks = takeUndeliveredAsks();
			// alive：此刻还挂着的待决项。手机端据此清掉已被本机抢先处理掉的卡片，
			// 否则撤销只发生在电脑端，手机上那张卡会一直赖着不动。
			const alive = [...pendingAsks.keys()];
			const aliveKey = alive.join(',');
			// running：电脑上谁在跑。侧边栏据此转圈；跑完时通常没有新事件，
			// 所以必须单独比较，不然圈会一直转下去。
			const running = readRunning(ctx);
			const runningKey = readRunningKey(ctx, running);
			// 待决项被撤掉、转圈状态变了，都算一次变化，得立刻告诉手机端，不然卡片会赖着。
			if (updates.length > 0 || asks.length > 0 || aliveKey !== lastAlive || runningKey !== lastRunning) {
				lastAlive = aliveKey;
				lastRunning = runningKey;
				return { updates, cursor: cursors, asks, alive, running };
			}
			await waitForTick(aborted.signal);
		}
		return {
			updates: [],
			cursor: cursors,
			asks: [],
			alive: [...pendingAsks.keys()],
			running: readRunning(ctx)
		};
	}

	/**
	 * 取出还没投递过的提问。
	 *
	 * 投递过一段时间还没被回答的会**重投**：手机的这次轮询可能半路断掉，
	 * 一次丢了就再也没人问，所以宁可让手机端按 id 去重。
	 *
	 * @returns {any[]} 待投递的提问。
	 */
	function takeUndeliveredAsks() {
		const now = Date.now();
		const out = [];
		for (const [id, entry] of pendingAsks) {
			if (entry.sentAt !== undefined && now - entry.sentAt < ASK_REDELIVER_MS) continue;
			entry.sentAt = now;
			out.push({ id, ...entry.payload });
		}
		return out;
	}

	/**
	 * 等到下一次检查、或被唤醒、或被中止。
	 * @param {AbortSignal} signal 中止信号。
	 * @returns {Promise<void>} 到时/唤醒/中止时完成。
	 */
	function waitForTick(signal) {
		return new Promise((resolve) => {
			let done = false;
			const finish = () => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				waiters.delete(finish);
				signal.removeEventListener('abort', finish);
				resolve();
			};
			const timer = setTimeout(finish, POLL_TICK_MS);
			waiters.add(finish);
			signal.addEventListener('abort', finish, { once: true });
		});
	}

	const server = http.createServer((req, res) => {
		handle(req, res).catch((error) => {
			wireLog(`[desktop] 未捕获: ${error?.message ?? error}`);
			if (!res.writableEnded) writeJson(res, 500, toErrorBody(error));
		});
	});

	return {
		server,
		token,
		/**
		 * 开始监听。
		 * @returns {Promise<string>} 监听到的 origin。
		 */
		listen() {
			return new Promise((resolve, reject) => {
				server.once('error', reject);
				server.listen(options.port ?? 0, bind, () => {
					const address = server.address();
					// 监听地址和「本机怎么访问自己」是两回事：绑 0.0.0.0 是为了让
					// 局域网里的手机能连进来，但隧道、本机回连都得走 127.0.0.1——
					// 拿 0.0.0.0 当目标地址连不通。
					const host = bind === '0.0.0.0' || bind === '::' ? '127.0.0.1' : bind;
					const origin = `http://${host}:${address.port}`;
					wireLog(`[desktop] 监听 ${origin}`);
					resolve(origin);
				});
			});
		},
		/**
		 * 事件到达时主动唤醒挂起的轮询，让推送看起来是即时的。
		 */
		notify() {
			wakeAll();
		},
		/**
		 * 把提问推给手机并等它回答；超时返回 `undefined`，调用方据此交回本机前端。
		 *
		 * @param {any} payload 展示内容。
		 * @param {{ timeoutMs?: number, signal?: AbortSignal }} [askOptions] 超时与取消。
		 * @returns {Promise<any | undefined>} 答案或 undefined。
		 */
		pushAsk,
		/**
		 * 手机是否在线（最近一分钟内有轮询）。
		 * @returns {boolean} 在线为 true。
		 */
		cancelAsk,
		isPhoneOnline,
		/**
		 * 关闭服务。
		 * @returns {Promise<void>} 关闭完成。
		 */
		close() {
			wakeAll();
			return new Promise((resolve) => server.close(() => resolve()));
		}
	};
}

/**
 * 从响应对象派生一个中止信号，客户端断开时通知下游取消。
 * @param {import('node:http').ServerResponse} res 响应。
 * @returns {AbortSignal} 中止信号。
 */
function abortSignalFrom(res) {
	const controller = new AbortController();
	res.on('close', () => controller.abort());
	return controller.signal;
}

/**
 * 生成一个 32 字节的随机令牌（hex）。
 * @returns {string} 令牌。
 */
export function generateToken() {
	return randomBytes(32).toString('hex');
}
