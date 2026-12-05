/**
 * `files.list` 转发到电脑端时的**路径折算**回归测试。
 *
 * 针对的缺陷：侧边栏文件树展开任何远程目录都报
 *   「读取失败：未知端点 /dir」   ← 电脑端没装 /dir
 * 以及装好 /dir 之后的第二个缺陷：
 *   「读取失败：path is required」/「no entry at "/data/..."」
 *
 * 第二个缺陷的根因是**两端对 `path` 的理解不同**：
 *   1. 上游 `face.ts` L110 把**平板上的绝对路径**原样交下来：根是 scope 的
 *      workspaceRoot，子目录是 `根/子目录`（`childPath` 拼的）。
 *   2. 电脑端只认**相对工作区根**的路径。收到 POSIX 绝对路径会回
 *      `no entry at "/data/..."`。
 *   3. 电脑端还把**空串**当成「没给 path」直接回 400 `path is required`，
 *      而空串正是侧边栏第一次展开传的值 —— 于是第一次展开必挂。
 *
 * scope 的根有两种真实形态（见 `scopeRootOf`）：
 *   - 占位工作区已建好 → 平板上的占位目录 `/data/.../workspaces/<id>`
 *   - 占位还没建出来   → 直接退回电脑端 cwd，如 `C:\Users\<用户名>\...`
 * 两种都必须能正确折算，这里分别覆盖。
 */
import { installMobileProxy } from '../lib/mobile.js';
import { createAskQueue } from '../lib/ask-queue.js';

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  OK  ' + m); } else { fail++; console.log('  NG  ' + m); } };

const REMOTE = 'r1';
const LOCAL = 'l1';
const DESKTOP_CWD = 'C:\\Users\\example\\Documents\\dsh-workspace';
const items = [{ sessionId: REMOTE, cwd: DESKTOP_CWD, blank: false }];

/** 平板上的占位工作区（占位建好时 `scopeRootOf` 返回的正是它）。 */
const PLACEHOLDER = '/data/storage/el2/base/haps/<包名>/files/dsh/home/profiles/ondevice/remote-workspaces/default-workspace';

const wire = {
	ready: true,
	request: async (action, body) => {
		if (action === 'list') {
			if (body?.lean) return { sessions: { items: items.map(r => ({ ...r })) }, archivedSessionIds: [] };
			return { sessions: { items }, archivedSessionIds: [] };
		}
		return {};
	},
	read: async (sessionId) => {
		if (sessionId !== REMOTE) {
			const error = new Error(`找不到会话 ${sessionId}`);
			error.code = 'not-found';
			throw error;
		}
		return { header: { id: REMOTE, cwd: DESKTOP_CWD }, events: [], cursor: -1 };
	},
	list: async () => items
};

/** 每次 `wire.dir` 收到的路径都记下来，这是本测试的被测对象。 */
let dirCalls = [];
/**
 * 电脑端的 /dir 行为**按线上实测**建模：
 * 空串 → 400 `path is required`；`.` → 根；相对路径 → 子目录；
 * POSIX 绝对路径 → 404 `no entry at ...`。
 */
wire.dir = async (sessionId, path) => {
	dirCalls.push({ sessionId, path });
	if (path === '') {
		const error = new Error('path is required');
		error.code = 'bad-request';
		throw error;
	}
	if (path.startsWith('/')) {
		const error = new Error(`no entry at "${path}"`);
		error.code = 'not-found';
		throw error;
	}
	const entries = path === '.'
		? [{ name: 'dist', type: 'directory' }, { name: 'AGENTS.md', type: 'file', size: 13258 }]
		: [{ name: 'dsh-tether-relay-0.1.0.tar.gz', type: 'file', size: 147770 }];
	// 与电脑端一致：回的 `path` 是**相对**形态，根是空串。
	return { ok: true, path: path === '.' ? '' : path, entries, truncated: false };
};

/** 每次 `wire.bytes` 收到的路径也记下来（产物预览走这条）。 */
let bytesCalls = [];
/** 电脑端 `/bytes` 同样只认相对路径（已线上实测）。 */
wire.bytes = async (sessionId, path, options) => {
	bytesCalls.push({ sessionId, path, options });
	if (path.startsWith('/')) {
		const error = new Error(`no entry at "${path}"`);
		error.code = 'not-found';
		throw error;
	}
	return { absolutePath: path, version: 1, size: 13258, offset: 0, eof: true, data: new Uint8Array([1, 2, 3]) };
};

let localListCalls = [];
const workspaceFiles = {
	list: async (scope, path) => {
		localListCalls.push({ scope, path });
		return { path, entries: [{ name: 'local-only.txt', type: 'file' }], truncated: false };
	},
	read: async () => {
		const error = new Error('ENOENT');
		error.code = 'ENOENT';
		throw error;
	},
	readBytes: async (scope, path, options) => {
		localBytesCalls.push({ scope, path, options });
		const error = new Error(`ENOENT: no such file or directory, open '${path}'`);
		error.code = 'ENOENT';
		throw error;
	}
};
let localBytesCalls = [];

let configuredResolver = null;
const typert = {
	lookups: {
		configure: (key, resolver) => {
			if (key === 'workspaceFileScope') configuredResolver = resolver;
			return () => { configuredResolver = null; };
		}
	}
};

const restores = [];
const ctx = {
	sessions: { get: () => undefined },
	sandboxPolicy: { workspaceRoot: '/tmp' },
	workspaceFiles,
	typert,
	inject: (services, fn) => {
		const scoped = { typert };
		scoped.effect = (factory) => { const dispose = factory(); restores.push(dispose); return dispose; };
		fn(scoped);
	},
	sessionController: undefined,
	sessionQuery: undefined,
	workspaceController: undefined
};

const proxy = installMobileProxy(ctx, wire, createAskQueue(), () => {});
await proxy.refreshNow();
await new Promise(r => setTimeout(r, 400));

const filesListPatched = workspaceFiles.list;

/** 取真实的 scope（`scopeRootOf` 的返回值）。 */
async function realScope() {
	if (configuredResolver === null) throw new Error('resolver 没注册上');
	const scope = await configuredResolver(REMOTE);
	if (scope === undefined) throw new Error('远程会话的 scope 解析失败');
	return scope;
}

/** 用指定根构造 scope，专门覆盖两种真实形态。 */
function scopeWithRoot(root) {
	return { sessionId: REMOTE, workspaceRoot: root };
}

console.log('\n[1] 空串（侧边栏第一次展开）必须折算成 "."，不能原样发');
{
	dirCalls = [];
	const level = await filesListPatched(scopeWithRoot(DESKTOP_CWD), '', undefined);
	ok(dirCalls.length === 1, `只发一次 /dir（实际 ${dirCalls.length}）`);
	ok(dirCalls[0]?.path === '.', `空串折算成 "."（实际 ${JSON.stringify(dirCalls[0]?.path)}）`);
	ok(level?.entries?.length === 2, `拿到根目录两项（实际 ${level?.entries?.length}）`);
	ok(level?.path === '', `回的 path 是空串，与核心 WorkspaceDirectoryListing 一致（实际 ${JSON.stringify(level?.path)}）`);
}

console.log('\n[2] 根 = 电脑 cwd（占位还没建出来时的真实形态）：剥前缀');
{
	dirCalls = [];
	await filesListPatched(scopeWithRoot(DESKTOP_CWD), DESKTOP_CWD, undefined);
	ok(dirCalls[0]?.path === '.', `${DESKTOP_CWD} → "."（实际 ${JSON.stringify(dirCalls[0]?.path)}）`);

	dirCalls = [];
	await filesListPatched(scopeWithRoot(DESKTOP_CWD), `${DESKTOP_CWD}\\dist`, undefined);
	ok(dirCalls[0]?.path === 'dist', `cwd\\dist → "dist"（实际 ${JSON.stringify(dirCalls[0]?.path)}）`);

	dirCalls = [];
	await filesListPatched(scopeWithRoot(DESKTOP_CWD), `${DESKTOP_CWD}/dist`, undefined);
	ok(dirCalls[0]?.path === 'dist', `cwd/dist（正斜杠）→ "dist"（实际 ${JSON.stringify(dirCalls[0]?.path)}）`);
}

console.log('\n[3] 根 = 平板占位目录（占位已建好时的真实形态）：剥前缀');
{
	dirCalls = [];
	await filesListPatched(scopeWithRoot(PLACEHOLDER), PLACEHOLDER, undefined);
	ok(dirCalls[0]?.path === '.', `PLACEHOLDER → "."（实际 ${JSON.stringify(dirCalls[0]?.path)}）`);

	dirCalls = [];
	await filesListPatched(scopeWithRoot(PLACEHOLDER), `${PLACEHOLDER}/dist`, undefined);
	ok(dirCalls[0]?.path === 'dist', `PLACEHOLDER/dist → "dist"（实际 ${JSON.stringify(dirCalls[0]?.path)}）`);

	dirCalls = [];
	await filesListPatched(scopeWithRoot(PLACEHOLDER), `${PLACEHOLDER}/a/b`, undefined);
	ok(dirCalls[0]?.path === 'a/b', `PLACEHOLDER/a/b → "a/b"（实际 ${JSON.stringify(dirCalls[0]?.path)}）`);
}

console.log('\n[4] 尾斜杠要吃掉，不能产生空段或漏剥');
{
	dirCalls = [];
	await filesListPatched(scopeWithRoot(PLACEHOLDER), `${PLACEHOLDER}/dist/`, undefined);
	ok(dirCalls[0]?.path === 'dist', `PLACEHOLDER/dist/ → "dist"（实际 ${JSON.stringify(dirCalls[0]?.path)}）`);

	dirCalls = [];
	await filesListPatched(scopeWithRoot(PLACEHOLDER), `${PLACEHOLDER}/`, undefined);
	ok(dirCalls[0]?.path === '.', `PLACEHOLDER/ → "."（实际 ${JSON.stringify(dirCalls[0]?.path)}）`);
}

console.log('\n[5] 发出去的路径里不允许出现 POSIX 绝对路径（那必然 404）');
{
	const cases = [
		['空串', ''],
		['电脑 cwd 根', DESKTOP_CWD],
		['占位根', PLACEHOLDER],
		['cwd 子目录', `${DESKTOP_CWD}\\dist`],
		['占位子目录', `${PLACEHOLDER}/dist`],
	];
	let leaked = [];
	for (const [label, p] of cases) {
		dirCalls = [];
		await filesListPatched(scopeWithRoot(PLACEHOLDER), p, undefined);
		const sent = dirCalls[0]?.path ?? '';
		if (sent.startsWith('/')) leaked.push(`${label} → ${sent}`);
	}
	ok(leaked.length === 0, `没有绝对路径泄漏（${leaked.length ? leaked.join('; ') : '全部已折算'}）`);
}

console.log('\n[6] 本地会话一根手指都不该碰 /dir');
{
	localListCalls = [];
	dirCalls = [];
	const level = await filesListPatched({ sessionId: LOCAL, workspaceRoot: '/tmp' }, '', undefined);
	ok(dirCalls.length === 0, `/dir 没被调用（实际 ${dirCalls.length}）`);
	ok(localListCalls.length === 1, `本机 list 走了一次（实际 ${localListCalls.length}）`);
	ok(level?.entries?.[0]?.name === 'local-only.txt', '拿到的是本机目录');
}

console.log('\n[7] 产物预览 readBytes 也必须折算成相对路径');
{
	const filesBytesPatched = workspaceFiles.readBytes;

	// 平板占位绝对路径
	bytesCalls = [];
	const page = await filesBytesPatched(scopeWithRoot(PLACEHOLDER), `${PLACEHOLDER}/img/logo.png`, {}, undefined);
	ok(bytesCalls.length === 1, `只发一次 /bytes（实际 ${bytesCalls.length}）`);
	ok(bytesCalls[0]?.path === 'img/logo.png', `占位绝对路径 → "img/logo.png"（实际 ${JSON.stringify(bytesCalls[0]?.path)}）`);
	ok(page?.data instanceof Uint8Array, 'data 仍是 Uint8Array');

	// 电脑 cwd 绝对路径：残留的反斜杠它照样认（已线上实测两种斜杠都 200），
	// 这里只要求**前缀被剥掉**，不苛求分隔符统一。
	bytesCalls = [];
	await filesBytesPatched(scopeWithRoot(DESKTOP_CWD), `${DESKTOP_CWD}\\img\\logo.png`, {}, undefined);
	ok(!bytesCalls[0]?.path.includes(DESKTOP_CWD) && /^img[/\\]logo\.png$/.test(bytesCalls[0]?.path ?? ''),
		`cwd 绝对路径前缀已剥（实际 ${JSON.stringify(bytesCalls[0]?.path)}）`);

	// range 必须原样带过去，别把分页弄丢
	bytesCalls = [];
	await filesBytesPatched(
		scopeWithRoot(PLACEHOLDER), `${PLACEHOLDER}/big.pdf`,
		{ range: { offset: 100, length: 50 } }, undefined
	);
	ok(bytesCalls[0]?.options?.offset === 100 && bytesCalls[0]?.options?.length === 50,
		`range 原样透传（实际 offset=${bytesCalls[0]?.options?.offset} length=${bytesCalls[0]?.options?.length}）`);

	// 相对路径原样（已经是相对的，不该被再动）
	bytesCalls = [];
	await filesBytesPatched(scopeWithRoot(PLACEHOLDER), 'docs/a.md', {}, undefined);
	ok(bytesCalls[0]?.path === 'docs/a.md', `相对路径原样（实际 ${JSON.stringify(bytesCalls[0]?.path)}）`);

	// 本地会话不许碰 /bytes
	localBytesCalls = [];
	bytesCalls = [];
	await filesBytesPatched({ sessionId: LOCAL, workspaceRoot: '/tmp' }, 'x.png', {}, undefined).catch(() => {});
	ok(bytesCalls.length === 0, `/bytes 没被调用（实际 ${bytesCalls.length}）`);
	ok(localBytesCalls.length === 1, `本机 readBytes 走了一次（实际 ${localBytesCalls.length}）`);
}

console.log('\n[8] 真实 scope 也必须是相对路径');
{
	dirCalls = [];
	const scope = await realScope();
	await filesListPatched(scope, '', undefined);
	ok(dirCalls.length === 1, `只发一次 /dir（实际 ${dirCalls.length}）`);
	ok(dirCalls[0]?.path === '.', `真实 scope 下空串 → "."（实际 ${JSON.stringify(dirCalls[0]?.path)}）`);
}

console.log("\n[9] 卸载后 list 必须还原成原始实现");
{
	proxy.uninstall();
	localListCalls = [];
	dirCalls = [];
	await workspaceFiles.list({ sessionId: REMOTE, workspaceRoot: PLACEHOLDER }, '', undefined);
	ok(dirCalls.length === 0, `卸载后不再转发（/dir 调用 ${dirCalls.length} 次）`);
	ok(localListCalls.length === 1, `卸载后走本机实现（实际 ${localListCalls.length}）`);
}

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
if (fail > 0) process.exit(1);
