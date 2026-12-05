/**
 * `wrapWorkspaceFiles` 的回归测试。
 *
 * 针对的缺陷：远程会话里预览文件报
 *   「读取失败：typert gateway: workspaceFiles/read:
 *     lookup provider "workspaceFileScope" did not resolve the requested identity」
 *
 * 根因是两道关都没人管：
 *   1. 网关在调用 `read` **之前**先解析 `workspaceFileScope`，
 *      而核心解析器只认「本机活会话」和「本机落盘会话」。远程会话两者皆非，
 *      解析必然 undefined → 直接抛 lookup-not-found。
 *   2. 就算 scope 给上了，`read` 也会拿 `C:\...` 去本机文件系统开文件，
 *      而那个路径在平板上不存在。
 *
 * 这里逐条验证：远程会话两道关都接管了、本地会话一根手指都没碰。
 */
import { installMobileProxy } from '../lib/mobile.js';
import { createAskQueue } from '../lib/ask-queue.js';

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  OK  ' + m); } else { fail++; console.log('  NG  ' + m); } };

const REMOTE = 'r1';
const LOCAL = 'l1';
const DESKTOP_CWD = 'C:\\Users\\example\\Desktop\\readingpaper';
const items = [{ sessionId: REMOTE, cwd: DESKTOP_CWD, blank: false }];

/** 电脑端 /file 返回的那一页。 */
const DESKTOP_PAGE = {
	absolutePath: 'C:\\Users\\example\\Desktop\\readingpaper\\01-sample.md',
	version: 3,
	bytes: 120,
	offset: 0,
	text: '# 标题\n正文\n',
	lines: 2,
	eof: true
};

let fileCalls = [];
const wire = {
	ready: true,
	request: async (action, body) => {
		if (action === 'list') {
			if (body?.lean) return { sessions: { items: items.map(r => ({ ...r })) }, archivedSessionIds: [] };
			return { sessions: { items }, archivedSessionIds: [] };
		}
		return {};
	},
	file: async (sessionId, path, range) => {
		fileCalls.push({ sessionId, path, range });
		return DESKTOP_PAGE;
	},
	read: async (sessionId) => {
		// 电脑上只有 REMOTE。对别的 id 必须抛「不存在」，否则 `isRemote`
		// 的探测会把本地会话误判成远程——那是测试脚手架的错，不是插件的。
		if (sessionId !== REMOTE) {
			const error = new Error(`找不到会话 ${sessionId}`);
			error.code = 'not-found';
			throw error;
		}
		return { header: { id: REMOTE, cwd: DESKTOP_CWD }, events: [], cursor: -1 };
	},
	list: async () => items
};

/** 记录本机 `read` 被调了几次——远程请求一次都不该落进来。 */
let localReadCalls = [];
const workspaceFiles = {
	read: async (scope, path) => {
		localReadCalls.push({ scope, path });
		// 本机真去开 C:\ 必然失败，用这个错误模拟「没接管时会怎样」。
		const error = new Error(`ENOENT: no such file or directory, open '${path}'`);
		error.code = 'ENOENT';
		throw error;
	}
};

/** 捕获 configure 注册进去的 resolver。 */
let configuredResolver = null;
let configureCalls = 0;
const typert = {
	lookups: {
		configure: (key, resolver) => {
			configureCalls += 1;
			if (key === 'workspaceFileScope') configuredResolver = resolver;
			return () => { configuredResolver = null; };
		}
	}
};

// 占位工作区映射：真实目录已经由 ensureWorkspaceFor 建好。
const PLACEHOLDER = '/data/storage/el2/base/haps/<包名>/files/dsh/home/profiles/ondevice/remote-workspaces/readingpaper';

const restores = [];
const ctx = {
	sessions: { get: () => undefined },
	sandboxPolicy: { workspaceRoot: '/tmp' },
	workspaceFiles,
	typert,
	inject: (services, fn) => {
		// 只提供 typert，其余服务缺失，模拟只装了核心的平板。
		const scoped = { typert };
		scoped.effect = (factory) => { const dispose = factory(); restores.push(dispose); return dispose; };
		fn(scoped);
	},
	sessionController: undefined,
	sessionQuery: undefined,
	workspaceController: undefined
};

const proxy = installMobileProxy(ctx, wire, createAskQueue(), () => {});
// 必须主动催一次：`remoteIds` / `remoteMeta` 只在 /list 跑过一轮后才有内容，
// 光等是等不来的（和 t_page.mjs 里同样的做法）。
await proxy.refreshNow();
await new Promise(r => setTimeout(r, 400));

// 记下主 ctx 上装好的 read。后面 [1b] 会临时装第二个 proxy（不同 ctx），
// 它卸载时会把 read 还原成"它安装前"的版本，也就是这个——所以留一份引用。
const filesReadPatched = workspaceFiles.read;

console.log('[1] 远程会话的 scope 能解析出来（第一道关）');
{
	ok(configureCalls >= 1, 'configure 被调用过（lookup 接管已注册）');
	ok(typeof configuredResolver === 'function', 'resolve 是个函数');

	const scope = await configuredResolver(REMOTE);
	ok(scope !== null && scope !== undefined, '远程会话解析出了 scope（不再是 undefined）');
	ok(scope?.sessionId === REMOTE, `scope.sessionId 是 ${REMOTE}`);
	ok(typeof scope?.workspaceRoot === 'string' && scope.workspaceRoot !== '', 'workspaceRoot 非空');
	// 这个 ctx 没有 workspaceController，占位工作区建不出来，
	// 所以这里走的是**回退分支**：先把电脑端 cwd 交出去让 lookup 过关，
	// 真正开文件的动作由第二道关（read 包装）接管，不会去开 C:\。
	ok(scope?.workspaceRoot === DESKTOP_CWD, `无占位时回退到电脑端 cwd（实际: ${scope?.workspaceRoot}）`);
}

console.log('[1b] 有占位工作区时要用平板上的真实目录');
{
	// 造一个能建占位工作区的 ctx：create 返回一个 id，插件会把它记进
	// workspaceByCwd + workspaceInfo。之后再解析就必须给出本地路径，
	// 不能是 C:\ —— 否则 stat/list 会在 realpath 上炸掉。
	let createdPath = null;
	const ctxP = {
		...ctx,
		workspaceController: {
			create: async ({ path }) => {
				createdPath = path;
				return { workspace: { workspaceId: 'ws-1', title: '电脑/readingpaper' }, created: true };
			}
		},
		inject: (s, fn) => {
			const scoped = { typert };
			scoped.effect = (f) => f();
			fn(scoped);
		}
	};
	const proxyP = installMobileProxy(ctxP, wire, createAskQueue(), () => {});
	await proxyP.refreshNow();
	await new Promise(r => setTimeout(r, 500));

	const scope = await configuredResolver(REMOTE);
	ok(typeof createdPath === 'string' && createdPath !== '', `占位目录确实被建出来: ${createdPath}`);
	ok(scope?.workspaceRoot === createdPath, `scope 用的是平板上的占位目录（实际: ${scope?.workspaceRoot}）`);
	// 占位目录建在平板自己的 `~/.dsh-tether-relay/groups/` 下（`join(homedir(), ...)`），
	// 在 Windows 上它同样是 `C:\Users\<用户>\...`——所以不能拿"含不含 C:\" 判，
	// 那会在 Windows 上必假、在 Linux 上必真，测的其实是跑测试的机器。
	// 真正要证的是"没把电脑端的 cwd 原样交出去"。
	ok(scope?.workspaceRoot !== DESKTOP_CWD, `workspaceRoot 不是电脑端 cwd（实际: ${scope?.workspaceRoot}）`);
	proxyP?.uninstall?.();
	// 还原回主 ctx 的包装（proxyP 卸载时把 read 还原成了它安装前的版本）。
	workspaceFiles.read = filesReadPatched;
}

console.log('[2] 本地会话绝不被接管');
{
	localReadCalls = [];
	const savedResolver = configuredResolver;
	const scope = await savedResolver(LOCAL);
	ok(scope === undefined, '本地/未知会话仍返回 undefined（交回核心原本的判据）');

	// read 也要放行。
	localReadCalls = [];
	await workspaceFiles.read({ sessionId: LOCAL, workspaceRoot: '/tmp' }, '/tmp/x.md', {}, undefined)
		.catch(() => {});
	ok(localReadCalls.length === 1, `本地会话的 read 走了本机实现（实际 ${localReadCalls.length} 次）`);
	ok(fileCalls.length === 0, '本地会话没有跑去问电脑');
}

console.log('[3] 远程会话的 read 转到电脑（第二道关）');
{
	localReadCalls = [];
	fileCalls = [];
	const scope = await configuredResolver(REMOTE);
	const page = await workspaceFiles.read(scope, '01-sample.md', { offset: 0, limit: 50 }, undefined);

	ok(fileCalls.length === 1, '电脑端 /file 被调用 1 次');
	ok(fileCalls[0]?.sessionId === REMOTE, '转发时带上了正确的 sessionId');
	ok(fileCalls[0]?.path === '01-sample.md', '转发时带上了路径');
	ok(fileCalls[0]?.range?.limit === 50, '分片参数一起转过去了');
	ok(localReadCalls.length === 0, '本机 read 一次都没被调用（没有去开 C:\\）');
	ok(page?.text === DESKTOP_PAGE.text, '返回的就是电脑端那一页的正文');
	ok(page?.eof === true, 'eof 透传正确');
	ok(page?.lines === 2, 'lines 透传正确');
}

console.log('[4] 电脑端读失败要如实抛错，不能吞成空内容');
{
	const badWire = {
		ready: true,
		request: async (a, b) => {
			if (a === 'list') return { sessions: { items }, archivedSessionIds: [] };
			return {};
		},
		file: async () => { const e = new Error('电脑上没这个文件'); e.code = 'not-found'; throw e; },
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
	const ctx2 = { ...ctx, workspaceFiles: { read: async () => { throw new Error('不该走到这里'); } }, inject: (s, fn) => {
		const scoped = { typert };
		scoped.effect = (f) => f();
		fn(scoped);
	} };
	const proxy2 = installMobileProxy(ctx2, badWire, createAskQueue(), () => {});
	// 必须催一轮 /list，否则 remoteIds 是空的、isRemote 判不出远程。
	await proxy2.refreshNow();
	await new Promise(r => setTimeout(r, 400));
	const scope = await configuredResolver(REMOTE);
	let threw = false;
	try {
		await ctx2.workspaceFiles.read(scope, 'x.md', {}, undefined);
	} catch (e) {
		threw = true;
		ok(/没这个文件/.test(e?.message ?? ''), `错误原因原样透出（实际: ${e?.message}）`);
	}
	ok(threw, '电脑端失败时如实抛错，不返回空内容');
	proxy2?.uninstall?.();
}

console.log('[5] 卸载要还原');
{
	proxy?.uninstall?.();
	ok(typeof workspaceFiles.read === 'function', 'read 被还原成函数');
	localReadCalls = [];
	await workspaceFiles.read({ sessionId: REMOTE, workspaceRoot: '/tmp' }, 'a.md', {}, undefined).catch(() => {});
	ok(localReadCalls.length === 1, '卸载后远程 id 也走本机实现（包装已撤）');
}

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
