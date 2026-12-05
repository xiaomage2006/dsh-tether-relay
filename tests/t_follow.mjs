/**
 * `wrapFollow` 的回归测试。
 *
 * 针对的缺陷：平板端在新建会话里发消息后，电脑端明明回复了（`turn/end` 都写完了），
 * 平板界面却一直不显示。
 *
 * 根因：前端打开会话后的所有更新都从 `sessionController.follow` 这条流进来
 * （`transport.js:98-137`），而那条流的队列由**本机**的 `EventListener` 灌数据
 * （`index.js:2685` `yield* queue.items()`）。远程会话的事件不发生在本地，
 * 队列永远空着 → 快照能出来，后续更新全丢。
 *
 * 修法：对远程会话自己造流——先吐 snapshot，再每 5 秒轮询电脑端 `/page` 增量，
 * 把新事件按 `{type:'event', event}` 逐条吐出去。
 *
 * 这里逐条验证协议约束，尤其是 `journal-stream.js:196-213` 的两条硬规则：
 *   - `seq <= lastCursor` → 客户端**静默丢弃**
 *   - 跳号 → 客户端判缺口并触发 repair 重拉
 */
import { installMobileProxy } from '../lib/mobile.js';

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  OK  ' + m); } else { fail++; console.log('  NG  ' + m); } };

const REMOTE = 's-follow';
const LOCAL = 'local-follow';
const PROJ = { kind: 'sequenced', asOfSeq: 2, values: { title: '甲', workingDirectory: 'C:\\one' } };
const items = [{ sessionId: REMOTE, cwd: 'C:\\one', blank: false, projections: PROJ }];

/** 第一页（打开时）：seq 0~2，完整不跳号。 */
const OPEN_RECORDS = [0, 1, 2].map((seq) => ({ type: 'event', event: { seq, type: 'message/user' } }));
/** 轮询第一次：seq 3、4 是新增；0~2 是重复（必须被丢掉）。 */
const POLL_RECORDS_1 = [0, 1, 2, 3, 4].map((seq) => ({ type: 'event', event: { seq, type: 'assistant/message' } }));
/** 轮询第二次：没有新东西，全是重复。 */
const POLL_RECORDS_2 = [2, 3, 4].map((seq) => ({ type: 'event', event: { seq, type: 'assistant/message' } }));

let pageCalls = [];
let pageQueue = [];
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
		// 打开走 `refresh()`（maxMessages=TAIL_PAGE_MESSAGES=500）；
		// 之后的轮询是 TAIL_POLL_MESSAGES=50。按这个区分两者。
		if (options?.maxMessages === 500) {
			return { header: { id: REMOTE, cwd: 'C:\\one' }, cursor: 2, records: OPEN_RECORDS, hasMore: false };
		}
		const next = pageQueue.length > 0 ? pageQueue.shift() : POLL_RECORDS_2;
		return { header: { id: REMOTE, cwd: 'C:\\one' }, cursor: 4, records: next, hasMore: true };
	},
	read: async () => ({ header: { id: REMOTE, cwd: 'C:\\one' }, events: [], cursor: -1 }),
	list: async () => items
};

let originalFollowCalls = 0;
const ctx = {
	sessions: { get: () => undefined },
	emit: () => {},
	sessionController: {
		list: async () => ({ items: [], phase: 'ready' }),
		create: async () => ({ sessionId: 'n' }),
		page: async () => ({ cursor: 1, records: [], hasMore: false }),
		// 原始实现：本地会话走这里。远程会话如果也走这里，说明拦截失效。
		follow: async function* () {
			originalFollowCalls++;
			yield { type: 'snapshot', header: {}, cursor: -1, records: [], hasMore: false, projections: {} };
			await new Promise(() => {});
		}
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

/** 取前 n 帧后主动取消，避免测试挂住轮询。 */
async function take(stream, n, signal) {
	const out = [];
	const it = stream[Symbol.asyncIterator]();
	while (out.length < n) {
		const step = await it.next();
		if (step.done) break;
		out.push(step.value);
	}
	controller.abort();
	await it.return?.().catch(() => {});
	return out;
}
let controller;

console.log('[1] 远程会话 → 必须由我们接管，且第一帧是 snapshot');
originalFollowCalls = 0; pageCalls = []; pageQueue = [POLL_RECORDS_1];
controller = new AbortController();
const frames = await take(
	ctx.sessionController.follow({ address: { kind: 'session', sessionId: REMOTE }, activate: true, assistantStream: true }, controller.signal),
	3, controller.signal
);
ok(originalFollowCalls === 0, '没有走原始 follow（实际 ' + originalFollowCalls + '）');
ok(frames[0]?.type === 'snapshot', '第一帧是 snapshot（实际 ' + frames[0]?.type + '）');
ok(Array.isArray(frames[0]?.records) && frames[0].records.length === 3, 'snapshot 带 3 条记录（实际 ' + frames[0]?.records?.length + '）');
ok(frames[0]?.records?.[0]?.type === 'event', 'records 是 {type:"event"} 形状');
ok(frames[0]?.cursor === 2, 'snapshot.cursor 取记录末条 seq=2（实际 ' + frames[0]?.cursor + '）');
ok(frames[0]?.projections !== undefined, 'snapshot 带 projections（缺了前端必抛）');
ok(frames[0]?.header !== undefined, 'snapshot 带 header');

console.log('\n[1b] assistantStream 基线：客户端写死要，缺了必抛 —— 绝不能是 undefined');
// 这是平板实报的那个错：
//   transport.js:109-111  frame.assistantStream === undefined
//     → RemoteError('gateway/internal', 'session assistant stream omitted its opted-in opening baseline')
// 电脑端 /page 不返这个字段，必须由代理补。
ok(frames[0]?.assistantStream !== undefined, 'assistantStream 存在（不是 undefined）');
ok(typeof frames[0]?.assistantStream?.revision === 'number', 'assistantStream.revision 是数字（实际 ' + typeof frames[0]?.assistantStream?.revision + '）');
// 客户端 transport.js:112 直接读 baseline.revision，随后 :126 要求后续帧 revision === 它 +1。
// 我们不产 assistant-stream 帧，所以 0 是安全值。
ok(frames[0]?.assistantStream?.revision === 0, 'assistantStream.revision = 0（实际 ' + frames[0]?.assistantStream?.revision + '）');

console.log('\n[2] 轮询增量 → 只吐 cursor 之后的新事件，重复的必须丢掉');
ok(frames[1]?.type === 'event' && frames[1]?.event?.seq === 3, '第 2 帧是 seq=3（实际 ' + frames[1]?.type + ':' + frames[1]?.event?.seq + '）');
ok(frames[2]?.event?.seq === 4, '第 3 帧是 seq=4（实际 ' + frames[2]?.event?.seq + '）');
const allSeqs = frames.slice(1).map((f) => f?.event?.seq);
ok(!allSeqs.includes(0) && !allSeqs.includes(1) && !allSeqs.includes(2), '重复的 seq 0/1/2 被丢弃（实际 ' + JSON.stringify(allSeqs) + '）');
ok(allSeqs.every((s, i) => i === 0 || s === allSeqs[i - 1] + 1), '帧之间严格连续、不跳号');

console.log('\n[3] 本地会话 → 必须原样走原始实现');
// `isRemote` 的判定顺序（mobile.js:238-241）：已知远程 → 是；本地活会话里有 → 不是。
// 所以这里必须真的让 `ctx.sessions.get(LOCAL)` 返回一个对象，否则它会去探测、
// 探测成功就把本地会话误判成远程。
ctx.sessions.get = (id) => (id === LOCAL ? { id: LOCAL } : undefined);
originalFollowCalls = 0; controller = new AbortController();
const localIt = ctx.sessionController.follow({ address: { kind: 'session', sessionId: LOCAL } }, controller.signal)[Symbol.asyncIterator]();
await localIt.next();
controller.abort();
ok(originalFollowCalls === 1, '原始 follow 被调用 1 次（实际 ' + originalFollowCalls + '）');
ctx.sessions.get = () => undefined;

console.log('\n[4] 卸载后必须恢复原始实现');
handle.uninstall();
originalFollowCalls = 0; controller = new AbortController();
const afterIt = ctx.sessionController.follow({ address: { kind: 'session', sessionId: REMOTE } }, controller.signal)[Symbol.asyncIterator]();
await afterIt.next();
controller.abort();
ok(originalFollowCalls === 1, 'uninstall 后远程会话也走原始实现（实际 ' + originalFollowCalls + '）');

console.log(`\n通过 ${pass} / 失败 ${fail}`);
process.exit(fail === 0 ? 0 : 1);
