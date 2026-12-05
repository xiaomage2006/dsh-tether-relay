/**
 * dsh-tether-relay 协议层。
 *
 * 设计原则：**线上只跑 JSON**，不做自定义二进制格式。
 * 这样任何一次故障都能用 `curl` 复现，不需要先写一个解码器。
 *
 * 版本协商放在 `hello`：两端协议不一致时**明确拒绝**，而不是"尽力兼容"——
 * 远程链路里最贵的错误是把不兼容当成网络问题，让人去查隧道。
 */

/**
 * 协议版本。任何不兼容的帧结构变化都必须在这里 +1。
 *
 * 2：路径前缀由 `/dsh-wire` 改为 `/dsh-tether-relay`，属于不兼容变更。
 */
export const PROTO_VERSION = 2;

/** 所有端点共用的路径前缀。 */
export const ROUTE_PREFIX = '/dsh-tether-relay';

/** 端点表。客户端与服务端共用同一份，避免两边各写一遍字符串。 */
export const ENDPOINTS = {
	hello: '/hello',
	list: '/list',
	read: '/read',
	poll: '/poll',
	prompt: '/prompt',
	/**
	 * 建会话：平板在「电脑 / 某文件夹」里点「新会话」时，把这条会话
	 * **当场**同步到电脑上。
	 *
	 * 为什么不能只靠 `prompt` 里的懒建：那条路径要等用户先说出第一句话，
	 * 而用户的诉求是"新建完就应该在电脑上看见"。会话在电脑上不存在，
	 * 电脑端侧边栏（按工作区分组渲染）里就什么都没有。
	 *
	 * 纯增量端点：老客户端不会调它，行为与以前完全一致。
	 */
	create: '/create',
	answer: '/answer',
	health: '/health',
	/**
	 * 读电脑端的真实文件内容。
	 *
	 * 手机端只显示会话，文件本身都在电脑上；预览一张文件卡片必须回到这里取，
	 * 不能在手机侧另存一份（和「不复制对话」是同一个原则）。
	 */
	file: '/file',
	/**
	 * 读电脑端文件的**原始字节**。
	 *
	 * `/file` 只回文本（`text` / `lines`），图片、PDF、Word 这类产物经它读会把
	 * 二进制当文本解码，全是乱码。产物预览要的是字节本身，故单独一个端点：
	 * 电脑端按 base64 编码回传（JSON 扛不住 `Uint8Array`），平板端解码还原。
	 */
	bytes: '/bytes',
	/**
	 * 列电脑端某个工作区目录的直接子项。
	 *
	 * 和 `/file` 的区别是"问有哪些"，不是"读内容"：侧边栏文件树全靠它展开。
	 * 回的是纯 JSON（`path` / `entries` / `truncated`），没有字节，不必编码。
	 *
	 * 名字刻意叫 `dir` 而不是 `list`：`list` 已经被上面的会话列表占用，
	 * 重复键会静默覆盖它——那正好会让电脑端会话整个消失。
	 */
	dir: '/dir',
	/**
	 * 分页读会话历史。
	 *
	 * 大会话（实测 17142 条事件 / 58 MB）用 `/read` 一次取全量会超过手机端
	 * 15 秒超时，永远打不开。这里只回一个窗口，往上翻时按 beforeSeq 继续拉。
	 */
	page: '/page',
	/**
	 * 电脑端已登记的工作区表（含每个工作区的目录与会话）。
	 *
	 * 平板要在「电脑上已有的目录」里新建会话，就必须先知道这些目录；
	 * `/list` 只回会话、不带目录，所以单独走这个只读端点。
	 */
	diagWorkspaces: '/diag/workspaces'
};

/** 长轮询最长挂起时间。留出余量避开中间层（含 Cloudflare）的空闲超时。 */
export const POLL_HOLD_MS = 25_000;

/** 客户端收到空批后的重连间隔。 */
export const POLL_IDLE_MS = 300;

/** 断线重连退避：从 1 秒起翻倍，封顶 15 秒。 */
export const RETRY_MIN_MS = 1_000;
export const RETRY_MAX_MS = 15_000;

/**
 * 协议错误。带稳定的 `code`，客户端按 code 分流，不靠消息文本匹配。
 */
export class WireError extends Error {
	constructor(code, message, details) {
		super(message);
		this.name = 'WireError';
		this.code = code;
		this.details = details;
	}
}

/**
 * 把一次失败包成线上错误体。
 * @param {unknown} error 任意抛出物。
 * @returns {{ok: false, code: string, message: string}} 可 JSON 化的错误体。
 */
export function toErrorBody(error) {
	if (error instanceof WireError) {
		return { ok: false, code: error.code, message: error.message };
	}
	// 核心服务抛的是 RemoteError（`isDSHRemoteError` 标记 + `code`），不是
	// 我们自己的 WireError。原来一律兜成 `internal`，于是"文件不存在"和
	// "服务炸了"在线上长得一模一样，平板没法区分该重试还是该提示用户。
	// 这里按核心自己的 code 归一，别丢信息。
	const remote = normalizeRemoteCode(error);
	if (remote !== null) {
		return { ok: false, code: remote.code, message: remote.message };
	}
	const message = error instanceof Error ? error.message : String(error);
	return { ok: false, code: 'internal', message };
}

/**
 * 把核心 RemoteError 的 code 归一成本协议的错误码。
 *
 * @param {unknown} error 任意抛出物。
 * @returns {{code: string, message: string} | null} 认不出就是 null。
 */
export function normalizeRemoteCode(error) {
	if (typeof error !== 'object' || error === null) return null;
	if (Reflect.get(error, 'isDSHRemoteError') !== true) return null;
	const raw = Reflect.get(error, 'code');
	if (typeof raw !== 'string' || raw === '') return null;
	const message = typeof error.message === 'string' ? error.message : raw;
	if (raw === 'workspace-file/not-found' || raw === 'workspace-file/outside-workspace') {
		return { code: 'not-found', message };
	}
	if (raw === 'workspace-file/not-regular-file' || raw === 'workspace-file/not-directory') {
		return { code: 'not-found', message };
	}
	if (raw === 'workspace-file/too-large') return { code: 'too-large', message };
	if (raw === 'gateway/bad-request') return { code: 'bad-request', message };
	return null;
}

/**
 * 错误码对应的 HTTP 状态。协议层给平板分流用，不靠消息文本。
 *
 * @param {string} code 归一后的错误码。
 * @returns {number} HTTP 状态码。
 */
export function statusOfCode(code) {
	if (code === 'not-found') return 404;
	if (code === 'bad-request') return 400;
	if (code === 'too-large') return 413;
	if (code === 'unsupported') return 501;
	return 500;
}

/**
 * 读满一个请求体并解析为 JSON。
 *
 * 有上限：远程链路暴露在公网，不设上限等于把内存交给对面。
 *
 * @param {import('node:http').IncomingMessage} req 请求。
 * @param {number} [limit] 字节上限。
 * @returns {Promise<any>} 解析后的对象；空体返回 `{}`。
 */
export function readJsonBody(req, limit = 4 * 1024 * 1024) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let size = 0;
		req.on('data', (chunk) => {
			size += chunk.length;
			if (size > limit) {
				reject(new WireError('body-too-large', `请求体超过 ${limit} 字节`));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on('end', () => {
			const raw = Buffer.concat(chunks).toString('utf8');
			if (raw.trim() === '') {
				resolve({});
				return;
			}
			try {
				resolve(JSON.parse(raw));
			} catch (error) {
				reject(new WireError('bad-json', `请求体不是合法 JSON：${error.message}`));
			}
		});
		req.on('error', reject);
	});
}

/**
 * 写一个 JSON 响应。
 * @param {import('node:http').ServerResponse} res 响应。
 * @param {number} status HTTP 状态码。
 * @param {unknown} body 响应体。
 */
export function writeJson(res, status, body) {
	const payload = Buffer.from(JSON.stringify(body), 'utf8');
	res.writeHead(status, {
		'content-type': 'application/json; charset=utf-8',
		'content-length': String(payload.length),
		// 远程面板可能被任何来源打开，这里不放行跨域凭据。
		'cache-control': 'no-store'
	});
	res.end(payload);
}

/**
 * 判断一个值是不是合法 id。
 *
 * 不只查非空：`sessionId` 会被电脑端当成会话目录名的一部分，`"bad id"` 这种
 * 值能一路建出会话、在磁盘上留下怪名字。所以这里拦住所有会破坏路径的字符。
 *
 * 刻意**不**收窄到 UUID 形状：真实 id 有 `session-<uuid>` / `wire-<hex>` /
 * `ask-<...>` 等多种前缀，按格式校验会把它们全部判错。
 *
 * @param {unknown} value 待测值。
 * @returns {boolean} 是否合法 id。
 */
export function isId(value) {
	if (typeof value !== 'string' || value.length === 0 || value.length > 200) return false;
	if (/[\s\u0000-\u001f\u007f/\\:*?"<>|]/.test(value)) return false;
	return value !== '.' && value !== '..';
}
