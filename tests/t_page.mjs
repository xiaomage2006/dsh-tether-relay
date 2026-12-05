/**
 * `wrapPage` 的回归测试。
 *
 * 针对的缺陷：用户在会话里往上翻历史时，网关 `paginate()` 把 seq 当下标用，
 * 而我们交给它的是摊平的尾部窗口（前面全是洞）→ `events[end-1]` 是
 * `undefined` → `Cannot read properties of undefined (reading 'type')`。
 *
 * 修法：往回翻（带 `beforeSeq`）的请求直接转给电脑端 `/page`，绕开本地
 * `paginate`。这里逐条验证「该转的转了、不该动的一个都没动」。
 */
import { installMobileProxy } from '../lib/mobile.js';

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  OK  ' + m); } else { fail++; console.log('  NG  ' + m); } };

const REMOTE = 's1';
const LOCAL = 'local-1';
const PROJ = { kind: 'sequenced', asOfSeq: 401, values: { title: '甲', workingDirectory: 'C:\\one' } };
const items = [{ sessionId: REMOTE, cwd: 'C:\\one', blank: false, projections: PROJ }];

/** 电脑端返回的窗口：真实、连续、无洞（seq 300~401）。 */
const REMOTE_RECORDS = [];
for (let seq = 300; seq <= 401; seq++) REMOTE_RECORDS.push({ type: 'event', event: { seq, type: 'assistant/message' } });

let pageCalls = [];
const wire = {
	ready: true,
	request: async (action, body) => {
		if (action === 'list') {
			if (body?.lean) return { sessions: { items: items.map(({ projections, ...r }) => r) }, archivedSessionIds: [] };
			return { sessions: { items }, archivedSessionIds: [] };
		}
		return {};
	},
	page: async (sessionId, options) => {
		pageCalls.push({ sessionId, options });
		if (options?.beforeSeq === 0) throw new Error('模拟电脑端故障');
		return { cursor: 401, records: REMOTE_RECORDS, hasMore: options?.beforeSeq > 300 };
	},
	read: async () => ({ header: { id: REMOTE, cwd: 'C:\\one' }, events: [], cursor: -1 }),
	list: async () => items
};

let originalPageCalls = 0;
const ctx = {
	sessions: { get: () => undefined },
	emit: () => {},
	sessionController: {
		list: async () => ({ items: [], phase: 'ready' }),
		create: async () => ({ sessionId: 'n' }),
		// 原始实现：本地会话走这里。远程会话如果也走到这里，就说明拦截失效了。
		page: async (request) => { originalPageCalls++; return { cursor: 1, records: [{ type: 'event', event: { seq: 1 } }], hasMore: false }; }
	},
	sessionQuery: {
		listSessions: async () => ({ items: [] }),
		readSession: async () => ({ events: [] }),
		read: async () => ({ header: {}, events: [], cursor: -1, inheritedEventCount: 0 }),
		observeSession: async () => ({ header: {}, events: [], cursor: -1, inheritedEventCount: 0, retain() { return this; }, [Symbol.dispose]() {} })
	},
	workspaceController: {
		follow: async function* () { await new Promise(() => {}); },
		create: async () => ({ created: true, workspace: { workspaceId: 'w1', title: 't' } }),
		rename: async () => ({})
	}
};

const handle = installMobileProxy(ctx, wire, { onAsk: () => {} }, () => {});
await handle.refreshNow();
await new Promise((r) => setTimeout(r, 400));

console.log('[1] 远程会话 + beforeSeq → 必须转给电脑端，且不进本地 paginate');
pageCalls = []; originalPageCalls = 0;
const page = await ctx.sessionController.page({
	address: { kind: 'session', sessionId: REMOTE },
	beforeSeq: 401,
	maxMessages: 500,
	turnWindow: { minMessages: 50, minTurns: 2 }
});
ok(originalPageCalls === 0, '本地 paginate 完全没被调用');
ok(pageCalls.length === 1, '电脑端 /page 被调用 1 次（实际 ' + pageCalls.length + '）');
ok(pageCalls[0].options.beforeSeq === 401, 'beforeSeq 原样透传');
ok(pageCalls[0].options.maxMessages === 500, 'maxMessages 原样透传');
ok(pageCalls[0].options.turnWindow?.minTurns === 2, 'turnWindow 原样透传');
ok(!('throughSeq' in pageCalls[0].options), '未给 throughSeq 时不多传该键');
ok(page.records.length === 102, 'records 条数 = 102（实际 ' + page.records.length + '）');
ok(page.records[0].event.seq === 300, '首条 seq=300');
ok(page.hasMore === true, 'hasMore=true 透传');

console.log('\n[2] 返回的 records 必须是**稠密**的真实事件（不能再摊平成洞）');
ok(!Array.isArray(page.events), '没有额外造 events 数组');
ok(page.records.every((r) => r?.event !== undefined), '每条 record 都有 event，无 undefined 空洞');
let dense = true;
for (let i = 0; i < page.records.length; i++) if (page.records[i].event.seq !== 300 + i) dense = false;
ok(dense, 'seq 从 300 连续递增，无缺口');

console.log('\n[2b] 带 throughSeq 时必须一起透传（否则窗口上界会漂移）');
pageCalls = []; originalPageCalls = 0;
const pinned = await ctx.sessionController.page({
	address: { kind: 'session', sessionId: REMOTE },
	beforeSeq: 401,
	throughSeq: 400,
	maxMessages: 500
});
ok(pageCalls[0].options.throughSeq === 400, 'throughSeq 原样透传（实际 ' + pageCalls[0].options.throughSeq + '）');
ok(pageCalls[0].options.beforeSeq === 401, 'beforeSeq 同时保留');
ok(originalPageCalls === 0, '仍然不碰本地 paginate');
ok(pinned.records.length > 0, '有返回数据');

console.log('\n[3] 不带 beforeSeq（首次读/向前读）→ 必须走原始实现');
pageCalls = []; originalPageCalls = 0;
await ctx.sessionController.page({ address: { kind: 'session', sessionId: REMOTE }, maxMessages: 500 });
ok(pageCalls.length === 0, '电脑端 /page 没被调用');
ok(originalPageCalls === 1, '原始实现被调用 1 次（实际 ' + originalPageCalls + '）');

console.log('\n[4] 本地会话 + beforeSeq → 必须走原始实现，不能误转发');
pageCalls = []; originalPageCalls = 0;
ctx.sessions.get = (id) => (id === LOCAL ? { id: LOCAL } : undefined);
await ctx.sessionController.page({ address: { kind: 'session', sessionId: LOCAL }, beforeSeq: 100 });
ok(pageCalls.length === 0, '电脑端 /page 没被调用');
ok(originalPageCalls === 1, '原始实现被调用 1 次（实际 ' + originalPageCalls + '）');

console.log('\n[5] 电脑端报错 → 错误必须浮上来，不能静默吞掉');
let threw = null;
try {
	await ctx.sessionController.page({ address: { kind: 'session', sessionId: REMOTE }, beforeSeq: 0 });
} catch (e) { threw = e.message; }
ok(threw === '模拟电脑端故障', '异常原样抛出（实际：' + threw + '）');

console.log('\n[6] 卸载后必须恢复原始实现');
handle.uninstall();
const before = originalPageCalls;
await ctx.sessionController.page({ address: { kind: 'session', sessionId: REMOTE }, beforeSeq: 401 });
ok(originalPageCalls === before + 1, 'uninstall 后远程会话也走原始实现');

console.log('\n通过 ' + pass + ' / 失败 ' + fail);
process.exit(fail === 0 ? 0 : 1);
