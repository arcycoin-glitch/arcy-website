'use strict';
// Exact-pool core Swap pressure, in raw quote units. Never market-wide USD,
// wallet attribution, deposits/withdrawals or a prediction. V4 hooks which
// return custom accounting deltas are excluded rather than estimated.
// V3 amounts are pool deltas; V4 amounts are caller deltas (opposite sign).
// Reference: github.com/Uniswap/v3-core/blob/main/contracts/interfaces/pool/IUniswapV3PoolEvents.sol
// Reference: github.com/Uniswap/v4-core/blob/main/src/interfaces/IPoolManager.sol
const keccak=require('../../keccak');
const topic=s=>keccak(Buffer.from(s)).toLowerCase();
const selector=s=>topic(s).slice(0,10);
const TOPICS=Object.freeze({V2:topic('Swap(address,uint256,uint256,uint256,uint256,address)'),V3:topic('Swap(address,address,int256,int256,uint160,uint128,int24)'),V4:topic('Swap(bytes32,address,int128,int128,uint160,uint128,int24,uint24)')});
const ADDR=/^0x[0-9a-f]{40}$/i,HASH=/^0x[0-9a-f]{64}$/i,HEX=/^0x[0-9a-f]+$/i;
const zero='0x'+'0'.repeat(40),word=a=>a.slice(2).padStart(64,'0'),hex=n=>'0x'+BigInt(n).toString(16);
const abs=n=>n<0n?-n:n;
const signed=(v,bits)=>{const x=BigInt('0x'+v),m=1n<<BigInt(bits),mask=m-1n,l=x&mask,n=l>=m/2n?l-m:l;return x===BigInt.asUintN(256,n)?n:null;};
const ratio=(n,d)=>d>0n?Number(n*10000n/d)/10000:null;
function validId(id,token){
 return id?.ok===true&&['V2','V3','V4'].includes(id.kind)&&ADDR.test(id.emitter||'')&&
 ADDR.test(id.token0||'')&&ADDR.test(id.token1||'')&&id.token0!==id.token1&&[id.token0,id.token1].includes(token)&&
 (id.kind==='V4'?HASH.test(id.pool||'')&&ADDR.test(id.hooks||'')&&(BigInt(id.hooks)&12n)===0n:ADDR.test(id.pool||'')&&id.pool===id.emitter&&ADDR.test(id.factory||''));
}
async function canonical(call,id,to){
 if(id.kind==='V4')return true; // identify() already recomputed the exact PoolId from the reviewed PositionManager.
 let args=word(id.token0)+word(id.token1),sig='getPair(address,address)';
 if(id.kind==='V3'){
  const fee=await call('eth_call',[{to:id.pool,data:selector('fee()')},hex(to)]);
  if(typeof fee!=='string'||!/^0x[0-9a-f]{64}$/i.test(fee)||BigInt(fee)>1000000n)return false;
  args+=fee.slice(2);sig='getPool(address,address,uint24)';
 }
 const result=await call('eth_call',[{to:id.factory,data:selector(sig)+args},hex(to)]);
 return typeof result==='string'&&/^0x0{24}[0-9a-f]{40}$/i.test(result)&&'0x'+result.slice(-40).toLowerCase()===id.pool;
}
function aggregate(logs,{id,token,from,to}){
 if(!validId(id,token)||!Array.isArray(logs)||logs.length>5000||!Number.isSafeInteger(from)||!Number.isSafeInteger(to)||from<1||to<from)return null;
 const tx=new Map(),seen=new Set();let buy=0n,sell=0n;
 const token0=id.token0===token,quote=token0?id.token1:id.token0;
 const sizes={V2:256,V3:320,V4:384};
 for(const l of logs){
  if(!l||l.removed===true||String(l.address).toLowerCase()!==id.emitter.toLowerCase()||
   !Array.isArray(l.topics)||l.topics.length!==3||!l.topics.every(t=>HASH.test(t))||l.topics[0].toLowerCase()!==TOPICS[id.kind]||
   (id.kind==='V4'&&l.topics[1].toLowerCase()!==id.pool)||!HASH.test(l.transactionHash||'')||
   !HEX.test(l.blockNumber||'')||!HEX.test(l.logIndex||'')||BigInt(l.blockNumber)<BigInt(from)||BigInt(l.blockNumber)>BigInt(to)||
   typeof l.data!=='string'||!new RegExp('^0x[0-9a-f]{'+sizes[id.kind]+'}$','i').test(l.data))return null;
  const h=l.transactionHash.toLowerCase(),key=h+':'+BigInt(l.logIndex).toString();if(seen.has(key))return null;seen.add(key);
  const words=l.data.slice(2).match(/.{64}/g);
  let a,b;
  if(id.kind==='V2'){
   const [i0,i1,o0,o1]=words.map(w=>BigInt('0x'+w));
   // Flash/composite same-asset movements are ambiguous.
   if((i0>0n&&o0>0n)||(i1>0n&&o1>0n))return null;
   a=i0-o0;b=i1-o1;
  }else{
   a=signed(words[0],id.kind==='V4'?128:256);b=signed(words[1],id.kind==='V4'?128:256);
   if(a===null||b===null)return null;
   if(id.kind==='V4'){a=-a;b=-b;}
  }
  // Both signs must describe a real exchange; zero/one-sided events are not
  // manufactured into directional demand.
  if(a===0n||b===0n||(a>0n)===(b>0n))return null;
  const target=token0?a:b,q=token0?b:a,isBuy=target<0n;
  if(isBuy)buy+=abs(q);else sell+=abs(q);
  const prev=tx.get(h)||{buy:0n,sell:0n};
  if(isBuy)prev.buy+=abs(q);else prev.sell+=abs(q);
  tx.set(h,prev);
 }
 let buyTx=0,sellTx=0,mixedTx=0,top=0n,mixed=0n;
 for(const x of tx.values()){
  const gross=x.buy+x.sell;if(gross>top)top=gross;
  if(x.buy&&x.sell){mixedTx++;mixed+=gross;}else if(x.buy)buyTx++;else if(x.sell)sellTx++;
 }
 const gross=buy+sell;
 return {version:'arcy-exact-pool-flow-1',status:'COMPLETE_BLOCK_WINDOW',scope:'EXACT_POOL_CORE_SWAPS',pool:id.pool,quote,fromBlock:from,toBlock:to,
  buyQuoteRaw:buy.toString(),sellQuoteRaw:sell.toString(),netQuoteRaw:(buy-sell).toString(),netShare:ratio(buy-sell,gross),
  topTransactionShare:ratio(top,gross),mixedTransactionShare:ratio(mixed,gross),buyTransactions:buyTx,sellTransactions:sellTx,mixedTransactions:mixedTx,swapCount:logs.length,
  notWalletFlow:true,notForecast:true};
}
async function swapWindow(call,demandWindow,span){
 if(Number.isSafeInteger(demandWindow?.toBlock)&&Number.isSafeInteger(demandWindow?.fromBlock)&&Number.isSafeInteger(demandWindow?.endTimestamp))
  return {...demandWindow,complete:true};
 const head=await call('eth_getBlockByNumber',['latest',false]);
 if(!HEX.test(head?.number||'')||!HEX.test(head?.timestamp||''))return null;
 const toBlock=Number(BigInt(head.number)),endTimestamp=Number(BigInt(head.timestamp));
 return {toBlock,fromBlock:Math.max(1,toBlock-span+1),endTimestamp,complete:true};
}
async function inspect({call,id,token,window,span,chainId}){
 if(!validId(id,token)||window?.complete!==true||!Number.isSafeInteger(window.toBlock)||!Number.isSafeInteger(window.fromBlock)||
 !Number.isSafeInteger(span)||span<1||!Number.isSafeInteger(window.endTimestamp)||window.endTimestamp<1)return null;
 const to=window.toBlock,from=Math.max(window.fromBlock,to-span+1);
 if(!await canonical(call,id,to))return null;
 const topics=id.kind==='V4'?[TOPICS.V4,id.pool]:[TOPICS[id.kind]];
 const logs=await call('eth_getLogs',[{address:id.emitter,topics,fromBlock:hex(from),toBlock:hex(to)}]);
 const result=aggregate(logs,{id,token,from,to});
 return result?{...result,chainId,token,asOf:new Date(window.endTimestamp*1000).toISOString()}:null;
}
// Only a recent, exact-identity, sufficiently distributed sample may influence
// existing participation. No inference of distinct humans, no new hard veto.
function usable(row){
 const f=row?.evidenceSummary?.poolFlow,now=row?.flowObservedAt??row?.snapshotNow,at=Date.parse(f?.asOf||'');
 if(f?.version!=='arcy-exact-pool-flow-1'||f.status!=='COMPLETE_BLOCK_WINDOW'||f.scope!=='EXACT_POOL_CORE_SWAPS'||
 f.chainId!==row.chainId||f.token!==row.address||f.pool!==row.pool||f.notWalletFlow!==true||
 !Number.isFinite(now)||!Number.isFinite(at)||at>now+60000||now-at>90*60000||
 !Number.isFinite(f.netShare)||Math.abs(f.netShare)>1||!Number.isFinite(f.topTransactionShare)||f.topTransactionShare<0||f.topTransactionShare>0.5||
 !Number.isFinite(f.mixedTransactionShare)||f.mixedTransactionShare<0||f.mixedTransactionShare>0.2||
 !Number.isSafeInteger(f.buyTransactions)||!Number.isSafeInteger(f.sellTransactions)||f.buyTransactions<0||f.sellTransactions<0||f.buyTransactions+f.sellTransactions<5)return null;
 return f;
}
module.exports={TOPICS,aggregate,inspect,usable,swapWindow};
