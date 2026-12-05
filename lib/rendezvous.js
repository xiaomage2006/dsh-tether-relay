/**
 * rendezvous 客户端：解决「快速隧道域名每次都会变」这件事。
 *
 * 隧道地址本身是不可预测的随机串，手机不能把它写死。这里让电脑把「我现在的地址」
 * 登记到一台固定的中转服务器上，手机每次只问中转要地址——地址怎么变，手机都不用管。
 *
 * 中转只保存 `设备 → 地址` 的映射，**不经过任何消息内容**。
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { STATE_DIR, wireLog } from './log.js';

/** 请求超时。中转不可达时不该把插件卡住。 */
const TIMEOUT_MS = 10_000;

/**
 * 读本机身份，没有就生成一个。
 *
 * `deviceId` 必须稳定：它是中转上那条记录的键，换了就等于换了一台设备。
 *
 * @returns {{deviceId: string, deviceToken?: string, pairCode?: string}} 身份。
 */
export function loadIdentity() {
	const path = join(STATE_DIR, 'device.json');
	try {
		const parsed = JSON.parse(readFileSync(path, 'utf8'));
		if (typeof parsed?.deviceId === 'string' && parsed.deviceId.length > 0) return parsed;
	} catch {
		/* 首次运行或文件损坏，落到生成分支 */
	}
	const deviceId = `dev-${randomId()}`;
	const identity = { deviceId };
	saveIdentity(identity);
	return identity;
}

/**
 * 写回身份。
 * @param {any} identity 身份对象。
 * @returns {void}
 */
export function saveIdentity(identity) {
	try {
		mkdirSync(STATE_DIR, { recursive: true });
		writeFileSync(join(STATE_DIR, 'device.json'), JSON.stringify(identity, null, '\t'), {
			encoding: 'utf8',
			mode: 0o600
		});
	} catch (error) {
		wireLog(`[rendezvous] 保存身份失败: ${error?.message ?? error}`);
	}
}

/**
 * 生成随机 id。
 * @returns {string} 十六进制串。
 */
function randomId() {
	const bytes = new Uint8Array(16);
	globalThis.crypto.getRandomValues(bytes);
	return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * 生成一个 6 位配对码。
 *
 * 排除了容易看错的字符（0/O、1/I/L），因为用户要手输或照着念。
 *
 * @returns {string} 配对码。
 */
export function makePairCode() {
	const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
	const bytes = new Uint8Array(6);
	globalThis.crypto.getRandomValues(bytes);
	return [...bytes].map((byte) => alphabet[byte % alphabet.length]).join('');
}

/**
 * 调一次中转。
 * @param {string} base 中转根地址。
 * @param {string} path 端点。
 * @param {any} body 请求体。
 * @returns {Promise<any>} 响应体。
 */
async function call(base, path, body) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
	try {
		const response = await fetch(`${base.replace(/\/+$/, '')}${path}`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body ?? {}),
			signal: controller.signal
		});
		const text = await response.text();
		const parsed = text === '' ? {} : JSON.parse(text);
		if (parsed.ok === false) throw new Error(`${parsed.code ?? 'failed'}: ${parsed.message ?? ''}`);
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		return parsed;
	} finally {
		clearTimeout(timer);
	}
}

/**
 * 电脑端：把当前隧道地址登记上去。
 *
 * @param {string} base 中转根地址。
 * @param {{deviceId: string, deviceToken?: string, url: string, pairCode?: string}} input 登记内容。
 * @returns {Promise<{pairCode?: string, deviceToken?: string}>} 首次登记会返回配对码与设备令牌。
 */
export async function publish(base, input) {
	if (input.deviceToken === undefined) {
		const result = await call(base, '/register', {
			deviceId: input.deviceId,
			deviceToken: input.deviceToken,
			reset: input.reset === true,
			url: input.url,
			accessToken: input.accessToken,
			pairCode: input.pairCode,
			label: '电脑'
		});
		return { pairCode: result.pairCode, deviceToken: result.deviceToken };
	}
	await call(base, '/renew', {
		deviceId: input.deviceId,
		deviceToken: input.deviceToken,
		url: input.url,
		accessToken: input.accessToken
	});
	return {};
}

/**
 * 手机端：用配对码或设备凭据换取当前地址。
 *
 * @param {string} base 中转根地址。
 * @param {{deviceId?: string, deviceToken?: string, pairCode?: string}} query 查询条件。
 * @returns {Promise<{deviceId: string, deviceToken: string, url: string}>} 解析结果。
 */
export function resolve(base, query) {
	return call(base, '/resolve', query);
}

/**
 * 心跳，让中转知道这台设备还在线。
 *
 * 当前中转已下线，运行时改走 `publish`（见 `runtime.js` 的心跳定时器）。
 * 保留这个导出是因为它对自建中转仍然是正确的接口，删掉会让自建的人少一条路。
 *
 * @param {string} base 中转根地址。
 * @param {{deviceId: string, deviceToken: string}} identity 身份。
 * @returns {Promise<void>} 完成。
 */
export async function heartbeat(base, identity) {
	await call(base, '/heartbeat', identity);
}

/**
 * 默认发现消息板。
 *
 * 隧道域名每次重建都会变，手机不能把它写死。原来的办法是经中转换取地址，
 * 但中转已经下线，配对码通道是死的。所以另开一条只读通道：电脑往一个固定
 * 的 ntfy 主题里 POST 当前地址，手机来读最新那条。
 *
 * 主题名不是密钥——它只是个不容易撞名的频道。**令牌绝不走这条路**：
 * 地址公开最多让人知道你在哪，令牌公开就等于把电脑交出去。
 */
export const DEFAULT_DISCOVERY_BOARD = 'https://ntfy.sh';

/** 默认消息板主题。留空表示不自动外发，双端必须显式配置同一个值。 */
export const DEFAULT_DISCOVERY_TOPIC = '';

/**
 * 从消息板上取候选地址，新到旧。
 *
 * 板上不只有地址：电脑自检失败时会留一行 `desktop-selfcheck-failed:...`，
 * 历史里也可能有已经死掉的域名。所以这里只做「筛出像地址的行」，
 * 探活交给调用方——一条发出去但没通的消息会一直在板上，不能当它是活的。
 *
 * @param {string} board 消息板根地址。
 * @param {string} topic 主题名。
 * @param {number} [limit] 最多返回几条候选。
 * @returns {Promise<string[]>} 候选地址，新到旧；一条都没有时返回空数组。
 */
export async function discoverOrigins(board, topic, limit = 5) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    // `since=all` 而不是增量：手机可能离线几小时，回来时要能一次看到
    // 这期间换过的所有地址，逐条探活。只要最新一条的话，遇到一次
    // 「隧道起来了但没发成功」就永远追不上。
    const url = `${board.replace(/\/+$/, '')}/${encodeURIComponent(topic)}/json?poll=1&since=all`;
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`消息板 HTTP ${response.status}`);
    const text = await response.text();
    // ntfy 回的是 NDJSON：一行一个 JSON 对象，不是数组。
    const origins = [];
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        // 坏行直接跳过：板上混进什么都有可能，不该让整次发现失败。
        continue;
      }
      // 只认真正的消息。`open`（订阅建立）、`keepalive` 等事件没有 message。
      if (parsed?.event !== 'message') continue;
      const message = typeof parsed.message === 'string' ? parsed.message.trim() : '';
      if (!/^https?:\/\//i.test(message)) continue;
      if (!origins.includes(message)) origins.push(message);
    }
    // 板上是按时间正序返回的，取最后几条才是最新的。
    return origins.slice(-limit).reverse();
  } finally {
    clearTimeout(timer);
  }
}

