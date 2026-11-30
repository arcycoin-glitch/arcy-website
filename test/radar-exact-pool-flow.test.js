'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),F=require('../lib/radar-v2/intel/pool-flow'),CF=require('../lib/radar-v2/intel/custom-filter');
const A='0x'+'1'.repeat(40),B='0x'+'2'.repeat(40),P='0x'+'3'.repeat(40),FACT='0x'+'4'.repeat(40),H='0x'+'a'.repeat(64),Z='0x'+'0'.repeat(64),ZERO='0x'+'0'.repeat(40);
const w=n=>BigInt.asUintN(256,BigInt(n)).toString(16).padStart(64,'0');
const hex=n=>'0x'+BigInt(n).toString(16);
const id=(kind='V3')=>({ok:true,kind,emitter:P,pool:kind==='V4'?H:P,factory:FACT,token0:A,token1:B,hooks:ZERO});
function log(kind,n,amounts,over={}){
 return {address:P,topics:[F.TOPICS[kind],kind==='V4'?H:Z,Z],transactionHash:'0x'+w(n),blockNumber:'0x10',logIndex:hex(n),data:'0x'+amounts.map(w).join(''),...over};
}
const v3=(n,a,b,over)=>log('V3',n,[a,b,1,1,0],over);
const agg=(logs,i=id(),token=A)=>F.aggregate(logs,{id:i,token,from:10,to:20});
test('V3 exact quote deltas distinguish amount from count, including token1 orientation',()=>{
 const logs=[v3(1,-1,100),v3(2,20,-5),v3(3,20,-5)];
 const f=agg(logs);assert.equal(f.buyTransactions,1);assert.equal(f.sellTransactions,2);assert.equal(f.netQuoteRaw,'90');assert.equal(f.netShare,0.8181);
 assert.equal(agg(logs,id(),B).netQuoteRaw,'39');
});
test('V2 and V4 event signs are decoded without applying V3 sign to V4',()=>{
 assert.equal(agg([log('V2',1,[0,100,10,0])],id('V2')).netQuoteRaw,'100');
 assert.equal(agg([log('V4',1,[10,-100,1,1,0,100])],id('V4')).netQuoteRaw,'100');
 assert.equal(agg([log('V4',1,[10,-100,1,1,0,100])],{...id('V4'),hooks:'0x'+'0'.repeat(39)+'8'}),null);
});
test('foreign, malformed, duplicate and removed logs fail closed',()=>{
 for(const x of [{address:A},{removed:true},{data:'0x01'},{blockNumber:'0x30'},{topics:[Z,Z,Z]},{transactionHash:'0x12'}])assert.equal(agg([v3(1,-1,100,x)]),null);
 assert.equal(agg([v3(1,-1,100),v3(1,-1,100)]),null);
 assert.equal(agg([v3(1,-1,-100)]),null);
 assert.equal(agg([]).netShare,null);
});
test('mixed transactions are not independent buy/sell evidence',()=>{
 const a=v3(1,-1,100),b=v3(2,1,-90,{transactionHash:a.transactionHash});
 const f=agg([a,b]);assert.equal(f.mixedTransactions,1);assert.equal(f.buyTransactions,0);assert.equal(f.sellTransactions,0);assert.equal(f.mixedTransactionShare,1);
});
test('inspect binds canonical factory and pinned window, no logs on factory mismatch',async()=>{
 const calls=[],window={complete:true,fromBlock:10,toBlock:20,endTimestamp:1800000000};
 const call=async(m,p)=>{calls.push([m,p]);if(m==='eth_getLogs')return [v3(1,-1,100)];return p[0].to===P?'0x'+w(3000):'0x'+P.slice(2).padStart(64,'0');};
 const out=await F.inspect({call,id:id(),token:A,window,span:5,chainId:1});
 assert.equal(out.fromBlock,16);assert.equal(out.toBlock,20);assert.equal(calls.length,3);assert.equal(calls[0][1][1],'0x14');
 const bad=await F.inspect({call:async()=> '0x'+w(1),id:id(),token:A,window,span:5,chainId:1});assert.equal(bad,null);
});
test('only fresh matching and distributed pressure changes existing participation by at most 2 points',()=>{
 const now=Date.parse('2026-11-28T12:00:00Z'),base={network:'ethereum',chainId:1,address:A,pool:P,snapshotNow:now,
  liquidityUsd:100000,volume24hUsd:50000,buys24h:50,sells24h:50,trades24h:100,change24hPct:0,
  evidenceSummary:{demand:{distinctBuyers:80,cluster:'REVIEWED_NO_CONCENTRATION',wash:'REVIEWED_NO_SELF_TRADE'}}};
 const flow={version:'arcy-exact-pool-flow-1',status:'COMPLETE_BLOCK_WINDOW',scope:'EXACT_POOL_CORE_SWAPS',chainId:1,token:A,pool:P,notWalletFlow:true,asOf:new Date(now).toISOString(),netShare:0.5,topTransactionShare:0.2,mixedTransactionShare:0,buyTransactions:5,sellTransactions:3};
 const row=x=>({...base,evidenceSummary:{...base.evidenceSummary,poolFlow:x}});
 const orig=CF.compute(base),pos=CF.compute(row(flow)),neg=CF.compute(row({...flow,netShare:-0.5}));
 assert.ok(pos.score>orig.score&&orig.score>neg.score);assert.ok(pos.score-orig.score<=2);
 for(const x of [{token:B},{pool:H},{chainId:4663},{topTransactionShare:0.9},{mixedTransactionShare:0.8},{asOf:'2020-01-01'},{netShare:2}])assert.equal(CF.compute(row({...flow,...x})).score,orig.score);
 const unknown={...row(flow),evidenceSummary:{poolFlow:flow}};assert.equal(CF.compute(unknown).score,CF.compute({...unknown,evidenceSummary:{}}).score);
});
