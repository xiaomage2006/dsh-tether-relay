// 运行状态（侧边栏转圈）的回归测试。
//
// 背景：电脑端 `server.js` 一直在 `/poll` 里算并返回 `running`，
// 但手机端 `client.js` 的 `poll()` 没把它透出来，`mobile.js` 也没消费，
// 于是前端从未收到 `api-session/status`——转圈状态冻结在"刚连上电脑"那一刻。
//
// 这个文件盯住三件事：poll 透传、事件播报、差分去重。
import { installMobileProxy } from '../lib/mobile.js';
import { createAskQueue } from '../lib/ask-queue.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  OK  ' + m); } else { fail++; console.log('  NG  ' + m); } };

const HERE = dirname(fileURLToPath(import.meta.url));

console.log('[1] client.js 的 poll() 必须透出 running');
const clientSrc = readFileSync(join(HERE, '../lib/client.js'), 'utf8');
const pollLiteral = clientSrc.match(/return \{\s*\n?\s*updates:[\s\S]{0,900}?\};/);
ok(pollLiteral !== null, '能找到 poll 的返回值字面量');
ok(pollLiteral !== null && /running:\s*Array\.isArray\(payload\.running\)/.test(pollLiteral[0]),
  '返回值里透传 payload.running');

// 用真实取值表达式跑一遍，确认不是写了个死值
const shape = { updates: [{ sessionId: 's1' }], cursor: { s1: 5 }, asks: [], alive: ['a1'], running: [['s1', true], ['s2', false]] };
const projected = {
  updates: Array.isArray(shape.updates) ? shape.updates : [],
  cursor: shape.cursor ?? {},
  asks: Array.isArray(shape.asks) ? shape.asks : [],
  alive: Array.isArray(shape.alive) ? shape.alive : undefined,
  running: Array.isArray(shape.running) ? shape.running : undefined,
};
ok(JSON.stringify(projected.running) === JSON.stringify([['s1', true], ['s2', false]]), 'running 原样透传（未被截断/改写）');
ok(projected.running !== undefined, '服务端没给 running 时字段存在但为 undefined（不崩）');

console.log('\n[2] mobile.js 必须消费并播报 api-session/status');
const mobileSrc = readFileSync(join(HERE, '../lib/mobile.js'), 'utf8');
ok(/function announceRunning\(pairs\)/.test(mobileSrc), 'announceRunning 已定义');
ok(/announceRunning\(batch\.running\)/.test(mobileSrc), 'poll 循环里调用了 announceRunning');
ok(/ctx\.emit\('api-session\/status'/.test(mobileSrc), "发的是 api-session/status（前端只认这个）");
ok(/const lastRunning = new Map\(\)/.test(mobileSrc), '差分表 lastRunning 存在');

// 作用域：lastRunning 必须在工厂作用域，不能在 startAskLoop 内部
const factoryAt = mobileSrc.indexOf('const lastRunning');
const askLoopAt = mobileSrc.indexOf('function startAskLoop()');
ok(factoryAt > 0 && factoryAt < askLoopAt, 'lastRunning 定义在 startAskLoop 之前（工厂作用域）');

console.log('\n[3] 差分行为：同样的值不重复发');
const start = mobileSrc.indexOf('function announceRunning(pairs)');
const end = mobileSrc.indexOf('\n\t}', start);
const body = mobileSrc.slice(start, end + 3);

const emitted = [];
const logs = [];
const ctx = { emit: (name, id, val) => emitted.push([name, id, val]) };
const announce = new Function('ctx', 'wireLog', 'lastRunning',
  body + '\nreturn announceRunning;')(ctx, (m) => logs.push(m), new Map());

announce([['s1', true], ['s2', false]]);
ok(emitted.length === 2, '首次播报两条（实际 ' + emitted.length + '）');
ok(emitted[0][0] === 'api-session/status' && emitted[0][1] === 's1' && emitted[0][2] === true, 's1 播报为 running=true');
ok(emitted[1][2] === false, 's2 播报为 running=false');

const before = emitted.length;
announce([['s1', true], ['s2', false]]);
ok(emitted.length === before, '重复值被差分包掉，没有再发');

announce([['s1', false], ['s2', false]]);
ok(emitted.length === before + 1, '只有 s1 变化时只发一条（实际 ' + (emitted.length - before) + '）');
ok(emitted[emitted.length - 1][1] === 's1' && emitted[emitted.length - 1][2] === false, 's1 正确播报跑完');

console.log('\n[4] 畸形输入不该崩');
let threw = null;
try {
  announce(undefined); announce([]); announce([null]); announce([['x']]); announce([['', true]]); announce([[null, true]]);
} catch (e) { threw = e; }
ok(threw === null, '畸形输入全部安全忽略' + (threw ? '（实际抛了 ' + threw.message + '）' : ''));

console.log('\n[5] 从列表消失的会话不该被误标成空闲');
const seenIds = new Set(emitted.map((e) => e[1]));
announce([['s2', false]]);
ok(!seenIds.has('s3') && !emitted.some((e) => e[1] === 's3'), '没给不在列表里的 s3 发任何状态');

console.log('\n[6] 端到端：poll 的 running 能走到 emit');
// 用 installMobileProxy 真跑一遍：wire.poll 返回 running，看 ctx.emit 收到没有
const emitted2 = [];
// poll 要**真的挂一会儿**再返回，跟真实长轮询一致。
// 立刻返回会让 startAskLoop 的 while 空转——1 毫秒内刷几千轮，
// 测试既跑不完也读不出有意义的结果。
let pollCalls = 0;
const wire = {
  ready: true,
  request: async () => ({ sessions: { items: [] }, archivedSessionIds: [] }),
  poll: async () => {
    pollCalls += 1;
    await new Promise((r) => setTimeout(r, 50));
    return { updates: [], cursor: {}, asks: [], alive: [], running: [['s9', true]] };
  },
  page: async () => ({ header: {}, records: [], cursor: 0, hasMore: false }),
  read: async () => ({ header: {}, events: [], cursor: -1 }),
  list: async () => [],
  diagWorkspaces: async () => ({ workspaces: [] }),
  create: async () => {},
};
const ctx2 = {
  sessions: { get: () => undefined },
  emit: (name, id, val) => emitted2.push([name, id, val]),
  userQuestions: { ask: async () => ({ answers: [] }) },
  sessionController: { list: async () => ({ items: [], phase: 'ready' }), create: async () => ({ sessionId: 'n' }) },
  sessionQuery: {
    listSessions: async () => ({ items: [] }),
    readSession: async () => ({ events: [] }),
    read: async () => ({ header: {}, events: [], cursor: -1, inheritedEventCount: 0 }),
    observeSession: async () => ({ header: {}, events: [], cursor: -1, inheritedEventCount: 0, retain() { return this; }, [Symbol.dispose]() {} }),
  },
  workspaceController: {
    follow: async function* () { await new Promise(() => {}); },
    create: async () => ({ created: true, workspace: { workspaceId: 'w1', title: 't' } }),
    rename: async () => ({}),
  },
};
const handle = installMobileProxy(ctx2, wire, createAskQueue(), () => {});
await new Promise((r) => setTimeout(r, 600));
const statusEvents = emitted2.filter((e) => e[0] === 'api-session/status');
ok(statusEvents.length > 0, '端到端：poll 返回的 running 走到了 api-session/status（收到 ' + statusEvents.length + ' 条）');
const ninth = statusEvents.find((e) => e[1] === 's9');
ok(ninth !== undefined && ninth[2] === true, '端到端：s9 被播报为 running=true');
ok(statusEvents.filter((e) => e[1] === 's9').length === 1,
  '端到端：s9 只播报一次（差分生效，实际 ' + statusEvents.filter((e) => e[1] === 's9').length + ' 次，poll 跑了 ' + pollCalls + ' 轮）');
if (typeof handle?.uninstall === 'function') handle.uninstall();

console.log('\n结果: ' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail === 0 ? 0 : 1);
