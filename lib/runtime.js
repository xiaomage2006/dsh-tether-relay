/**
 * 按角色装配插件。
 *
 * 这里只做接线，业务逻辑在各自模块里：
 * - 桌面端：`server.js`（对外提供数据）+ `tunnel.js`（可公网访问）+ `rendezvous.js`（让手机找到我）
 * - 手机端：`mobile.js`（把远程会话接到本机服务上）
 *
 * 一条原则贯穿始终：**两端都不复制会话数据**，桌面端现取现发，手机端现取现用。
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';

import { WireClient } from './client.js';
import { loadConfig, saveConfig, writePairing } from './config.js';
import { STATE_DIR, wireLog } from './log.js';
import { diagnose } from './diagnose.js';
import { explain } from './explain.js';
import { installMobileProxy } from './mobile.js';
import { ENDPOINTS, ROUTE_PREFIX } from './proto.js';
import {
	DEFAULT_DISCOVERY_BOARD,
	DEFAULT_DISCOVERY_TOPIC,
	discoverOrigins,
	loadIdentity,
	publish,
	resolve,
	saveIdentity
} from './rendezvous.js';
import { createDesktopServer, generateToken } from './server.js';
import { setError, setPhoneOnlineProvider, setStatus, snapshot } from './status.js';
import { findCloudflared, installCloudflared } from './cloudflared.js';
import { QuickTunnel } from './tunnel.js';

/** 由电脑端运行时注册的 cloudflared 安装入口；手机端调用应当明确报错。 */
let cloudflaredInstaller = null;
/** @type {null | (() => Promise<void>)} 自诊断运行器（设置页「重新检查」调用）。 */
let diagnoseRunner = null;

/**
 * 找出本机在局域网里的地址。
 *
 * 手机和电脑连同一个 WiFi 时，用这个地址可以**完全绕开隧道**——不需要
 * cloudflared、不需要公网、不需要中转。这是"无论如何都能用上"的最后一条路，
 * 所以它必须一直可用。
 *
 * @returns {{name: string, address: string}|null} 首选网卡与它的 IPv4；找不到时 null。
 */
function lanAddress() {
	const table = networkInterfaces();
	const candidates = [];
	for (const [name, addresses] of Object.entries(table)) {
		for (const address of addresses ?? []) {
			if (address.family !== 'IPv4' || address.internal) continue;
			// 虚拟网卡手机连不上，排除掉，免得给出一个看起来能用其实不通的地址。
			if (/^(docker|vmnet|vboxnet|br-|virbr|veth|utun|lo)/i.test(name)) continue;
			candidates.push({ name, address: address.address });
		}
	}
	if (candidates.length === 0) return null;
	// 家用/公司网络最常见的就是这两段，优先给它们。
	const preferred = candidates.find(
		(item) => item.address.startsWith('192.168.') || item.address.startsWith('10.')
	);
	return preferred ?? candidates[0];
}

/**
 * 设置页"重新生成配对码"的实现，由电脑端运行时注册。
 *
 * 用回调而不是直接 import：只有电脑端才有隧道和身份，手机端调用应当明确报错，
 * 而不是悄悄什么都不做。
 *
 * @type {null | (() => Promise<string>)}
 */
let pairRefresher = null;

/**
 * 手机端"保存配对码后立刻重连"的实现，由手机端运行时注册。
 *
 * @type {null | ((patch?: any) => Promise<{ok: boolean, message?: string}>)}
 */
let mobileReconnect = null;

/**
 * 立刻重连（供设置页的接口调用）。
 *
 * @param {any} [patch] 要并进内存配置的字段。
 * @returns {Promise<{ok: boolean, message?: string}>} 结果。
 */
export async function reconnectMobile(patch) {
	if (mobileReconnect === null) throw new Error('当前未在手机端运行，或手机端还没就绪');
	return mobileReconnect(patch);
}

/**
 * 重新生成配对码（供设置页的接口调用）。
 *
 * @returns {Promise<string>} 新的 6 位配对码。
 */
/**
 * 判断一个地址是不是局域网内网地址。
 *
 * 用来区分"走隧道"和"走同一个 WiFi 直连"——后者在手机切网时必然失效，
 * 而错误信息必须说清这一点。
 * @param {string | undefined} origin 电脑端地址。
 * @returns {boolean} 是否内网。
 */
function isLanOrigin(origin) {
	if (typeof origin !== 'string') return false;
	try {
		const host = new URL(origin).hostname;
		return (
			host.startsWith('192.168.') ||
			host.startsWith('10.') ||
			/^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
			host === 'localhost' ||
			host === '127.0.0.1'
		);
	} catch {
		return false;
	}
}

/**
 * 下载并安装 cloudflared（设置页按钮调用）。
 * @returns {Promise<{ok: boolean, path?: string, version?: string, message?: string}>} 结果。
 */
export async function installCloudflaredNow() {
	if (cloudflaredInstaller === null) {
		return { ok: false, message: '当前未在电脑端运行，只有电脑端才需要 cloudflared' };
	}
	return cloudflaredInstaller();
}

/**
 * 跑一遍自诊断（设置页「重新检查」按钮调用）。
 * @returns {Promise<{ok: boolean, message?: string}>} 结果。
 */
export async function runDiagnoseNow() {
	if (diagnoseRunner === null) {
		return { ok: false, message: '当前不是电脑端，或者电脑端还没就绪' };
	}
	await diagnoseRunner();
	return { ok: true };
}

export async function refreshPairCode() {
	if (pairRefresher === null) throw new Error('当前未在电脑端运行，或电脑端还没就绪');
	return pairRefresher();
}

/** 手机不在线时，提问给它留多久的窗口。本机卡片同时在等，不会拖慢在场的人。 */
const PHONE_AWAY_WINDOW_MS = 10 * 60 * 1000;

/**
 * 把两个取消信号合成一个：任一触发即视为触发。
 *
 * 为什么不用 `AbortSignal.any()`：那是 Node 20.3 才有的 API，而
 * `package.json` 只要求 `>=20`。在 20.0～20.2 上它会 undefined，
 * 一调就把提问这条路整个炸掉——为这点小功能不值得引入这种版本悬崖。
 *
 * @param {AbortSignal} first 第一个信号。
 * @param {AbortSignal} second 第二个信号。
 * @returns {AbortSignal} 合成信号。
 */
function anySignal(first, second) {
	if (typeof AbortSignal.any === 'function') return AbortSignal.any([first, second]);
	const merged = new AbortController();
	const forward = () => merged.abort();
	if (first.aborted || second.aborted) {
		merged.abort();
		return merged.signal;
	}
	first.addEventListener('abort', forward, { once: true });
	second.addEventListener('abort', forward, { once: true });
	return merged.signal;
}

/**
 * 两端同时等同一件事，谁先回谁算，并把**输的那一路收干净**。
 *
 * 两种顺序撤销的是**不同**的对象，必须分开处理：
 *
 * - 本机先答 → 撤手机卡片：`cancelPhone()` 结算掉服务器端的 `pendingAsks`，
 *   手机下一次轮询的 `alive` 里就没有它，`askQueue.retain()` 顺带把那边的卡片收起。
 * - 手机先答 → 撤本机卡片：本机卡片只认 `request.signal` 的 `abort`，核心没有
 *   "关闭某张卡"的接口，所以这里自带一个 `AbortController` 并进本机请求，
 *   手机答完就 abort 它。
 *
 * @param {(signal: AbortSignal) => Promise<any>} askPhone 问手机，拿到它的答复。
 * @param {(signal: AbortSignal) => Promise<any>} askLocal 问本机前端，拿到它的答复。
 * @param {{ isPhoneAnswer: (value: any) => boolean, cancelPhone: () => void,
 *   onPhoneMissed?: () => void }} options 判定与撤销钩子。
 * @returns {Promise<{from: 'phone' | 'local', value: any}>} 先到的那一路及其答复。
 */
async function raceBothEnds(askPhone, askLocal, options) {
	/** 只用来撤销本机那一路；手机先答时 abort 它。 */
	const localAbort = new AbortController();
	let phoneSettled = false;
	let localSettled = false;

	const phoneReply = Promise.resolve()
		.then(() => askPhone(localAbort.signal))
		.then((value) => ({ from: 'phone', value }))
		// 手机那一路的失败不该冒到调用方：它只是"这条通道没结果"，
		// 本机还在等，交回本机就行。
		.catch(() => ({ from: 'phone', value: undefined }))
		.finally(() => {
			phoneSettled = true;
		});
	const localReply = Promise.resolve()
		.then(() => askLocal(localAbort.signal))
		.then((value) => ({ from: 'local', value }))
		// 被我们自己 abort 掉时，本机那一路会 reject `ASK_ABORTED`。这个错误
		// 是我们主动造成的、也已经不再关心它，所以吞掉——否则它会在
		// `Promise.race` 之后变成一个未处理的 rejection，把整个插件带崩。
		// 非 abort 的真实错误照旧抛给调用方。
		.catch((error) => {
			if (localAbort.signal.aborted) return { from: 'local', value: undefined, cancelled: true };
			throw error;
		})
		.finally(() => {
			localSettled = true;
		});

	const first = await Promise.race([phoneReply, localReply]);

	// 手机先答：撤掉本机那张卡。不 abort 的话它会一直挂到超时，
	// 用户看到的就是"手机上答完了，电脑上还留着可点的卡片"。
	if (first.from === 'phone' && options.isPhoneAnswer(first.value)) {
		if (!localSettled) localAbort.abort();
		return { from: 'phone', value: first.value };
	}

	// 本机先答，或手机那一路没给出答案：撤掉手机上的卡片。
	if (first.from === 'phone') {
		// 手机先回到，但没答出东西（超时、断线、人没点）：交回本机继续等。
		options.onPhoneMissed?.();
	} else if (!phoneSettled) {
		// 本机先答：撤掉手机上那张卡。
		options.cancelPhone();
	}

	// 本机先答时直接用它的结果；手机先答但没答出东西时，仍然等本机。
	const value = first.from === 'local' ? first.value : await localReply.then((r) => r.value);
	return { from: 'local', value };
}

/** 隧道自检间隔。太频繁会白烧请求，太稀疏用户要等很久才发现。 */
const TUNNEL_PROBE_MS = 30_000;

/** 心跳间隔。比中转的过期阈值小一个数量级，避免误判离线。 */const HEARTBEAT_MS = 60_000;

/**
 * 读取或创建一个稳定的访问令牌。
 *
 * 令牌要跨重启保持，否则每次重启隧道后手机都要重新配对。落盘权限 600，只有本机用户能读。
 *
 * @returns {string} 令牌。
 */
function loadOrCreateToken() {
	mkdirSync(STATE_DIR, { recursive: true });
	const path = join(STATE_DIR, 'token.txt');
	try {
		const existing = readFileSync(path, 'utf8').trim();
		if (existing.length >= 32) return existing;
	} catch {
		/* 首次运行没有文件，走生成分支 */
	}
	const token = generateToken();
	writeFileSync(path, token, { encoding: 'utf8', mode: 0o600 });
	return token;
}

/**
 * 装配桌面端。
 *
 * @param {any} ctx 插件上下文。
 * @param {any} config 合并后的配置。
 * @returns {void}
 */

/**
 * 从 agent 反查它属于哪个对话，供手机端显示来源。
 *
 * 拿不到就返回 undefined：来源只是提示，不能因为它失败就挡住提问本身。
 *
 * @param {any} agent 发起请求的 agent。
 * @returns {{sessionId?: string, title?: string} | undefined} 来源信息。
 */
function describeAgent(agent) {
	try {
		const session = agent?.session;
		if (session === undefined) return undefined;
		const sessionId = typeof session.id === 'string' ? session.id : undefined;
		let title = '';
		try {
			// 标题是会话日志里的 `session/title` 事件，取最近一条。
			const end = typeof session.seq === 'number' ? session.seq : 0;
			for (let seq = end - 1; seq >= 0 && seq > end - 500; seq -= 1) {
				const event = session.eventAt?.(seq);
				if (event?.type === 'session/title') {
					title = String(event.data?.title ?? '');
					break;
				}
			}
		} catch {
			// 读不到标题就只显示 id
		}
		if (sessionId === undefined && title === '') return undefined;
		return { sessionId, title };
	} catch {
		return undefined;
	}
}

function startDesktop(ctx, config) {
	ctx.inject(['sessionQuery', 'sessionController', 'sessions'], (scoped) => {
		const token = typeof config.token === 'string' && config.token.length >= 32
			? config.token
			: loadOrCreateToken();
		/** @type {null | (() => Promise<void>)} 设置页「重新检查」用。 */
		let diagnoseNow = null;
		const server = createDesktopServer(scoped, {
			token,
			port: typeof config.port === 'number' ? config.port : 0,
			// 监听所有网卡：手机走局域网直连时要能连进来。
			// 鉴权没放松，每个请求仍要带令牌，所以这不等于把服务暴露给任何人。
			bind: '0.0.0.0'
		});

		// 把"要人回答的问题"接到手机上。
		//
		// **不用** `user-questions/request` 事件。那个 waterfall 带 agent 作为 thisArg 派发，
		// cordis 会按 scope 逐条过滤监听器（events.js 的 dispatch），插件注册在自己的
		// scope 上会被静默滤掉——实测 handler 一次都进不去，加 global:true、换顶层 ctx、
		// 去掉 effect 包装都救不回来。
		//
		// 改为直接包装 `userQuestions.ask` 方法，和本文件包装 list/read/prompt 是同一套路子：
		// 不经过事件系统，也就没有 scope 过滤这回事。
		//
		// 三条不破坏本机体验的规矩不变：
		// 1. 手机不在线 → 原样调用，电脑上照常弹窗；
		// 2. 手机在线但没答（超时/人走开）→ 也交回原方法，绝不把电脑端锁死；
		// 3. 只有手机真的答了才采用它的答案。
		if (config.forwardAsk !== false) {
			scoped.effect(() => {
				const questions = scoped.userQuestions;
				if (questions === undefined || typeof questions.ask !== 'function') {
					wireLog('[desktop] 本机没有 userQuestions，提问不会转到手机');
					return;
				}
				const original = questions.ask.bind(questions);
				// agent 是**第二个参数**（`ask(request, agent)`），不是 request 上的字段，
				// 漏接就查不到来源，弹窗上"来自哪个对话"会是空的。
				questions.ask = async (request, agent) => {
					const owner = agent ?? request?.agent;

					// 两端同时挂着，谁先答谁算。
					//
					// 以前的分支是"手机不在线就只问本机"，结果是：用户在电脑前发起任务
					// 后离开，agent 提问，本机卡片没人点，用户掏出手机时才发现什么都看不到。
					// 现在两台设备同时等，手机上不管什么时候上线，只要本机还没人回答，
					// 都还来得及接手。
					// 手机不在线时给的等待窗口要长得多：本机卡片同时在等，
					// 用户在场就秒答，压根等不到这个窗口结束；不在场才靠它撑到
					// 用户掏出手机。原来是手机一离线就直接放行，等于把这条路堵死。
					const away = !server.isPhoneOnline();
					/** @type {string | undefined} */
					let phoneAskId;
					const first = await raceBothEnds(
						() => server.pushAsk(
							{
								kind: 'ask',
								source: describeAgent(owner),
								questions: request?.questions ?? []
							},
							{
								...(request?.signal === undefined ? {} : { signal: request.signal }),
								...(away ? { timeoutMs: PHONE_AWAY_WINDOW_MS } : {}),
								onPending: (id) => {
									phoneAskId = id;
								}
							}
						),
						// 本机这一路要能被撤销：把外面那个 AbortController 的 signal
						// 并进请求里。核心卡片只认 `request.signal` 的 abort，
						// 这是关闭它的唯一入口。
						(signal) => original(
							request?.signal === undefined
								? { ...request, signal }
								: { ...request, signal: anySignal(request.signal, signal) },
							agent
						),
						{
							// 手机真的答了：**有内容的** answers 才算。
							//
							// 必须卡"非空"，不能只判 Array.isArray。空数组是真实会出现的
							// 载荷：手机上题目没渲染出来（ask.questions 丢了）时，浮层的
							// questions.map(...) 得到 []，点提交就回 {answers: []}；
							// 电脑端 server.js 对任何不带 answers 数组的非 decline 回包，
							// 也会包装成 {answers: []}。这两种都不是回答，却被旧判定当成
							// "手机已答"，于是立刻 abort 本机那一路——症状就是提示音响了、
							// 卡片一闪就没，模型还收到一份空答案。
							//
							// 注意"跳过"按钮回的是 [{id, selected: []}]：数组非空，
							// 那是用户真实的选择，仍然算答了，不能一起否掉。
							isPhoneAnswer: (value) => value !== undefined
								&& Array.isArray(value.answers)
								&& value.answers.length > 0,
							cancelPhone: () => {
								if (phoneAskId === undefined) return;
								server.cancelAsk(phoneAskId);
								wireLog('[desktop] 本机已作答，撤销手机上的卡片');
							},
							onPhoneMissed: () => wireLog('[desktop] 手机未作答，交回本机前端')
						}
					);

					if (first.from === 'phone') {
						wireLog('[desktop] 手机已作答');
						wireLog('[desktop] 撤销本机的卡片');
						return { answers: first.value.answers };
					}
					return first.value;
				};
				wireLog('[desktop] 已接管 userQuestions.ask（手机在线时先问手机）');
				return () => {
					questions.ask = original;
				};
			});
		}

		// 权限申请走同一条通道。
		//
		// 包装的是 `decide` 而不是 `request`：`request()` 内部要先写
		// `approval/asked`、拿到结果再写 `approval/decided` 这一对审计事件，
		// 绕过它就没有审计记录了。包装 `decide` 则审计照常写，只是决策来自手机。
		//
		// 同样不能用事件监听：`decide` 里也是 `waterfall(scopeTarget(agent), …)`。
		if (config.forwardApproval !== false) {
			scoped.effect(() => {
				// 用 get 取而不是声明成依赖：服务缺席时 inject 回调会永不执行，
				// 整个插件就"装上了不干活"（这个坑刚踩过）。
				const service = scoped.get?.('approval') ?? scoped.approval;
				if (service === undefined || typeof service.decide !== 'function') {
					wireLog('[desktop] 本机没有 approval 服务，权限申请不会转到手机');
					return;
				}
				const originalDecide = service.decide.bind(service);
				service.decide = async (request, session) => {
					// 和提问一样：两端同时挂起，谁先决定谁算。
					// 权限申请原本还要等本机那张卡——现在手机上后上线也接得住。
					const away = !server.isPhoneOnline();
					/** @type {string | undefined} */
					let phoneAskId;
					const first = await raceBothEnds(
						() => server.pushAsk(
							{
								kind: 'approval',
								source: describeAgent(request?.agent),
								toolName: request?.toolName ?? '',
								reason: request?.reason ?? undefined
							},
							{
								...(request?.signal === undefined ? {} : { signal: request.signal }),
								...(away ? { timeoutMs: PHONE_AWAY_WINDOW_MS } : {}),
								onPending: (id) => {
									phoneAskId = id;
								}
							}
						),
						// 同提问那条路：带一个可撤销的 signal，手机先决定时用它
						// 撤掉电脑上这张审批卡。
						(signal) => originalDecide(
							request?.signal === undefined
								? { ...request, signal }
								: { ...request, signal: anySignal(request.signal, signal) },
							session
						),
						{
							// 审批的答复是 outcome 字符串；没有它、或是空串都不算答了。
							// 和提问同理：空载荷不能当"已决定"，否则电脑端那张卡会被误撤。
							isPhoneAnswer: (value) => value !== undefined
								&& typeof value.outcome === 'string'
								&& value.outcome !== '',
							cancelPhone: () => {
								if (phoneAskId === undefined) return;
								server.cancelAsk(phoneAskId);
								wireLog('[desktop] 本机已决定，撤销手机上的卡片');
							},
							onPhoneMissed: () => wireLog('[desktop] 手机未决定，交回本机')
						}
					);

					if (first.from === 'phone') {
						wireLog(`[desktop] 手机已决定：${first.value.outcome}`);
						wireLog('[desktop] 撤销本机的卡片');
						return first.value.outcome;
					}
					return first.value;
				};
				return () => {
					service.decide = originalDecide;
				};
			});
		}

		/**
		 * @type {QuickTunnel | null}
		 */
		let tunnel = null;
		/**
		 * @type {NodeJS.Timeout | null}
		 */
		let heartbeatTimer = null;
		let tunnelProbeTimer = null;
		/**
		 * 最后一次成功摊到消息板的地址。用来让探针补发：发布动作只挂在
		 * onUrl 上、只做一次，一旦自检在 DNS 窗口期放弃，就没有任何东西
		 * 会再试——隧道明明活着，手机却只能干等下一次重启。
		 * @type {string | null}
		 */
		let lastPublishedUrl = null;
		/**
		 * 正在跑的那次摊板动作。
		 *
		 * publishDiscovery 里要等最多 165 秒的窗口重试，这期间如果探针也
		 * 判定「地址还没摊出去」就会再起一次，两条并发各自 POST 一遍——
		 * 日志里同一个地址相隔 824 毫秒出现两次就是这么来的。这里只认一次。
		 * @type {Promise<void> | null}
		 */
		let publishing = null;
		/** publishing 对应的地址。换了地址就该发新的，不能被旧的那次挡住。 */
		let publishingUrl = null;

		scoped.effect(() => {
			let closed = false;
			/** listen() 之后才知道的端口，诊断要用。 */
			let localPort = null;
			server
				.listen()
				.then(async (origin) => {
					if (closed) return;
					wireLog(`[desktop] 本机就绪 ${origin}`);
					ctx.logger?.info?.(`dsh-tether-relay desktop 已监听 ${origin}`);
					const lan = lanAddress();
					const port = Number(new URL(origin).port);
					localPort = port;
					setStatus({
						role: 'desktop',
						localOrigin: origin,
						lanUrl: lan === null ? null : `http://${lan.address}:${port}`,
						// 一行就能复制走的直连串：手机端粘贴它即可，不用配对码、不用隧道。
						// 里面带令牌，所以只在**本机设置页**展示（页面本身要令牌才能打开）。
						lanLink: lan === null ? null : `http://${lan.address}:${port}/?t=${token}`,
						lanInterface: lan === null ? null : lan.name,
						rendezvous: typeof config.rendezvous === 'string' ? config.rendezvous : null
					});
					// 页面上的"手机在线"是现算的，不是某个时刻的快照。
					setPhoneOnlineProvider(() => server.isPhoneOnline());

					if (typeof config.rendezvous !== 'string' || config.rendezvous === '') {
						wireLog('[desktop] 未配置 rendezvous，仅本机/局域网可用');
						setStatus({ error: '未配置中转地址，手机找不到这台电脑', errorCode: 'no-rendezvous' });
						return;
					}

					/**
					 * 把当前隧道地址同步到中转。
					 *
					 * 每次调用都重新读身份：设置页的"重新生成配对码"会先抹掉
					 * `deviceToken`，再走一遍这里，从而让中转重新发一个新码。
					 *
					 * @param {string} url 公网地址。
					 * @returns {Promise<void>} 完成。
					 */
					const announce = async (url, retried = false, reset = false) => {
						const current = loadIdentity();
						try {
							const result = await publish(config.rendezvous, {
								deviceId: current.deviceId,
								deviceToken: current.deviceToken,
								reset,
								url,
								accessToken: token
							});
							if (result.pairCode !== undefined) {
								current.deviceToken = result.deviceToken;
								current.pairCode = result.pairCode;
								saveIdentity(current);
								writePairing({ pairCode: result.pairCode, url, deviceId: current.deviceId });
								wireLog(`[desktop] 配对码 ${result.pairCode}（5 分钟内有效）`);
								ctx.logger?.info?.(`dsh-tether-relay: 手机上输入配对码 ${result.pairCode}`);
								setStatus({
									tunnelUrl: url,
									pairCode: result.pairCode,
									pairCodeExpiresAt: Date.now() + 5 * 60 * 1000,
									error: null,
									errorCode: null
								});
							} else {
								wireLog(`[desktop] 地址已同步 ${url}`);
								setStatus({ tunnelUrl: url, error: null, errorCode: null });
							}
						} catch (error) {
							const message = String(error?.message ?? error);
							const code = message.split(':')[0].trim();
							// 中转不认识这台设备（换了中转地址，或中转那边数据被清空/迁移）。
							// 这种情况下干等没用——丢掉本地凭据重新登记一次，顺带拿到新配对码。
							if (!retried && (code === 'bad-token' || code === 'unknown-device' || code === 'no-device')) {
								wireLog('[desktop] 中转不认这台设备，重新登记一次');
								const fresh = loadIdentity();
								delete fresh.deviceToken;
								delete fresh.pairCode;
								saveIdentity(fresh);
								return announce(url, true);
							}
							wireLog(`[desktop] 上报中转失败: ${message}`);
							setError('rendezvous-failed', `上报中转失败：${message}`);
						}
					};

					/**
					 * 把当前隧道地址摊到消息板上，供手机端自动发现。
					 *
					 * 隧道域名每次重建都会变，手机端存的旧地址就永久 530。中转已经
					 * 下线，配对码那条路走不通，所以另开一条"只读地址"的通道：桌面端
					 * 往一个固定的 ntfy 主题里 POST 一行地址，手机端订阅同一主题即可
					 * 自己找到最新的域名，不需要人工复制。
					 *
					 * 没配 `discoveryTopic` 就整个跳过——不想公开地址的人不该被动外发。
					 *
					 * @param {string} url 公网隧道地址。
					 * @returns {Promise<void>} 完成。
					 */
					const runPublish = async (url) => {
						// 同一条地址已经摊出去了就不再重复。探针每 30 秒醒一次，
						// 不在这里挡住会一直往消息板刷同一条。
						if (url === lastPublishedUrl) return;
						const topic = typeof config.discoveryTopic === 'string' ? config.discoveryTopic : '';
						if (topic === '') return;
						const board = String(config.discoveryBoard ?? 'https://ntfy.sh').replace(/\/+$/, '');
						// 发之前先自证这条隧道真的能回源。
						//
						// 消息板上是"地址列表"而不是"最新一条配置"：手机端会从新到旧
						// 逐个探活。一条发出去但从没通过的消息（比如手工试发的
						// test-probe）会一直留在列表里，既脏又浪费对方的探测次数，
						// 还可能被当成"最新地址"先试一遍。所以先打自己的 health。
						//
						// 但不能"打一次不通就作罢"。trycloudflare 的域名是**刚生成**的，
						// 本机 DNS 往往要过几十秒才解析得到（校园网/运营商 DNS 对新建
						// 子域的同步尤其慢），这段时间 fetch 必然抛 ENOTFOUND，可隧道
						// 其实已经活了。一次定生死会把一条好隧道判死、消息板停在旧
						// 地址上，手机端那边只能看到"候选全部探活失败"——上一版就是
						// 这么翻车的（05:46:57 一次 ENOTFOUND 就直接 return）。
						//
						// 所以改成窗口重试：整段最多等约 3 分钟，等到就发。
						const probeHealth = async () => {
							try {
								const probe = await fetch(`${url}${ROUTE_PREFIX}${ENDPOINTS.health}`, {
									signal: AbortSignal.timeout(8000)
								});
								await probe.body?.cancel?.();
								return probe.ok ? null : `HTTP ${probe.status}`;
							} catch (error) {
								const code = error?.cause?.code ?? error?.code ?? '';
								return code === '' ? `fetch failed: ${error?.message ?? error}` : `fetch failed: ${code}`;
							}
						};
						// 间隔合计 5+10+15+20+25+30+30+30 ≈ 165 秒，每次再叠 8 秒超时。
						const delays = [5_000, 10_000, 15_000, 20_000, 25_000, 30_000, 30_000, 30_000];
						let reason = await probeHealth();
						for (let i = 0; reason !== null && i < delays.length; i += 1) {
							wireLog(`[desktop] 地址自检暂未就绪（${reason}），${Math.round(delays[i] / 1000)} 秒后重试`);
							await new Promise((resolve) => {
								const timer = setTimeout(resolve, delays[i]);
								timer.unref?.();
							});
							reason = await probeHealth();
						}
						// 自检彻底没过也**必须**在消息板上留一行痕迹。
						//
						// 否则三种完全不同的故障在手机端长得一模一样（都是"候选全部
						// 探活失败"）：电脑没开机 / 隧道没起来 / 隧道起来了但自检误判。
						// 留一条非 http 开头的诊断行，手机端会直接忽略（它只收 http(s)），
						// 人排查时却能对上时间、知道是哪一种。
						if (reason !== null) {
							wireLog(`[desktop] 地址自检失败（${reason}），不摊地址，只摊诊断`);
							try {
								await fetch(`${board}/${encodeURIComponent(topic)}`, {
									method: 'POST',
									headers: { 'user-agent': 'dsh-tether-relay' },
									body: `desktop-selfcheck-failed:${reason}`,
									signal: AbortSignal.timeout(8000)
								});
							} catch {
								// 消息板自己都写不进去，那只能靠本地日志了。
							}
							return;
						}
						try {
							const res = await fetch(`${board}/${encodeURIComponent(topic)}`, {
								method: 'POST',
								headers: { 'user-agent': 'dsh-tether-relay' },
								body: url,
								signal: AbortSignal.timeout(8000)
							});
							if (res.ok) {
								lastPublishedUrl = url;
								wireLog(`[desktop] 地址已摊到消息板 ${topic}`);
							} else {
								wireLog('[desktop] 消息板写入失败');
							}
						} catch {
							wireLog('[desktop] 消息板写入失败');
						}
					};

					/**
					 * 摊地址到消息板。同一时刻只允许一次在跑，后来的直接复用它的结果。
					 *
					 * @param {string} url 要摊出去的隧道根地址（不带 ?t=）。
					 * @returns {Promise<void>} 摊完（或失败）时兑现。
					 */
					const publishDiscovery = (url) => {
						// 只挡「同一个地址正在摊」。换了地址说明隧道刚重建，新的必须发出去。
						if (publishing !== null && publishingUrl === url) return publishing;
						publishingUrl = url;
						const mine = runPublish(url).finally(() => {
							// 只清理自己那一份：换了地址时新的那次已经把 publishing 换掉了，
							// 这里若无条件清空，会把还在跑的新任务从账上抹掉，第三次又能进来。
							if (publishing === mine) {
								publishing = null;
								publishingUrl = null;
							}
						});
						publishing = mine;
						return mine;
					};

					/**
					 * 找一个能跑的 cloudflared，有就起隧道。
					 *
					 * 找不到时**不是**静默失败：隧道是公网访问的前提，缺了它设置页
					 * 会一直显示「还没建立」，用户不知道自己缺一个外部程序。所以这里
					 * 把话说清楚，并保留局域网直连这条路（它不需要 cloudflared）。
					 *
					 * @returns {boolean} 是否成功起了隧道。
					 */
					/**
					 * 跑一遍自诊断并写进状态。
					 *
					 * 只在隧道起不来时跑：正常时跑它纯属浪费，而失败时它是唯一能把
					 * "为什么"变成具体条目的东西。用户点「重新检查」也走这里。
					 *
					 * @returns {Promise<void>} 完成。
					 */
					const runDiagnose = async () => {
						const current = snapshot();
						try {
							const result = await diagnose({
								cloudflared: current.cloudflared ?? undefined,
								localPort: localPort ?? undefined,
								rendezvous: typeof config.rendezvous === 'string' ? config.rendezvous : null
							});
							setStatus({ diagnosis: { steps: result.steps, summary: result.summary, at: Date.now() } });
							wireLog(`[desktop] 自诊断：${result.summary}`);
						} catch (error) {
							wireLog(`[desktop] 自诊断本身失败: ${error?.message ?? error}`);
						}
					};
					diagnoseNow = () => runDiagnose();
					diagnoseRunner = runDiagnose;

					const startTunnelIfPossible = (overridePath) => {
						// overridePath：刚下好的那份。不能只读 config——那是启动时的快照，
						// 用户点了下载之后它还是旧的，于是"下好了却还是找不到"。
						const configured = typeof config.cloudflared === 'string' ? config.cloudflared : undefined;
						const found = findCloudflared(overridePath ?? configured);
						setStatus({
							cloudflared: {
								found: found.found,
								source: found.source ?? null,
								version: found.version ?? null,
								path: found.path ?? null
							}
						});
						if (!found.found) {
							wireLog('[desktop] 没找到 cloudflared，公网隧道无法启动；局域网直连仍然可用');
							setError(
								'missing-cloudflared',
								'没找到 cloudflared，公网隧道起不来。点下面的「下载 cloudflared」装上，' +
									'或者让手机连同一个 WiFi、直接用上面的局域网地址。'
							);
							return false;
						}
						wireLog(`[desktop] 用 ${found.path}（${found.version ?? '版本未知'}）起隧道`);
						// 重建时必须先把旧的停掉：每次调用都会 new 一个实例，
						// 不清理就会越堆越多，几个 cloudflared 抢同一条隧道。
						if (tunnel !== null) {
							try {
								tunnel.stop();
							} catch {
								// 忽略
							}
							tunnel = null;
						}
						tunnel = new QuickTunnel({
							command: found.path,
							localUrl: origin,
							onUrl: (url) => {
								void announce(url);
								void publishDiscovery(url);
							},
							onFailure: (reason) => {
								// cloudflared 自己报的失败（没拿到地址）。这时候确实没有地址可用。
								wireLog(`[desktop] 隧道失败: ${reason}`);
								// 把它最近说的几句话一并交给界面：用户不该为了看一眼
								// cloudflared 的输出就去翻日志文件，我隔着屏幕也猜不出来。
								setStatus({
									tunnelUrl: null,
									tunnelOutput: (tunnel?.recentOutput ?? '').trim().slice(-600) || null
								});
								setError(
									'tunnel-failed',
									`公网隧道没建起来：${reason}。下面列出了逐项检查的结果。`
								);
								// 光有一句"起不来"没有用，直接把每一环都测一遍。
								void runDiagnose();
							},
							onOutput: (text) => {
								// 还在建的时候也把 cloudflared 的话透出去。
								// 用户在界面前干等 30 秒是很糟的体验，让他看见进度就不慌了。
								setStatus({ tunnelOutput: text || null });
							},
							onUnverified: (url) => {
								// 拿到地址了，只是本机自己连不上它。别把地址撤掉——
								// 本机和手机走的网络路径不同，经常是手机能连、本机连不上。
								wireLog(`[desktop] 隧道地址 ${url} 本机自检没通过，但地址已经交出去`);
								setError(
									'tunnel-unverified',
									`隧道建好了（${url}），但这台电脑自己连不上它——本机网络到 Cloudflare 可能不稳。` +
										'手机可以照常试；连不上就用上面「连接信息」里的局域网直连串。'
								);
							}
						});
						tunnel.start();
						return true;
					};

					// 设置页的「下载 cloudflared」走这里：下完立刻起隧道，用户不用重启。
					cloudflaredInstaller = async () => {
						const result = await installCloudflared();
						if (result.ok !== true) return result;
						// 把刚下好的路径写进配置：用户可能配过一条错路径（或者系统里那个
						// 版本跑不起来），不覆盖的话下次还是会找不到，等于白下。
						saveConfig({ cloudflared: result.path });
						if (tunnel === null) startTunnelIfPossible(result.path);
						return result;
					};

					startTunnelIfPossible();

					// 设置页的"重新生成配对码"走这里：抹掉本地凭据，让中转当它是新设备，
					// 于是重新发一个 6 位码。隧道地址不变，所以手机端不需要改动别的。
					pairRefresher = async () => {
						if (tunnel?.url === undefined) {
							// 之前这里是直接抛错：用户点「重新生成配对码」，得到的是一句
							// 「隧道还没就绪」——而隧道可能永远起不来，点多少次都一样。
							// 现在先主动重建一次，给它时间。
							wireLog('[desktop] 点重新生成配对码时隧道还没就绪，先重建');
							startTunnelIfPossible();
							const deadline = Date.now() + 35_000;
							while (Date.now() < deadline && tunnel?.url === undefined) {
								await new Promise((resolve) => {
									const timer = setTimeout(resolve, 500);
									timer.unref?.();
								});
							}
							if (tunnel?.url === undefined) {
								throw new Error(
									'隧道还是没起来（重建后等了 35 秒）。看下面的逐项检查，' +
										'或者直接用局域网直连串——那个不需要隧道'
								);
							}
						}
						const current = loadIdentity();
						delete current.deviceToken;
						delete current.pairCode;
						saveIdentity(current);
						setStatus({ pairCode: null, pairCodeExpiresAt: null });
						// reset：本人主动要求换码，允许覆盖已有登记。
						await announce(tunnel.url, false, true);
						const fresh = loadIdentity();
						if (fresh.pairCode === undefined) throw new Error('中转没有返回新的配对码');
						return fresh.pairCode;
					};

					// ── 隧道自检 ──
					// cloudflared 进程活着、隧道连接却已经死了，是最难查的一种：
					// 进程还在，onExit 不会触发，地址照样挂在中转上，手机访问却是
					// 530。用户看到的就是"连不上但什么都没坏"。所以必须自己定期
					// 打一次自己的公网地址，连续失败就重建。
					let tunnelFailures = 0;
					tunnelProbeTimer = setInterval(() => {
						const currentUrl = tunnel?.url;
						if (currentUrl === undefined) return;
						void (async () => {
							try {
								const res = await fetch(`${currentUrl}${ROUTE_PREFIX}${ENDPOINTS.health}`, {
									signal: AbortSignal.timeout(10_000)
								});
								if (res.ok) {
									tunnelFailures = 0;
									// 隧道活着但地址没摊出去（发布时自检在 DNS 窗口期放弃了，
									// 或者当时消息板写失败）：补一次。正常情况下 lastPublishedUrl
									// 已经等于 currentUrl，这里不会重发。
									if (currentUrl !== lastPublishedUrl) void publishDiscovery(currentUrl);
									return;
								}
								tunnelFailures += 1;
							} catch (error) {
								// 本机 DNS 还没同步到新域名时，解析失败不代表隧道断了：
								// 校园网 DNS 对刚生成的 trycloudflare 域名常常要几分钟才
								// 能解析。这种情况只记一行、不计失败次数，否则新域名刚
								// 生成就被判死、重建、再换新域名，永远停不下来。
								const code = error?.cause?.code ?? error?.code ?? '';
								if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'EAI_NODATA') {
									wireLog(`[tunnel] 自检跳过（${code}）：本机 DNS 还解析不到这个域名`);
									return;
								}
								tunnelFailures += 1;
							}
							wireLog(`[tunnel] 自检失败（第 ${tunnelFailures} 次）`);
							if (tunnelFailures < 3) return;
							tunnelFailures = 0;
							wireLog('[tunnel] 连续三次自检失败，重建隧道');
							setStatus({ cloudflaredNote: '隧道连接断了，正在重建' });
							startTunnelIfPossible();
						})();
					}, TUNNEL_PROBE_MS);
					tunnelProbeTimer.unref?.();

					heartbeatTimer = setInterval(() => {
						if (tunnel?.url === undefined) return;
						const latest = loadIdentity();
						if (latest.deviceToken === undefined) return;
						void publish(config.rendezvous, {
							deviceId: latest.deviceId,
							deviceToken: latest.deviceToken,
							url: tunnel.url,
							accessToken: token
						}).catch(() => {});
					}, HEARTBEAT_MS);
					heartbeatTimer.unref?.();
				})
				.catch((error) => {
					wireLog(`[desktop] 监听失败: ${error?.message ?? error}`);
					ctx.logger?.warn?.(`dsh-tether-relay desktop 监听失败: ${error?.message ?? error}`);
					setError('listen-failed', `本机端口监听失败：${error?.message ?? error}`);
				});

			return () => {
				closed = true;
				if (heartbeatTimer !== null) clearInterval(heartbeatTimer);
				if (tunnelProbeTimer !== null) clearInterval(tunnelProbeTimer);
				tunnel?.stop();
				void server.close();
			};
		}, 'dsh-tether-relay: desktop runtime');
	});
}

/**
 * 装配手机端。
 *
 * 地址来源有两种：直接配置 `desktopOrigin`（局域网调试用），或经 rendezvous 解析。
 *
 * @param {any} ctx 插件上下文。
 * @param {any} config 合并后的配置。
 * @returns {void}
 */
function startMobile(ctx, config, askQueue) {
	// 不再依赖 `userQuestions`：提问走自己的队列，不调 `ask()`。
	// 留成必需依赖的后果很实际——这个服务缺席时 inject 回调永不执行，
	// 表现为插件装上了却什么都不做（状态里 role 一直是 null）。
	ctx.inject(['sessions', 'sessionController', 'sessionQuery', 'workspaceController'], (scoped) => {
		scoped.effect(() => {
			let disposed = false;
			/**
			 * @type {null | (() => void)}
			 */
			let uninstall = null;

			/**
			 * 解析出电脑地址与访问令牌。
			 *
			 * 每次都重新读配置文件：设置页刚写进去的配对码要**立刻**生效，
			 * 不能等到用户下次重启才发现填了没用。
			 *
			 * @returns {Promise<{origin: string, token: string} | null>} 解析结果。
			 */
			const locate = async () => {
				// **磁盘优先**：设置页刚写进去的东西（尤其是被清空的配对码）
				// 必须盖过启动时读进内存的那份，否则改了配置要重启才生效。
				const fresh = { ...config, ...loadConfig({}) };
				if (typeof fresh.desktopOrigin === 'string' && fresh.desktopOrigin !== ''
					&& typeof fresh.desktopToken === 'string' && fresh.desktopToken !== '') {
					return { origin: fresh.desktopOrigin, token: fresh.desktopToken };
				}
				// 有令牌、没地址：走消息板发现。
				//
				// 令牌是用户手填一次的（电脑上 `~/.dsh/dsh-tether-relay/token.txt`），
				// 地址则每次隧道重建都会变。所以这两件事必须分开处理：
				// 令牌存配置里不动，地址每次现取。把地址也存下来是错的——
				// 存的那一刻它就开始过期了。
				if (typeof fresh.desktopToken === 'string' && fresh.desktopToken !== '') {
					const board = typeof fresh.discoveryBoard === 'string' && fresh.discoveryBoard !== ''
						? fresh.discoveryBoard
						: DEFAULT_DISCOVERY_BOARD;
					const topic = typeof fresh.discoveryTopic === 'string' && fresh.discoveryTopic !== ''
						? fresh.discoveryTopic
						: DEFAULT_DISCOVERY_TOPIC;
					// 主题默认是空的：自动发现等于把电脑地址挂到公开板上，
					// 不该由"没配"来默许。没配就明确失败，让用户二选一
					// ——要么配主题，要么直接填 desktopOrigin。
					if (topic === '') {
						throw new Error('没配消息板主题（discoveryTopic），也没有直接填电脑地址；两者至少填一个');
					}
					let candidates = [];
					try {
						candidates = await discoverOrigins(board, topic);
					} catch (error) {
						wireLog(`[mobile] 读消息板失败: ${error?.message ?? error}`);
						throw new Error(`读不到地址消息板：${error?.message ?? error}`);
					}
					if (candidates.length === 0) {
						throw new Error('消息板上还没有地址：电脑端可能还没起隧道');
					}
					// 从新到旧逐条探活。板上留着历史域名，旧的必然连不上，
					// 直接拿最新一条去连会让每次隧道切换后的第一次尝试都失败。
					for (const origin of candidates) {
						try {
							const probe = await fetch(`${origin}${ROUTE_PREFIX}${ENDPOINTS.health}`, {
								signal: AbortSignal.timeout(8_000)
							});
							await probe.body?.cancel?.();
							if (!probe.ok) {
								wireLog(`[mobile] 消息板候选 ${origin} 探活失败 HTTP ${probe.status}`);
								continue;
							}
							wireLog(`[mobile] 消息板发现可用地址 ${origin}`);
							return { origin, token: fresh.desktopToken };
						} catch (error) {
							wireLog(`[mobile] 消息板候选 ${origin} 探活失败: ${error?.cause?.code ?? error?.message ?? error}`);
						}
					}
					throw new Error(`消息板上 ${candidates.length} 条地址都探不通：电脑可能没开机，或隧道没起来`);
				}
				if (typeof fresh.rendezvous !== 'string' || fresh.rendezvous === '') return null;

				const identity = loadIdentity();
				const pairCode = typeof fresh.pairCode === 'string' && fresh.pairCode !== ''
					? fresh.pairCode
					: identity.pairCode;
				// 一点配对痕迹都没有就别去问中转站了：那边只会回 bad-token，
				// 而「设备令牌无效，请重新配对」会把人引到「我明明还没配对过」的困惑里。
				// 这里直接说「还没配对」。
				//
				// 注意 deviceId 不算痕迹：它是插件启动时随手生成的本地标识，
				// 全新的手机端也会有，拿它去 resolve 一样是 bad-token。
				const hasTrace = (typeof identity.deviceToken === 'string' && identity.deviceToken !== '')
					|| (typeof pairCode === 'string' && pairCode !== '');
				if (!hasTrace) return null;
				const result = await resolve(fresh.rendezvous, {
					deviceId: identity.deviceId,
					deviceToken: identity.deviceToken,
					pairCode
				});
				if (typeof result.deviceToken === 'string') {
					// 令牌是发给**电脑那台设备**的，手机必须连带记住它的 deviceId，
					// 否则下次拿着自己的随机 id 去换，必然对不上（表现为 bad-token）。
					if (typeof result.deviceId === 'string' && result.deviceId !== '') {
						identity.deviceId = result.deviceId;
					}
					identity.deviceToken = result.deviceToken;
					delete identity.pairCode;
					saveIdentity(identity);
					// 配对码是一次性的，用过就作废。config 里还留着它的话，
					// 下次重连会先拿这个死码去试（中转现在虽然先看令牌，
					// 但没有理由把已经没用的东西一直带着）。
					try {
						saveConfig({ pairCode: '' });
					} catch {
						// 配置写不进去不影响这次连接
					}
				}
				if (typeof result.url !== 'string' || result.url === '') {
					throw new Error('中转没有返回可用地址（电脑可能还没上线）');
				}
				return { origin: result.url, token: String(result.accessToken ?? '') };
			};

			/**
			 * 连一次，重连也走这里。
			 * @returns {Promise<void>} 完成；失败会抛，状态里已写好原因。
			 */
			/** 上一次成功定位到的电脑地址。失败时用来判断是不是局域网直连。 */
			let lastOrigin;

			/**
			 * 当前真正在用的电脑端客户端；没连上时为 null。
			 * @type {import('./client.js').WireClient | null}
			 */
			let liveWire = null;

			/**
			 * 稳定的 wire 门面。
			 *
			 * 包装必须在前端订阅 `workspace.follow` **之前**装好，而那时候电脑
			 * 还没连上（要先读消息板、再逐条探活，实测量到 6 秒）。所以包装拿到
			 * 的不能是某个具体客户端，只能是这个门面：连上之后再把真实客户端填进去。
			 *
			 * 没连上时每次调用都明确拒绝，而不是抛 TypeError 或静默返回空——
			 * 后者会让「电脑没连上」看起来像「电脑上没有会话」。
			 */
			const wire = new Proxy({}, {
				get(target, property) {
					// 给 mobile.js 判断「现在能不能问电脑」，避免未连接时刷失败日志。
					if (property === 'ready') return liveWire !== null;
					const client = liveWire;
					if (client === null) {
						return () => Promise.reject(new Error('电脑还没连上'));
					}
					const value = Reflect.get(client, property);
					return typeof value === 'function' ? value.bind(client) : value;
				}
			});

			const connect = async () => {
				// 重连只换客户端，**不动包装**。
				//
				// 以前这里是「先拆旧包装、连上后再装新的」。那个顺序是错的：
				// 前端在页面加载时就订阅了 `workspace.follow`，拆装之间存在一个
				// 空窗，装好之后前端早已握着旧函数，此后一条帧都不会经过我们的
				// 包装——侧边栏因此永远是空的，而日志里一切正常。
				liveWire = null;
				setStatus({ role: 'mobile', connected: false });
				try {
					const target = await locate();
					if (disposed) return;
					if (target === null) {
						wireLog('[mobile] 还没配对，等用户在设置页输入配对码');
						ctx.logger?.info?.('dsh-tether-relay: 还没配对，打开设置 → 远程配对，输入电脑上显示的 6 位配对码');
						setError('not-configured', '还没配对：在设置页输入电脑上显示的 6 位配对码');
						return;
					}
					// 定位成功了才记录地址：`locate()` 在「还没配对」时返回 null，
					// 先取 `.origin` 会抛 TypeError，把「等用户配对」误报成连接失败。
					lastOrigin = target.origin;
					// 定位成功了就先把它写进状态：即使握手失败，界面也该显示
					// 「要连的是哪个地址」，否则用户看到「还没拿到」，会以为没配对。
					setStatus({ desktopOrigin: target.origin });
					const client = new WireClient(target);
					const info = await client.hello();
					// 握手成功才把门面接上去：hello 失败说明这个地址不能用，
					// 提前接上会让包装把每个请求都打到一条死隧道上。
					liveWire = client;
					wireLog(`[mobile] 已连上电脑 ${target.origin}，协议 ${info.version}`);
					ctx.logger?.info?.(`dsh-tether-relay: 已连上电脑（协议 ${info.version}）`);
					// 前端的会话列表是长连接流，订阅发生在插件装好之前，
					// 不主动催一次它就一直停在旧快照上（表现为"侧边栏没有电脑端会话"）。
					// 放到后台跑：它要拉一次远程 /list（可能好几秒），
					// 不能把这行卡在连接流程里。
					if (typeof uninstall?.refreshNow === 'function') {
						void uninstall.refreshNow().catch((error) => {
							wireLog(`[mobile] 主动刷新失败: ${error?.message ?? error}`);
						});
					}
					setStatus({
						connected: true,
						desktopOrigin: target.origin,
						error: null,
						errorCode: null
					});
				} catch (error) {
					// 日志留原始的（排查要用），界面给翻成人话的（用户要用）。
					wireLog(`[mobile] 连接失败: ${error?.message ?? error}${error?.cause?.code ? `（${error.cause.code}）` : ''}`);
					ctx.logger?.warn?.(`dsh-tether-relay: 连接失败: ${error?.message ?? error}`);
					let explained = explain(error, 'mobile');
					// 用局域网直连串连上的人，一旦手机切到流量、或者连了别的 WiFi，
					// 表现就是"突然连不上"，而原始报错只会说 timeout / refused，
					// 完全指不出真实原因。这里把最可能的那件事直接说出来。
					if (isLanOrigin(lastOrigin)) {
						explained = {
							code: 'lan-unreachable',
							message:
								'连不上电脑。你现在用的是局域网直连——如果手机切到了流量、或者换了另一个 WiFi，' +
								'就会变成这样。切回同一个 WiFi 再试；如果电脑换了网络，回电脑端设置页重新复制那行地址。'
						};
					}
					setError(explained.code, explained.message);
					throw error;
				}
			};

			setStatus({
				role: 'mobile',
				rendezvous: typeof config.rendezvous === 'string' ? config.rendezvous : null,
				connected: false
			});

			/**
			 * 让设置页保存配对码后**立刻重连**，不用重启 DSH。
			 *
			 * @param {any} [patch] 要并进内存配置的字段（配置文件已由调用方写好）。
			 * @returns {Promise<{ok: boolean, message?: string}>} 结果。
			 */
			mobileReconnect = async (patch) => {
				if (patch !== undefined && patch !== null) Object.assign(config, patch);
				try {
					await connect();
					return { ok: true };
				} catch (error) {
					// 设置页上显示的就是这一句，所以这里必须是人话，不能是 fetch failed。
					return { ok: false, message: explain(error, 'mobile').message };
				}
			};

			// ── 连不上就自己接着试 ──
			//
			// 之前这里只有一次 `void connect()`：手机先启动、电脑后开机，
			// 那一次失败之后**再也不会重试**，用户只能自己回设置页点连接。
			// 而"电脑不在身边、手机先开着"恰恰是这个插件最典型的使用场景。
			//
			// 退避从 5 秒起、翻倍到 60 秒封顶，连上就重置。
			// 没配对（locate 返回 null）不算失败，connect 会正常返回，所以不会空转。
			let retryTimer = null;
			let retryDelay = 5_000;

			const scheduleRetry = () => {
				if (disposed || retryTimer !== null) return;
				const delay = retryDelay;
				retryDelay = Math.min(retryDelay * 2, 60_000);
				wireLog(`[mobile] ${Math.round(delay / 1000)} 秒后自动重连`);
				retryTimer = setTimeout(() => {
					retryTimer = null;
					void attempt();
				}, delay);
				retryTimer.unref?.();
			};

			const attempt = async () => {
				if (disposed) return;
				try {
					await connect();
					// 成功了就把退避重置，下次断线还是从 5 秒开始试。
					retryDelay = 5_000;
				} catch {
					// connect() 内部已经把原因写进状态，这里只负责安排下一次。
					scheduleRetry();
				}
			};

			// **先把包装装上，再去连电脑。**
			//
			// 顺序不能反。前端在页面加载时就调 `workspace.follow` 订阅侧边栏，
			// 那比这里早得多；而 `locate()` 要读消息板再逐条探活，实测量到 6 秒。
			// 先连后装 = 前端永远握着未包装的旧函数，注入的远程会话到不了界面，
			// 而日志里「代理已安装」「已连上电脑」全都正常——这正是前几轮的情况。
			//
			// 包装拿的是上面那个稳定的 wire 门面，此刻还没连上也没关系，
			// 它会明确拒绝，等 connect() 成功把客户端填进去就自动可用。
			uninstall = installMobileProxy(scoped, wire, askQueue, connect);

			void attempt();

			return () => {
				disposed = true;
				mobileReconnect = null;
				if (retryTimer !== null) {
					clearTimeout(retryTimer);
					retryTimer = null;
				}
				uninstall?.uninstall?.();
				uninstall = null;
			};
		}, 'dsh-tether-relay: mobile runtime');
	});
}

/**
 * 入口分流。
 *
 * @param {any} ctx 插件上下文。
 * @param {any} inlineConfig 插件内联配置。
 * @param {'desktop' | 'mobile'} role 角色。
 * @param {any} [askQueue] 提问队列：手机端用它等人回答。
 * @returns {Promise<void>} 装配完成。
 */
export async function startRuntime(ctx, inlineConfig, role, askQueue) {
	const config = loadConfig(inlineConfig);
	wireLog(`[boot] 角色=${role} 平台=${process.platform} 中转=${config.rendezvous ?? '未配置'}`);
	if (role === 'desktop') startDesktop(ctx, config);
	else startMobile(ctx, config, askQueue);
}
