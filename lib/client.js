/**
 * 手机端 HTTP 客户端：与电脑端 `server.js` 对话。
 *
 * 这一层刻意做得"笨"：每个方法就是一次请求，没有本地状态机、没有重放队列。
 * 远程链路出问题时，越少的状态越容易定位——失败就是失败，重试就是重试。
 */

import { ROUTE_PREFIX, ENDPOINTS, POLL_HOLD_MS, PROTO_VERSION, WireError } from './proto.js';

/** 单次请求超时。长轮询单独放宽，其余按短请求处理。 */
const REQUEST_TIMEOUT_MS = 15_000;

/**
 * 分页读的超时。
 *
 * 单独放宽：分页请求本身很小，但电脑端第一次读某个大会话时仍要把整份
 * 日志从磁盘加载并重放校验（实测 58 MB 的会话要十几秒），卡在 15 秒
 * 会让"第一次打开"失败、第二次才成功——这种间歇性失败最难查。
 */
const PAGE_TIMEOUT_MS = 60_000;

/**
 * 把电脑端回的 base64 解回字节。
 *
 * 三层回退，因为**不能假设运行环境有 `Buffer`**：鸿蒙侧和部分嵌入式 Node
 * 构建里没有，`atob` 也不一定在。手写那层是最后的地板，慢但一定对。
 *
 * 返回的始终是 `Uint8Array`——调用方（产物预览）只认这个形状。
 *
 * @param {unknown} value base64 字符串；不是字符串就当空。
 * @returns {Uint8Array} 解出来的字节。
 */
export function decodeBase64(value) {
	if (typeof value !== 'string' || value === '') return new Uint8Array(0);

	/* 1. Node / Electron：Buffer 最快，也最不容易在超长串上出错。 */
	if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') {
		return new Uint8Array(Buffer.from(value, 'base64'));
	}

	/* 2. 浏览器 / WebView：atob 给的是 latin1 字符串，逐字节搬进 Uint8Array。 */
	if (typeof atob === 'function') {
		const binary = atob(value);
		const out = new Uint8Array(binary.length);
		for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
		return out;
	}

	/* 3. 地板：手写 base64 解码。 */
	const table = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
	/** @type {Record<string, number>} */
	const index = {};
	for (let i = 0; i < table.length; i += 1) index[table[i]] = i;

	const clean = value.replace(/[^A-Za-z0-9+/]/g, '');
	const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
	let at = 0;
	let buffer = 0;
	let bits = 0;
	for (const char of clean) {
		buffer = (buffer << 6) | index[char];
		bits += 6;
		if (bits >= 8) {
			bits -= 8;
			out[at] = (buffer >> bits) & 0xff;
			at += 1;
		}
	}
	return out.subarray(0, at);
}

/**
 * 与电脑端通信的客户端。
 */
export class WireClient {
	/**
	 * @param {{origin: string, token: string}} options 电脑端地址与令牌。
	 */
	constructor(options) {
		this.origin = options.origin.replace(/\/+$/, '');
		this.token = options.token;
	}

	/**
	 * 发一个请求并解析 JSON。
	 *
	 * @param {string} action 端点名（`ENDPOINTS` 里的键）。
	 * @param {any} body 请求体。
	 * @param {{timeoutMs?: number, signal?: AbortSignal}} [options] 超时与外部取消。
	 * @returns {Promise<any>} 解析后的响应体。
	 */
	async request(action, body, options = {}) {
		const url = `${this.origin}${ROUTE_PREFIX}${ENDPOINTS[action]}`;
		const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
		const controller = new AbortController();
		const onAbort = () => controller.abort();
		options.signal?.addEventListener('abort', onAbort, { once: true });
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		try {
			const response = await fetch(url, {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					authorization: `Bearer ${this.token}`
				},
				body: JSON.stringify(body ?? {}),
				signal: controller.signal
			});
			const text = await response.text();
			let parsed;
			try {
				parsed = text === '' ? {} : JSON.parse(text);
			} catch (error) {
				throw new WireError('bad-response', `电脑端返回了非 JSON（HTTP ${response.status}）`);
			}
			if (parsed.ok === false) {
				throw new WireError(parsed.code ?? 'remote-failed', parsed.message ?? '电脑端返回失败');
			}
			if (!response.ok) {
				throw new WireError('http-error', `电脑端 HTTP ${response.status}`);
			}
			return parsed;
		} finally {
			clearTimeout(timer);
			options.signal?.removeEventListener('abort', onAbort);
		}
	}

	/**
	 * 协议握手，确认两端版本一致。
	 *
	 * 版本不一致必须在这里就断：放过去的话，后面每个请求都会各错一次，
	 * 而错误信息看起来全是「网络问题」，排查方向会被引到隧道上。
	 *
	 * @returns {Promise<{version: number, role: string}>} 电脑端的握手信息。
	 */
	async hello() {
		const info = await this.request('hello', {});
		if (info?.version !== PROTO_VERSION) {
			throw new WireError(
				'version-mismatch',
				`两端协议版本不一致：平板 ${PROTO_VERSION}，电脑 ${info?.version ?? '未知'}。两端插件要装在同一个版本上。`
			);
		}
		return info;
	}

	/**
	 * 取电脑端的会话摘要列表。
	 *
	 * 真实引擎返回的是分页对象 `{items: [...]}` 而不是裸数组（实测确认），
	 * 所以这里两种形状都认——按裸数组写会在真机上静默拿到空列表。
	 *
	 * @param {AbortSignal} [signal] 取消信号。
	 * @returns {Promise<any[]>} 摘要数组。
	 */
	async list(signal) {
		// lean：电脑端会裁掉每条会话的 `projections`（实测占响应 99%）。
		// 这里只取 sessionId / title / cwd / updatedAt，用不上投影。
		// 老版本电脑端不认这个字段，会照旧返回完整列表，不会报错。
		// 需要投影的调用方（mobile 的 projectionsFor）自己发 `{}` 走完整模式。
		const payload = await this.request('list', { lean: true }, { signal });
		const sessions = payload?.sessions;
		if (Array.isArray(sessions)) return sessions;
		if (Array.isArray(sessions?.items)) return sessions.items;
		return [];
	}

	/**
	 * 读一个远程会话的完整快照。
	 * @param {string} sessionId 会话 id。
	 * @param {AbortSignal} [signal] 取消信号。
	 * @returns {Promise<any>} `{header, events, cursor, inheritedEventCount, projections?}`。
	 */
	read(sessionId, signal) {
		return this.request('read', { sessionId }, { signal });
	}

	/**
	 * 分页读一个远程会话的历史。
	 *
	 * 大会话整份读会几十 MB、十几秒，分页是唯一打得开的读法。切分规则完全
	 * 交给电脑端核心（`sessionController.page`），这里只负责传窗口和翻页游标。
	 *
	 * @param {string} sessionId 会话 id。
	 * @param {{beforeSeq?: number, maxMessages?: number, turnWindow?: {minMessages: number, minTurns: number}}} [options] 页窗口；`beforeSeq` 是往回翻的游标。
	 * @param {AbortSignal} [signal] 取消信号。
	 * @returns {Promise<any>} `{cursor, records, hasMore, header, projections?, inheritedEventCount?}`。
	 */
	async page(sessionId, options = {}, signal) {
		// 超时比默认 15 秒宽：分页本身只回一个窗口，但电脑端首次读某
		// 个大会话时仍要把日志从磁盘加载进来，冷启动那一下可能十几秒。
		const payload = await this.request('page', { sessionId, ...options }, { signal, timeoutMs: PAGE_TIMEOUT_MS });
		// `projections` 和 `inheritedEventCount` 在**响应顶层**（电脑端为了让
		// `result` 保持核心 paginate() 的原样，把它们放在了旁边）。
		// 早先这里只挑了 result + header，等于把这两个字段丢在半路——
		// 少了 projections，网关打开历史时必然抛 session/projections-unavailable。
		// 所以这里必须显式转发，不能只展开 result。
		return {
			...(payload?.result ?? {}),
			header: payload?.header,
			...(payload?.projections === undefined ? {} : { projections: payload.projections }),
			...(payload?.inheritedEventCount === undefined
				? {}
				: { inheritedEventCount: payload.inheritedEventCount })
		};
	}

	/**
	 * 往远程会话发一条消息。
	 *
	 * `requestId` 必须原样带上：平板前端在发消息**之前**就先插了一条本地
	 * 回显，并给这次提交生成了一个 `requestId`（前端叫 `rpcId`）。电脑端
	 * 写持久事件时会把 `rpcId` 记进 `user/message.source`，平板收到后靠它
	 * 把本地那条回显**撤掉**（`session.ts:936-965`）。
	 *
	 * 不传的话电脑端会自己随机生成一个（`server.js:573` 的兜底），两边
	 * 生成的 id 对不上，本地回显永远撤不掉——界面表现就是**发了一条消息，
	 * 却出现两条一模一样的**。
	 *
	 * @param {string} sessionId 会话 id。
	 * @param {string} text 文本内容。
	 * @param {string} [requestId] 前端这次提交的身份，原样透传给电脑端。
	 * @returns {Promise<any>} 电脑端的受理结果。
	 */
	prompt(sessionId, text, requestId) {
		return this.request('prompt', {
			sessionId,
			text,
			...(typeof requestId === 'string' && requestId !== '' ? { requestId } : {})
		});
	}

	/**
	 * 在电脑上登记一条新会话（平板点「新会话」时立刻调用）。
	 *
	 * 不带 `cwd` 就让电脑用它自己的默认工作区；带了就落在那个目录并挂进
	 * 对应分组。幂等：电脑上已有这条会话时只补分组归属。
	 *
	 * @param {string} sessionId 两端同一个会话 id。
	 * @param {string} [cwd] 电脑上的目录。
	 * @returns {Promise<{created: boolean}>} 是否新建成。
	 */
	create(sessionId, cwd) {
		return this.request('create', {
			sessionId,
			...(typeof cwd === 'string' && cwd !== '' ? { cwd } : {})
		});
	}

	/**
	 * 取电脑端已登记的工作区表。
	 *
	 * 只读：返回 `{ok, workspaces: [{workspaceId, title, path, sessionIds}], sessionCwd, archivedSessionIds}`。
	 * 工作区表不存在时电脑端回空数组，不报错。
	 *
	 * @param {AbortSignal} [signal] 取消信号。
	 * @returns {Promise<any>} 工作区诊断数据。
	 */
	diagWorkspaces(signal) {
		return this.request('diagWorkspaces', {}, { signal });
	}

	/**
	 * 回答一个远程 ask。
	 * @param {{id: string, selected: string[], custom?: string}} answer 答案。
	 * @returns {Promise<any>} 受理结果。
	 */
	answer(answer) {
		return this.request('answer', answer);
	}

	/**
	 * 一次长轮询。服务端最多挂 `POLL_HOLD_MS`，有事件就提前返回。
	 *
	 * @param {{sessionId: string, cursor: number}[]} watch 关注的会话与游标。
	 * @param {AbortSignal} signal 取消信号。
	 * @returns {Promise<{updates: any[], cursor: Record<string, number>, asks: any[], alive?: string[], running?: [string, boolean][]}>} 增量、游标、待回答的提问、仍挂着的待决项，以及电脑上正在跑的会话。
	 */
	async poll(watch, signal) {
		try {
			const payload = await this.request('poll', { watch }, {
				timeoutMs: POLL_HOLD_MS + REQUEST_TIMEOUT_MS,
				signal
			});
			return {
				updates: Array.isArray(payload.updates) ? payload.updates : [],
				cursor: payload.cursor ?? {},
				asks: Array.isArray(payload.asks) ? payload.asks : [],
				// 还挂着的待决项。手机端拿它清掉已被电脑本机处理掉的卡片；
				// 只挑前三个字段会把它丢掉，撤销就永远到不了手机。
				alive: Array.isArray(payload.alive) ? payload.alive : undefined,
				// 电脑上谁在跑，`[id, running]` 对。**必须透出来**：
				// 侧边栏的转圈状态靠它，而前端更新 running 只认
				// `api-session/status` 这一个事件（`mobile.js` 的
				// `announceRunning` 负责发）。这和 `alive` 是同一个坑——
				// 当初漏了 `alive`，撤销到不了手机；漏了 `running`，
				// 转圈状态就永远停在连上那一刻。
				running: Array.isArray(payload.running) ? payload.running : undefined
			};
		} catch (error) {
			// 客户端主动取消不是故障，原样抛出交给上层判断。
			if (signal?.aborted) throw error;
			// **这里绝不能吞掉错误**：调用方的退避靠它触发。
			// 曾经吞成空结果，于是断网时 while 循环空转——1 毫秒内刷几十条日志、
			// 把 CPU 吃满，而"重试退避"那两行永远不会执行。
			throw error;
		}
	}

	/**
	 * 读电脑端某个会话工作区里的文件。
	 *
	 * 手机端不复制会话，也就没有文件副本；预览卡片时按需回来取一次。
	 * `path` 是相对会话工作区根的路径，不是绝对路径。
	 *
	 * @param {string} sessionId 会话 id，决定用哪个工作区根。
	 * @param {string} path 相对工作区根的路径。
	 * @param {{offset?: number, limit?: number}} [range] 分片读；不传则整份。
	 * @param {AbortSignal} [signal] 取消信号。
	 * @returns {Promise<{ok: boolean, text?: string, workspaceRoot?: string}>} 文件内容。
	 */
	file(sessionId, path, range = {}, signal) {
		const body = { sessionId, path };
		if (typeof range.offset === 'number') body.offset = range.offset;
		if (typeof range.limit === 'number') body.limit = range.limit;
		return this.request('file', body, signal === undefined ? {} : { signal });
	}

	/**
	 * 读电脑端文件的**原始字节**，给产物预览用（图片 / PDF / Word 等）。
	 *
	 * 与 {@link file} 的分工：那条路走 `workspaceFiles.read`，只出文本；二进制
	 * 经它会按文本解码成乱码，所以产物必须走这条。电脑端按 base64 回传，
	 * 这里解回 `Uint8Array`，调用方拿到的就是核心 `readBytes` 的形状。
	 *
	 * @param {string} sessionId 会话 id，决定用哪个工作区根。
	 * @param {string} path 相对工作区根的路径。
	 * @param {{baseFile?: string, offset?: number, length?: number}} [options] 基点与分片。
	 * @param {AbortSignal} [signal] 取消信号。
	 * @returns {Promise<any>} 带 `data`（`Uint8Array`）的字节页。
	 */
	async bytes(sessionId, path, options = {}, signal) {
		const body = { sessionId, path };
		if (typeof options.baseFile === 'string' && options.baseFile !== '') body.baseFile = options.baseFile;
		if (typeof options.offset === 'number') body.offset = options.offset;
		if (typeof options.length === 'number') body.length = options.length;
		const page = await this.request('bytes', body, signal === undefined ? {} : { signal });
		return { ...page, data: decodeBase64(page?.data) };
	}

	/**
	 * 列电脑端某个工作区目录的直接子项。
	 *
	 * 文件树展开一级就问一次，不带游标、不带订阅。回的是纯 JSON，原样交回。
	 *
	 * @param {string} sessionId 会话 id，决定用哪个工作区根。
	 * @param {string} path 相对工作区根的路径；空串表示工作区根本身。
	 * @param {AbortSignal} [signal] 取消信号。
	 * @returns {Promise<any>} `{path, entries, truncated}`。
	 */
	async dir(sessionId, path, signal) {
		const body = { sessionId, path: typeof path === 'string' ? path : '' };
		return this.request('dir', body, signal === undefined ? {} : { signal });
	}

	/**
	 * 回答电脑端推来的提问。
	 *
	 * @param {string} askId 提问 id（来自 poll 的 asks）。
	 * @param {{id: string, selected: string[], custom?: string}[] | null} answers 每个问题一项；传 `null` 表示"本机答不了"。
	 * @param {AbortSignal} [signal] 取消信号。
	 * @returns {Promise<{ok: boolean, expired?: boolean}>} 服务端结果；`expired` 表示答晚了。
	 */
	async answer(askId, payload, signal) {
		// payload 为 null 表示"本机答不了"；否则原样带上（提问是 answers，审批是 outcome）。
		const body = payload === null ? { askId, decline: true } : { askId, ...payload };
		return this.request('answer', body, signal === undefined ? {} : { signal });
	}
}
