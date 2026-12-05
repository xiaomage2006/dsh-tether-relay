import { installMobileProxy } from '../lib/mobile.js';
let pass=0,fail=0;
const ok=(c,m)=>{ if(c){pass++;console.log('  OK  '+m);} else {fail++;console.log('  NG  '+m);} };
const PROJ={kind:'sequenced',asOfSeq:8306,values:{title:'甲',workingDirectory:'C:\\one'}};
const items=[{sessionId:'s1',cwd:'C:\\one',blank:false,projections:PROJ}];
let fullCalls=0;
const wire={ready:true,
  request:async(a,b)=>{
    if(a==='list'){ if(b?.lean) return {sessions:{items:items.map(({projections,...r})=>r)},archivedSessionIds:[]};
      fullCalls++; return {sessions:{items},archivedSessionIds:[]}; }
    return {};
  },
  page:async()=>({header:{id:'s1',cwd:'C:\\one'},records:[{event:{seq:400}},{event:{seq:401}}],cursor:401,hasMore:true}),
  read:async()=>({header:{id:'s1',cwd:'C:\\one'},events:[],cursor:-1}),
  list:async()=>items, diagWorkspaces:async()=>({workspaces:[]}), create:async()=>{}};
const ctx={sessions:{get:()=>undefined},emit:()=>{},
  sessionController:{list:async()=>({items:[],phase:'ready'}),create:async()=>({sessionId:'n'})},
  sessionQuery:{listSessions:async()=>({items:[]}),readSession:async()=>({events:[]}),
    read:async()=>({header:{},events:[],cursor:-1,inheritedEventCount:0}),
    observeSession:async()=>({header:{},events:[],cursor:-1,inheritedEventCount:0,retain(){return this},[Symbol.dispose](){}})},
  workspaceController:{follow:async function*(){await new Promise(()=>{});},
    create:async()=>({created:true,workspace:{workspaceId:'w1',title:'t'}}),rename:async()=>({})}};
const h=installMobileProxy(ctx,wire,{onAsk:()=>{}},()=>{});

console.log('[1] 预热不阻塞');
const t0=Date.now(); await h.refreshNow();
ok(Date.now()-t0<800,'refreshNow '+(Date.now()-t0)+'ms');
await new Promise(r=>setTimeout(r,400));

console.log('\n[2] 投影命中 /list');
const lease=await ctx.sessionQuery.observeSession('s1',{projectionMode:'all'});
ok(lease.projections?.asOfSeq===8306,'asOfSeq=8306');
ok(lease.projections?.values?.title==='甲','title 正确');
let e=null;try{if(lease.projections===undefined)throw new Error('projections-unavailable')}catch(x){e=x.message}
ok(e===null,'网关 projections() 不抛');
ok(fullCalls===1,'完整列表只 1 次（实际 '+fullCalls+'）');

console.log('\n[3] events 必须按 seq 对齐（这是历史加载失败的根因）');
ok(Array.isArray(lease.events),'events 是数组');
ok(lease.events.length===402,'长度 = 最大 seq+1 = 402（实际 '+lease.events.length+'）');
ok(lease.events[400]?.seq===400,'events[400].seq === 400');
ok(lease.events[401]?.seq===401,'events[401].seq === 401');
ok(lease.events[0]===undefined,'events[0] 是空洞');

console.log('\n[4] observation 形状齐备');
ok(lease.source==='prepared','source=prepared');
ok(lease.header?.id==='s1','header 带 id');
ok(lease.header?.cwd==='C:\\one','header 带 cwd');
ok(typeof lease.inheritedEventCount==='number','inheritedEventCount 有');
ok(typeof lease.retain==='function','retain 可调用');
ok(typeof lease[Symbol.dispose]==='function','dispose 可调用');

console.log('\n[5] retain 出的 lease 同样带投影');
const r2=lease.retain();
ok(r2.projections?.asOfSeq===8306,'retain 后仍有投影');
r2[Symbol.dispose]();

console.log('\n结果: '+pass+' 通过 / '+fail+' 失败');
process.exit(fail===0?0:1);
