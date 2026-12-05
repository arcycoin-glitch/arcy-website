'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fees=require('../search/server/lib/mechanics-pons-fees');
const ui=require('../search/research-cards-readable');
const {PONS}=require('../lib/radar-v2/sources');
const keccak=require('../lib/keccak');
const A='0x'+'1'.repeat(40),B='0x'+'2'.repeat(40),C='0x'+'3'.repeat(40),block='0x123';
const w=n=>typeof n==='string'&&n.startsWith('0x')?n.slice(2).padStart(64,'0'):BigInt(n).toString(16).padStart(64,'0');
const tuple=a=>'0x'+a.map(w).join('');
const sel=s=>keccak(Buffer.from(s)).slice(0,10);
const factory=PONS.factories.find(f=>PONS.versions[f]==='v2');
const launch=(phase=0,tax=200)=>tuple([A,B,C,C,C,1000,0,60,tax,1,phase,0,0,0,1]);
function rpcFor({phase=0,tax=200,curveTax=tax,base=100,bad=false}={}){
 return async(method,[call,b])=>{
  assert.equal(method,'eth_call');assert.equal(b,block);
  if(call.data.startsWith(sel('getLaunchedToken(address)')))return call.to===factory?(bad?launch(phase,tax).replace(A.slice(2),C.slice(2)):launch(phase,tax)):tuple(Array(13).fill(0));
  if(call.to===B&&call.data===sel('feeBps()'))return tuple([base]);
  if(call.to===B&&call.data===sel('creatorTaxBps()'))return tuple([curveTax]);
  if(call.to===factory&&call.data.startsWith(sel('getLaunchFeePolicy(address)')))return tuple([C,1000,0,100,0]);
  throw Error('unexpected call');
 };
}
const opt=rpc=>({network:'robinhood',address:A,block,rpc});
test('pons v2 reports exact launch configuration but not a universal execution fee',async()=>{
 const f=await fees.inspect(opt(rpcFor()));assert.equal(f.value.baseFeeBps,'100');assert.equal(f.value.creatorTaxBps,'200');
 assert.equal(f.value.ordinaryCurveFeeBps,'300');assert.equal(f.value.totalExecutionFeeStatus,'NOT_VERIFIED');
 const g=await fees.inspect(opt(rpcFor({phase:2})));assert.equal(g.value.ordinaryCurveFeeBps,null);assert.equal(g.value.hookFeeBps,'100');
});
test('an unavailable curve getter leaves its rate and the sum unknown while preserving other configuration',async()=>{
 const rpc=rpcFor();
 for(const [method,missing,known] of [['feeBps()','baseFeeBps','creatorTaxBps'],['creatorTaxBps()','creatorTaxBps','baseFeeBps']]){
  const f=await fees.inspect(opt((name,params)=>{
   if(params[0].to===B&&params[0].data===sel(method))throw Error('unavailable');
   return rpc(name,params);
  }));
  assert.equal(f.value[missing],null);
  assert.match(f.value[known],/^(100|200)$/);
  assert.equal(f.value.hookFeeBps,'100');
  assert.equal(f.value.ordinaryCurveFeeBps,null);
 }
});
test('wrong identity, mismatch, excessive fees and non-Robinhood fail closed',async()=>{
 for(const p of [{bad:true},{curveTax:201},{base:10001},{tax:1001}])assert.equal(await fees.inspect(opt(rpcFor(p))),null);
 assert.equal(await fees.inspect({...opt(()=>{throw Error('no calls')}),network:'ethereum'}),null);
});
test('fee UI explicitly separates unknown external cost even for 0% on all networks',()=>{
 for(const chainId of [1,5042,4663]){
 const f={chainId,freshness:{block},evidence:[{evidenceType:'FEE_ATTRIBUTION',chainId,address:A,block,fees:{TOKEN_CONTRACT_TAX:{verificationStatus:'VERIFIED',value:{buy:'0',sell:'0',transfer:'0',denominator:'100'}}}}]};
 const lines=ui.feeDetails({fields:{tradingTaxes:f}});assert.match(lines[0],/Token sözleşmesi.*%0/);assert.match(lines.at(-1),/NOT VERIFIED/);
 }
 assert.equal(ui.feeDetails({fields:{tradingTaxes:{value:'Buy 0% · Sell 0% · Transfer 0%'}}}).length,1);
});
test('launch config is shown only for same-block evidence, not a stale or mismatched token',async()=>{
 const launchpadFees=await fees.inspect(opt(rpcFor()));
 const f={chainId:4663,freshness:{block},evidence:[{chainId:4663,address:A,block}]};
 const card={fields:{tradingTaxes:f},supplementary:{launchpadFees}};
 assert.match(ui.feeDetails(card).join(' '),/creator tax %2/);
 f.evidence[0].address=C;assert.doesNotMatch(ui.feeDetails(card).join(' '),/creator tax/);
});

test('report formatter retains launch fee supplementary evidence without counting a fifth metric',async()=>{
 const {formatCard}=require('../search/server/lib/data-engine');
 const {chain}=require('../search/server/lib/chains');
 const launchpadFees=await fees.inspect(opt(rpcFor()));
 const raw={fields:{},supplementary:{launchpadFees}};
 const context={address:A,block};
 const out=formatCard('mechanics',raw,chain('robinhood'),context);
 assert.equal(Object.keys(out.fields).length,4);
 assert.equal(out.supplementary.launchpadFees.value.creatorTaxBps,'200');
 const wrong=formatCard('mechanics',raw,chain('robinhood'),{address:A,block:'0x124'});
 assert.equal(wrong.supplementary.launchpadFees.value,null);
});
