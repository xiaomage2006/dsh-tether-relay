/**
 * 端点层行为测试：真的起一个 http server，用 fetch 打进去。
 *
 * 为什么需要这一层：另外三套测试全在 mobile 代理层，`createDesktopServer`
 * 里的 `switch` 一行都没被覆盖过——`/bytes` 的 base64、`/dir` 的空串、
 * `/file` 的错误码映射，全是"改完看着对、跑起来 500"的高危区。
 *
 * 桩只做两件事：给出 `workspaceFiles`（真的读本目录下的临时文件），
 * 以及让 `sessionQuery.readSession` 回一个带 cwd 的 header。
 */

import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDesktopServer } from '../lib/server.js';
import { ENDPOINTS, PROTO_VERSION, ROUTE_PREFIX } from '../lib/proto.js';
import { WireClient, decodeBase64 } from '../lib/client.js';

let pass = 0;
let fail = 0;
const ok = (c, m) => {
	pass++;
	console.log('  OK  ' + m);
};
const ng = (m) => {
	fail++;
	console.log('  NG  ' + m);
};
const check = (c, m) => (c ? ok(c, m) : ng(m));

const TOKEN = 'test-token-0123456789abcdef';
const SESSION = 'session-00000000-0000-4000-8000-000000000001';

/* ---------- 真正的临时工作区 ---------- */
const root = mkdtempSync(join(tmpdir(), 'tether-endpoints-'));
mkdirSync(join(root, 'sub'), { recursive: true });
writeFileSync(join(root, 'hello.txt'), 'hello world\n');
/* 0x00 0x01 0xff —— 故意不是合法 UTF-8，用来证明 /bytes 不做文本解码 */
writeFileSync(join(root, 'blob.bin'), Buffer.from([0x00, 0x01, 0xff, 0xfe]));

/* ---------- 桩：workspaceFiles ---------- */
/**
 * 核心抛的是 `RemoteError`：带 `isDSHRemoteError` 标记和 `code`。
 * 桩必须照这个形状抛，否则测不到 `normalizeRemoteCode` 的状态码映射——
 * 抛普通 Error 只会得到 `internal` 500，跟真实行为对不上。
 */
function remoteError(code, message) {
	const error = new Error(message);
	Object.defineProperty(error, 'isDSHRemoteError', { value: true });
	error.code = code;
	return error;
}

const mapPath = (p) => (p === '' || p === '.' ? root : join(root, p.replaceAll('/', '\\')));

/** 记下端点交给核心的最后一个 path，用来证明空串被翻译成了 `.`。 */
const seen = { listPath: null };

const workspaceFiles = {
	async list(scope, path) {
		seen.listPath = path;
		const { readdirSync, statSync } = await import('node:fs');
		const dir = mapPath(path);
		let st;
		try {
			st = statSync(dir);
		} catch {
			throw remoteError('workspace-file/not-found', `no entry at "${path}"`);
		}
		if (!st.isDirectory()) {
			throw remoteError('workspace-file/not-directory', `"${path}" is a file`);
		}
		const names = readdirSync(dir).sort();
		const entries = names.map((name) => {
			const child = statSync(join(dir, name));
			return child.isDirectory() ? { name, type: 'directory' } : { name, type: 'file', size: child.size };
		});
		/*
		 * 核心回的是**相对 workspace 根**的路径，根本身是空串（`WorkspaceDirectoryListing.path`
		 * 的契约）。所以传 `.` 进去、回来必须是 `''`——桩要照这个形状，否则测不出
		 * 「`workspaceRoot` 已经有了，`path` 别再多给一份」这件事。
		 */
		return { path: path === '.' ? '' : path, entries, truncated: false };
	},
	async readBytes(scope, path, options) {
		const { readFileSync, statSync } = await import('node:fs');
		const full_path = mapPath(path);
		let stat;
		try {
			stat = statSync(full_path);
		} catch {
			throw remoteError('workspace-file/not-found', `no entry at "${path}"`);
		}
		if (!stat.isFile()) throw remoteError('workspace-file/not-regular-file', `"${path}" is a directory`);
		const range = options?.range;
		const limit = range?.length ?? stat.size;
		// 核心的 maxBytes 上限是 8 MB 级的配置值；这里用一个能触发 too-large 的假上限。
		if (limit > 1024) {
			throw remoteError('workspace-file/too-large', `${limit} bytes of "${path}" exceed the 1024 byte cap`);
		}
		const full = readFileSync(full_path);
		const offset = range?.offset ?? 0;
		const length = limit;
		const data = full.subarray(offset, offset + length);
		return {
			absolutePath: full_path,
			version: 'v1',
			bytes: full.length,
			offset,
			data,
			eof: offset + data.length >= full.length
		};
	},
	async read(scope, path, range) {
		const { readFileSync } = await import('node:fs');
		const text = readFileSync(mapPath(path), 'utf8');
		return { absolutePath: mapPath(path), version: 'v1', offset: range?.offset ?? 1, text, lines: 1, eof: true };
	}
};

const ctx = {
	workspaceFiles,
	sessionQuery: {
		readSession: async (id) => (id === SESSION ? { session: { sessionId: id, cwd: root }, events: [] } : undefined)
	},
	sandboxPolicy: { workspaceRoot: root },
	sessions: { get: () => undefined },
	sessionController: { list: async () => ({ items: [] }) },
	agents: { get: () => undefined }
};

const desktop = createDesktopServer(ctx, { token: TOKEN, port: 0, bind: '127.0.0.1' });
const origin = await desktop.listen();

/** 打一个端点。 */
async function call(endpoint, body, headers = {}) {
	const res = await fetch(origin + ROUTE_PREFIX + endpoint, {
		method: 'POST',
		headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json', ...headers },
		body: JSON.stringify(body)
	});
	const text = await res.text();
	let json = null;
	try {
		json = JSON.parse(text);
	} catch {
		/* 非 JSON 就留 null，由断言体现 */
	}
	return { status: res.status, json, text };
}

try {
	/* ---------- 1. 鉴权与协议头 ---------- */
	console.log('[1] 鉴权 / 版本 / 前缀');
	{
		const res = await fetch(origin + ROUTE_PREFIX + ENDPOINTS.health);
		const json = await res.json();
		check(res.status === 200 && json.version === PROTO_VERSION, 'health 免鉴权且 version=' + PROTO_VERSION);
	}
	{
		const res = await fetch(origin + ROUTE_PREFIX + ENDPOINTS.hello);
		check(res.status === 401, '不带 Bearer 一律 401（实际 ' + res.status + '）');
	}
	{
		const res = await fetch(origin + '/');
		check(res.status === 404, '根路径 404（实际 ' + res.status + '）');
	}
	{
		const res = await call(ENDPOINTS.hello, {});
		check(res.json?.role === 'desktop', 'hello 角色 = desktop');
	}

	/* ---------- 2. /dir ---------- */
	console.log('\n[2] /dir');
	{
		const res = await call(ENDPOINTS.dir, { sessionId: SESSION, path: '' });
		check(res.status === 200, '/dir 空串 = 工作区根，200（实际 ' + res.status + '）');
		/*
		 * 空串不能直接丢给核心：`dsh-api-workspace-files/src/index.ts:450` 的
		 * `inspect()` 见到 `path.length === 0` 就抛 `gateway/bad-request:
		 * path is required`（英文），端到端表现为侧边栏第一次展开 400。
		 * 端点层必须自己翻成 `.`。
		 */
		check(seen.listPath === '.', '空串被翻译成 "." 再交给核心（实际 ' + JSON.stringify(seen.listPath) + '）');
		check(res.json?.ok === true, 'ok=true');
		check(res.json?.path === '', 'path 回空串（实际 ' + JSON.stringify(res.json?.path) + '）');
		const names = (res.json?.entries ?? []).map((e) => e.name);
		check(names.includes('hello.txt') && names.includes('sub') && names.includes('blob.bin'), '列出了 3 个条目');
		check(res.json?.entries?.find((e) => e.name === 'sub')?.type === 'directory', 'sub 是 directory');
		check(res.json?.truncated === false, 'truncated=false');
		check(res.json?.workspaceRoot === root, '回带 workspaceRoot');
	}
	{
		const res = await call(ENDPOINTS.dir, { sessionId: SESSION, path: 'sub' });
		check(res.status === 200 && res.json?.path === 'sub', '/dir 子目录 path 原样回传');
	}
	{
		const res = await call(ENDPOINTS.dir, { sessionId: SESSION, path: 'hello.txt' });
		check(
			res.status === 404 && res.json?.code === 'not-found',
			'/dir 指向文件 → 404 not-found（not-directory 归一后，实际 ' + res.status + '/' + res.json?.code + '）'
		);
	}
	{
		const res = await call(ENDPOINTS.dir, { sessionId: SESSION, path: 'nope' });
		check(res.status === 404 && res.json?.code === 'not-found', '/dir 不存在的子目录 → 404（实际 ' + res.status + '）');
	}
	{
		const res = await call(ENDPOINTS.dir, { sessionId: SESSION });
		check(res.status === 400 && res.json?.code === 'bad-request', '缺 path 键 → 400 bad-request（实际 ' + res.status + '）');
	}
	{
		const res = await call(ENDPOINTS.dir, { path: '' });
		check(res.status === 400, '缺 sessionId → 400（实际 ' + res.status + '）');
	}

	/* ---------- 3. /bytes ---------- */
	console.log('\n[3] /bytes');
	{
		const res = await call(ENDPOINTS.bytes, { sessionId: SESSION, path: 'hello.txt' });
		check(res.status === 200, '读文本文件 200（实际 ' + res.status + '）');
		check(res.json?.encoding === 'base64', "encoding='base64'");
		const decoded = Buffer.from(res.json?.data ?? '', 'base64').toString('utf8');
		check(decoded === 'hello world\n', 'base64 解回原文（实际 ' + JSON.stringify(decoded) + '）');
		check(res.json?.offset === 0, 'offset=0');
		check(res.json?.eof === true, 'eof=true');
		check(typeof res.json?.bytes === 'number' && res.json.bytes === 12, 'bytes=12（实际 ' + res.json?.bytes + '）');
	}
	{
		const res = await call(ENDPOINTS.bytes, { sessionId: SESSION, path: 'blob.bin' });
		const bytes = [...Buffer.from(res.json?.data ?? '', 'base64')];
		check(res.status === 200, '二进制文件照样 200（不做文本解码）');
		check(bytes.join(',') === '0,1,255,254', '字节逐个对上（实际 ' + bytes.join(',') + '）');
	}
	{
		const res = await call(ENDPOINTS.bytes, {
			sessionId: SESSION,
			path: 'hello.txt',
			offset: 6,
			length: 5
		});
		const decoded = Buffer.from(res.json?.data ?? '', 'base64').toString('utf8');
		check(decoded === 'world', 'range 生效：offset=6 length=5 → "world"（实际 ' + JSON.stringify(decoded) + '）');
		check(res.json?.offset === 6, '回带的 offset=6');
		// 6+5=11 < 12（"hello world\n"），这窗口没吃到最后一个换行，所以 eof 必须是 false。
		check(res.json?.eof === false, '窗口没吃到文件尾 → eof=false');
	}
	{
		const res = await call(ENDPOINTS.bytes, {
			sessionId: SESSION,
			path: 'hello.txt',
			offset: 11,
			length: 1
		});
		const decoded = Buffer.from(res.json?.data ?? '', 'base64').toString('utf8');
		check(decoded === '\n', 'offset=11 取到最后一个换行（实际 ' + JSON.stringify(decoded) + '）');
		check(res.json?.eof === true, '11+1=12 到文件尾 → eof=true');
	}
	{
		const res = await call(ENDPOINTS.bytes, {
			sessionId: SESSION,
			path: 'hello.txt',
			offset: 0,
			length: 4
		});
		check(res.json?.eof === false, '开头窗口 → eof=false');
	}
	{
		const res = await call(ENDPOINTS.bytes, { sessionId: SESSION });
		check(res.status === 400, '缺 path → 400（实际 ' + res.status + '）');
	}
	{
		const res = await call(ENDPOINTS.bytes, { sessionId: SESSION, path: 'nope.bin' });
		check(res.status === 404 && res.json?.code === 'not-found', '/bytes 文件不存在 → 404（实际 ' + res.status + '）');
	}
	{
		const res = await call(ENDPOINTS.bytes, { sessionId: SESSION, path: 'sub' });
		check(res.status === 404, '/bytes 指向目录 → 404 not-regular-file（实际 ' + res.status + '）');
	}
	{
		// 桩把上限设成 1024 B；hello.txt 只有 12 B，用 length 主动撞上限。
		const res = await call(ENDPOINTS.bytes, { sessionId: SESSION, path: 'hello.txt', length: 4096 });
		check(res.status === 413 && res.json?.code === 'too-large', '超上限 → 413 too-large（实际 ' + res.status + '）');
	}

	/* ---------- 4. /file 与 /bytes 的 range 键名不能混 ---------- */
	console.log('\n[4] /file 用 limit，/bytes 用 length');
	{
		const res = await call(ENDPOINTS.file, { sessionId: SESSION, path: 'hello.txt', offset: 1, limit: 1 });
		check(res.status === 200 && res.text !== undefined, '/file 200');
	}
	{
		const res = await call(ENDPOINTS.bytes, { sessionId: SESSION, path: 'hello.txt', offset: 0, limit: 1 });
		const decoded = Buffer.from(res.json?.data ?? '', 'base64').toString('utf8');
		check(decoded === 'hello world\n', '/bytes 不认 limit，整份返回（漏传 length 不静默截断）');
	}

	/* ---------- 5. 未知会话 / 未知端点 ---------- */
	console.log('\n[5] 错误分流');
	{
		const res = await call(ENDPOINTS.dir, { sessionId: 'session-ffffffff-ffff-4fff-8fff-ffffffffffff', path: '' });
		check(res.status === 200, '查不到 header 时回落到 sandboxPolicy.workspaceRoot（实际 ' + res.status + '）');
	}
	{
		const res = await call('/nope', {});
		check(res.status === 404 && res.json?.code === 'not-found', '未知端点 404 not-found（实际 ' + res.status + '）');
	}
	{
		const res = await call(ENDPOINTS.dir, { sessionId: '../../etc', path: '' });
		check(res.status === 400, '非法 sessionId 被 isId 挡在 400（实际 ' + res.status + '）');
	}

	/* ---------- 6. 没有 workspaceFiles 服务 ---------- */	console.log('\n[6] 核心缺服务时回 unsupported');
	{
		const bare = createDesktopServer({ ...ctx, workspaceFiles: undefined }, { token: TOKEN, port: 0 });
		const bareOrigin = await bare.listen();
		try {
			const res = await fetch(bareOrigin + ROUTE_PREFIX + ENDPOINTS.bytes, {
				method: 'POST',
				headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
				body: JSON.stringify({ sessionId: SESSION, path: 'hello.txt' })
			});
			const json = await res.json();
			check(res.status === 501 && json.code === 'unsupported', 'workspaceFiles 缺失 → 501 unsupported（实际 ' + res.status + '）');
		} finally {
			await bare.close();
		}
	}
	/* ---------- 7. 真客户端回环：WireClient ↔ 真服务 ---------- */
	console.log('\n[7] WireClient 回环（客户端解码这一半也得测）');
	{
		const wire = new WireClient({ origin, token: TOKEN });

		const hello = await wire.hello();
		check(hello?.role === 'desktop', 'WireClient.hello 拿到 desktop');

		const listing = await wire.dir(SESSION, '');
		check(listing?.entries?.length === 3, 'WireClient.dir 空串 → 3 个条目');
		check(Array.isArray(listing?.entries), 'entries 是数组');

		const nested = await wire.dir(SESSION, 'sub');
		check(nested?.path === 'sub', 'WireClient.dir 子目录 path 正确');

		/* 不传 path 时客户端应该兜成空串，而不是把 undefined 发上去 */
		const dflt = await wire.dir(SESSION, undefined);
		check(dflt?.path === '', 'WireClient.dir 缺 path 时兜成空串（走工作区根）');

		const textPage = await wire.bytes(SESSION, 'hello.txt');
		check(textPage?.data instanceof Uint8Array, 'bytes 回 Uint8Array（不是 base64 字符串）');
		check(Buffer.from(textPage.data).toString('utf8') === 'hello world\n', 'bytes 解码后是原文');
		check(textPage?.encoding === 'base64', '线上仍是 base64（协议标记没被客户端抹掉）');

		const blob = await wire.bytes(SESSION, 'blob.bin');
		check([...blob.data].join(',') === '0,1,255,254', 'bytes 二进制逐字节对上');

		const window = await wire.bytes(SESSION, 'hello.txt', { offset: 6, length: 5 });
		check(Buffer.from(window.data).toString('utf8') === 'world', 'bytes 支持分片');

		/* 文本端点走另一条路，形状不一样：回的是 text 不是 data */
		const asText = await wire.file(SESSION, 'hello.txt');
		check(typeof asText?.text === 'string', 'file 回 text 字段');
		check(asText?.data === undefined, 'file 不回 data（两条路不能混）');

		/* 列表端点在这里顺带确认一次：lean 关闭时也仍可用 */
		const listed = await wire.list();
		check(listed !== undefined, 'list 在真服务上不挂');
	}
	/* ---------- 8. base64 三层回退 ---------- */
	console.log('\n[8] decodeBase64 的三层回退（鸿蒙侧没有 Buffer）');
	{
		/* "hello world\n" 的 base64；每层都必须解出同一串字节 */
		const B64 = 'aGVsbG8gd29ybGQK';
		const want = '0,1,255,254';

		const viaBuffer = decodeBase64(B64);
		check(Buffer.from(viaBuffer).toString('utf8') === 'hello world\n', '① Buffer 路径');

		/* 临时抽掉 Buffer，逼它走 atob */
		const realBuffer = globalThis.Buffer;
		const realAtob = globalThis.atob;
		try {
			globalThis.Buffer = undefined;
			const viaAtob = decodeBase64(B64);
			check(viaAtob instanceof Uint8Array, '② atob 路径回 Uint8Array');
			check(
				String.fromCharCode(...viaAtob) === 'hello world\n',
				'② atob 路径解出原文'
			);

			/* 连 atob 也抽掉，逼它走手写地板 */
			globalThis.atob = undefined;
			const viaManual = decodeBase64(B64);
			check(String.fromCharCode(...viaManual) === 'hello world\n', '③ 手写路径解出原文');

			/* 手写那层最容易在非 4 的倍数上错位，用带填充的二进制验一遍 */
			const manualBin = decodeBase64('AAH//g==');
			check([...manualBin].join(',') === want, '③ 手写路径二进制逐字节对上（带 == 填充）');

			/* 没有填充的也要对 */
			const noPad = decodeBase64('AAH//g');
			check([...noPad].join(',') === want, '③ 手写路径容忍缺填充');

			/* 空值与非字符串不许抛 */
			check(decodeBase64('').length === 0, '空串回空字节');
			check(decodeBase64(undefined).length === 0, 'undefined 回空字节');
			check(decodeBase64(null).length === 0, 'null 回空字节');
		} finally {
			globalThis.Buffer = realBuffer;
			globalThis.atob = realAtob;
		}

		/* 恢复后必须还在 */
		check(typeof globalThis.Buffer === 'function', 'Buffer 已复原');
	}
} finally {
	await desktop.close();
	rmSync(root, { recursive: true, force: true });
}

console.log('\n通过 ' + pass + ' / 失败 ' + fail);
process.exit(fail === 0 ? 0 : 1);
