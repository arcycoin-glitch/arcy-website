'use strict';
// Regression suite for unbounded, resumable Arc holder discovery (production incident: 14 jobs parked on
// HOLDER_RPC_DISCOVERY_SPAN_EXCEEDED). All chain access is simulated; storage is the real local implementation.
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const core=require('../lib/core'),reader=require('../lib/balance-reader'),F=require('../lib/holder-failure'),P=require('../lib/holder-progress');
const worker=require('../lib/holder-candidates'),storage=require('../lib/holder-storage'),refresh=require('../lib/holder-refresh');
const TRANSFER='0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const hex=n=>'0x'+BigInt(n).toString(16),pad=n=>'0x'+BigInt(n).toString(16).padStart(64,'0'),word=a=>'0x'+'0'.repeat(24)+a.slice(2);
const ZERO='0x'+'0'.repeat(40),W1='0x'+'a1'.repeat(20),W2='0x'+'b2'.repeat(20),W3='0x'+'c3'.repeat(20);
const A='0x'+'7e'.repeat(20),NAME=A+'-candidates',hash=n=>pad(BigInt(n)+1000000n);
const base=()=>[{block:7400,from:ZERO,to:W1,value:1000n},{block:8000,from:W1,to:W2,value:300n}];
function chain({head=250000,deploy=7321,transfers=base()}={}){
 const sim={head,deploy,transfers,logs:[],fail:null,anchor:null,duplicate:false,reads:[]};
 const balancesAt=b=>{const m=new Map();for(const t of sim.transfers)if(t.block<=b){if(t.from!==ZERO)m.set(t.from,(m.get(t.from)||0n)-t.value);m.set(t.to,(m.get(t.to)||0n)+t.value);}return m;};
 sim.balancesAt=balancesAt;
 sim.rpc=async(method,params)=>{
  if(method==='eth_chainId')return '0x13b2';
  if(method==='eth_blockNumber')return hex(sim.head);
  if(method==='eth_getBlockByNumber'){const n=Number(BigInt(params[0]));return sim.anchor?sim.anchor(n):{hash:hash(n)};}
  if(method==='eth_getCode')return Number(BigInt(params[1]))>=sim.deploy?'0x363d3d37':'0x';
  if(method==='eth_getLogs'){const q=params[0],from=Number(BigInt(q.fromBlock)),to=Number(BigInt(q.toBlock));
   assert.ok(to-from+1<=2000,'bounded window');if(sim.fail){const e=sim.fail(from,to);if(e)throw e;}
   sim.logs.push([from,to]);
   const out=sim.transfers.map((t,i)=>({...t,i})).filter(t=>t.block>=from&&t.block<=to).map(t=>({address:A,topics:[TRANSFER,word(t.from),word(t.to)],data:pad(t.value),blockHash:hash(t.block),logIndex:hex(t.i),blockNumber:hex(t.block),removed:false}));
   return sim.duplicate?[...out,...out]:out;}
  throw new Error('unexpected '+method);
 };
 return sim;
}
async function harness(sim,fn){
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'arcy-deep-')),before={...process.env},saved={json:core.json,rpc:core.rpc,call:core.call,context:core.context,balances:reader.balances};
 Object.assign(process.env,{ARC_INDEX_CACHE_DIR:dir,ARC_HOLDER_STORAGE:'local'});delete process.env.ARC_HOLDER_WORKER_RPC;
 core.json=async()=>{throw Object.assign(new Error('HTTP 522'),{httpStatus:522});};
 core.rpc=sim.rpc;core.context=async()=>({block:hex(sim.head)});
 core.call=async(to,data,block)=>pad([...sim.balancesAt(Number(BigInt(block))).values()].reduce((n,v)=>n+v,0n));
 reader.balances=async(t,addresses,block)=>{sim.reads.push(Number(BigInt(block)));const m=sim.balancesAt(Number(BigInt(block)));return {method:'fixture',values:addresses.map(x=>pad(m.get(x)||0n))};};
 F.explorerOk();P._reset();
 // Start past the explorer attempt: a checkpoint already switched to RPC discovery.
 await storage.save(NAME,{version:1,address:A,chainId:5042,startedAt:Date.now(),phase:'DISCOVER',offset:0,addresses:[],balances:[],balanceCursor:0,discoverySource:'RPC_LOGS'});
 try{return await fn();}finally{Object.assign(core,{json:saved.json,rpc:saved.rpc,call:saved.call,context:saved.context});reader.balances=saved.balances;F.explorerOk();P._reset();for(const k of Object.keys(process.env))if(!(k in before))delete process.env[k];Object.assign(process.env,before);await fs.rm(dir,{recursive:true,force:true});}
}
const slice=(pages=5)=>worker.advance(A,{budgetMs:5000,maxPages:pages});
async function finish(pages=50,max=200){for(let i=0;i<max;i++){const r=await slice(pages);if(r.value)return r;}assert.fail('did not complete');}

test('the page budget applies per slice: a long history advances a bounded amount and persists its cursor',()=>{
 const sim=chain();
 return harness(sim,async()=>{
  const r=await slice(5);assert.equal(r.value,null);assert.equal(sim.logs.length,5);
  const one=await storage.load(NAME);assert.equal(one.phase,'CATCHUP');assert.equal(one.catchupCursor,sim.logs.at(-1)[1]+1);
  await slice(5);assert.equal(sim.logs.length,10);
  assert.equal(await storage.snapshot(NAME),null,'nothing is published from a partial scan');
 });
});

test('restart recovery: a new process resumes at the persisted cursor, with no gap and no rescan',()=>{
 const sim=chain();
 return harness(sim,async()=>{
  await slice(7);const cursor=(await storage.load(NAME)).catchupCursor,n=sim.logs.length;
  const key=require.resolve('../lib/holder-candidates'),cached=require.cache[key];delete require.cache[key];
  try{await require(key).advance(A,{budgetMs:5000,maxPages:3});}finally{require.cache[key]=cached;}
  assert.equal(sim.logs[n][0],cursor);
  const r=await finish();assert.equal(r.value.holderCount,2);
  for(let i=1;i<sim.logs.length;i++)assert.equal(sim.logs[i][0],sim.logs[i-1][1]+1);
 });
});

test('chain growth during a long scan re-pins before READ; transfers after the first pin are included',()=>{
 const sim=chain();
 return harness(sim,async()=>{
  await slice(5);assert.equal((await storage.load(NAME)).block,hex(250000));
  sim.transfers.push({block:290000,from:W2,to:W3,value:100n});sim.head=300000;
  const r=await finish();
  assert.equal(r.value.block,hex(300000));assert.equal(r.value.holderCount,3);
  assert.ok(sim.reads.every(b=>b===300000),'no balance is read at the stale pin');
  assert.equal(r.value.evidence[0].anchor,hash(300000));
  for(let i=1;i<sim.logs.length;i++)assert.equal(sim.logs[i][0],sim.logs[i-1][1]+1);
 });
});

test('growth below the re-pin lag keeps the original pin',()=>{
 const sim=chain({head:40000});
 return harness(sim,async()=>{
  await slice(5);sim.head=45000;
  const r=await finish();assert.equal(r.value.block,hex(40000));
 });
});

test('RPC failures mid-scan leave the last durable cursor intact and the retry resumes there',()=>{
 const sim=chain();
 return harness(sim,async()=>{
  await slice(6);const before=await storage.load(NAME);
  for(const extra of [{code:'RPC_RATE_LIMIT'},{httpStatus:503},{name:'TimeoutError'}]){
   sim.fail=()=>Object.assign(new Error('fault'),extra);
   await assert.rejects(()=>slice(6));
   const after=await storage.load(NAME);
   assert.equal(after.catchupCursor,before.catchupCursor);assert.deepEqual(after.addresses,before.addresses);
  }
  sim.fail=null;const n=sim.logs.length;await slice(1);assert.equal(sim.logs[n][0],before.catchupCursor);
 });
});

for(const [label,answer] of [['null',null],['hashless',{}],['malformed',{hash:'0x12'}]])
test(`a ${label} anchor response is retryable and does not discard scan progress`,()=>{
 const sim=chain();
 return harness(sim,async()=>{
  await slice(6);const before=await storage.load(NAME);
  sim.anchor=()=>answer;
  await assert.rejects(()=>slice(6),{code:'BLOCK_ANCHOR_UNAVAILABLE'});
  assert.deepEqual(await storage.load(NAME),before);
  sim.anchor=null;assert.equal((await finish()).value.holderCount,2);
 });
});

test('reorg protection: a different well-formed hash at the pin still invalidates the scan',()=>{
 const sim=chain();
 return harness(sim,async()=>{
  await slice(6);
  sim.anchor=()=>({hash:'0x'+'ee'.repeat(32)});
  const r=await slice(6);assert.equal(r.reasonCode,'HOLDER_SNAPSHOT_ANCHOR_CHANGED');
  const s=await storage.load(NAME);assert.equal(s.phase,'DISCOVER');assert.equal(s.addresses.length,0);
 });
});

test('reorg of the old pin detected at re-pin time invalidates instead of re-pinning',()=>{
 const sim=chain({head:30000});
 return harness(sim,async()=>{
  await slice(3);let calls=0;
  sim.head=200000;
  sim.anchor=n=>({hash:n===30000&&++calls>1?'0x'+'ee'.repeat(32):hash(n)});
  let r;for(let i=0;i<20;i++){r=await slice(50);if(r.reasonCode==='HOLDER_SNAPSHOT_ANCHOR_CHANGED')break;}
  assert.equal(r.reasonCode,'HOLDER_SNAPSHOT_ANCHOR_CHANGED');assert.equal(await storage.snapshot(NAME),null);
 });
});

test('duplicate logs from the provider neither duplicate candidates nor change the reconciled result',()=>{
 const sim=chain();sim.duplicate=true;
 return harness(sim,async()=>{
  const r=await finish();assert.equal(r.value.holderCount,2);assert.equal(r.value.largestWalletPct,70);
  const s=await storage.load(NAME);assert.equal(new Set(s.addresses).size,s.addresses.length);
 });
});

test('checkpoint integrity: an invalid CATCHUP checkpoint cannot be saved over durable progress',()=>{
 const sim=chain();
 return harness(sim,async()=>{
  await slice(6);const good=await storage.load(NAME);
  for(const bad of [{...good,catchupCursor:good.catchupStart-1},{...good,catchupCursor:999999999},{...good,anchor:'0x12'},{...good,addresses:[W1,W1]}])
   await assert.rejects(()=>storage.save(NAME,bad),{code:'CORRUPTED_HOLDER_CHECKPOINT'});
  assert.deepEqual(await storage.load(NAME),good);
 });
});

test('a previously verified snapshot and its index survive a later deep scan of the same token',()=>{
 const sim=chain();
 return harness(sim,async()=>{
  const first=(await finish()).value;
  const published=await storage.snapshot(NAME);
  await storage.save(NAME,{version:1,address:A,chainId:5042,startedAt:Date.now(),phase:'DISCOVER',offset:0,addresses:[],balances:[],balanceCursor:0,discoverySource:'RPC_LOGS'});
  const kept=await storage.snapshot(NAME);
  assert.equal(kept.block,first.block);assert.deepEqual(kept.evidence,published.evidence);
  assert.equal((await storage.completedBalances(NAME,first.block)).get(W2),'300');
 });
});

test('a job parked on the retired span bound is pulled forward once, keeps FAILED until served, and then scans',()=>{
 const sim=chain();
 return harness(sim,async()=>{
  refresh._resetDurableSync();
  const later=Date.now()+12*3600000,OTHER='0x'+'9d'.repeat(20);
  await storage.setJob(A,{state:'FAILED',reasonCode:'HOLDER_RPC_DISCOVERY_SPAN_EXCEEDED',retryAt:later,span:33441504,maxSpan:19500000});
  await storage.setJob(OTHER,{state:'FAILED',reasonCode:'GETTER_REVERTED',retryAt:later});
  await storage.enqueue(A,later,true);await storage.enqueue(OTHER,later,true);
  const seen=[],real=worker.advance;
  worker.advance=async a=>{seen.push({a,job:(await storage.jobStatus(a)).state});return {value:null,reasonCode:'HOLDER_PINNED_RECONCILIATION_IN_PROGRESS'};};
  try{await refresh.run({limit:5,budgetMs:20000,incompleteDelayMs:5000});}finally{worker.advance=real;refresh._resetDurableSync();}
  assert.deepEqual(seen.map(x=>x.a),[A],'only the span-blocked job became due');
 });
});

test('deep scans beyond the slot limit are ordered after all other due tokens',()=>{
 P._reset();
 const deep=['1','2','3'].map(d=>'0x'+d.repeat(40)),light=['4','5'].map(d=>'0x'+d.repeat(40));
 for(const a of deep)P.note(a,{phase:'CATCHUP',block:hex(40000000),catchupCursor:1000000,addresses:[]});
 for(const a of light)P.note(a,{phase:'READ',balanceCursor:0,addresses:[W1]});
 const order=refresh.rank([...deep,...light],5,{fifoShare:0.4,starveMs:600000,deepSlots:1},Date.now()).map(x=>x.a);
 assert.equal(order.length,5);
 assert.deepEqual(new Set(order.slice(0,3)),new Set([deep[0],...light]));
 assert.deepEqual(new Set(order.slice(3)),new Set(deep.slice(1)));
 P._reset();
});

test('no re-pin livelock: head growing by more than the lag between every visit still reaches READ and COMPLETE',()=>{
 const sim=chain();
 return harness(sim,async()=>{
  let r,pins=new Set();
  for(let i=0;i<60;i++){r=await slice(50);if(r.value)break;const s=await storage.load(NAME);if(s?.block)pins.add(s.block);sim.head+=25000;}
  assert.ok(r.value,'completed');assert.ok(pins.size<=2,'at most one re-pin');
 });
});

test('a null anchor during TAIL or a fresh-snapshot check never deletes the verified COMPLETE snapshot',()=>{
 const sim=chain({head:20000});
 return harness(sim,async()=>{
  const first=(await finish()).value,done=await storage.load(NAME);
  sim.anchor=()=>null;
  assert.equal((await slice()).value.block,first.block,'served, not invalidated');
  assert.equal((await storage.snapshot(NAME)).block,first.block);
  const realNow=Date.now;Date.now=()=>realNow()+660000;
  try{
   const r=await slice();assert.equal(r.value.block,first.block);assert.equal(r.value.snapshot.freshness,'STALE');
   assert.equal((await storage.snapshot(NAME)).block,first.block);
   assert.deepEqual((await storage.load(NAME)).addresses,done.addresses);
  }finally{Date.now=realNow;}
 });
});
