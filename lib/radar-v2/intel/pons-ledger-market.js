'use strict';
// ARCY Radar — Pons ledger market discovery (builder only).
// The launch ledger holds contracts whose Pons factory membership was verified on-chain (immutable). Until now such a launch was
// only evaluated when a provider window happened to list it. This reads the current DEX Screener market of every ledger contract
// not already in the intake (batched, exact chain + exact base token) and returns those that clear the SAME depth and activity
// gates as everything else. No value is estimated; a failed batch is reported and its contracts are simply not discovered.
const {G}=require('./mandatory-gates');
const ADDRESS=/^0x[0-9a-f]{40}$/;
const BATCH=20; // the batched endpoint returns a bounded pair set: smaller batches keep multi-pool tokens from crowding others out
const finite=v=>typeof v==='number'&&Number.isFinite(v);
const sum=(rows,f)=>{const v=rows.map(f).filter(finite);return v.length?v.reduce((a,b)=>a+b,0):null;};
async function discover({ledger,existing=new Set(),floor,fetcher,now,dexTokens,maxLookups=600,maxCandidates=40}){
 const report={ledgerSize:ledger.size,queried:0,dexCalls:0,failedBatches:0,withMarket:0,accepted:0,rejected:{}};
 const reject=why=>{report.rejected[why]=(report.rejected[why]||0)+1;};
 // newest verifications first; deterministic
 const ask=[...ledger.entries()].filter(([a])=>ADDRESS.test(a)&&!existing.has(a))
  .sort((x,y)=>Date.parse(y[1].verifiedAt)-Date.parse(x[1].verifiedAt)||x[0].localeCompare(y[0])).slice(0,maxLookups);
 const found=[];let consecutive=0;
 for(let i=0;i<ask.length;i+=BATCH){
  if(consecutive>=2){report.stopped='PROVIDER_FAILING';break;} // outage / rate limit: stop spending calls
  const part=ask.slice(i,i+BATCH);let m;
  try{report.dexCalls++;m=await dexTokens('pons',part.map(x=>x[0]),{fetcher,now});consecutive=0;}
  catch(e){report.failedBatches++;consecutive++;report.lastError=e.code||'DEX_UNAVAILABLE';continue;}
  report.queried+=part.length;
  for(const [address,launch] of part){
   const base=(m.get(address)||[]).filter(x=>x.side==='base'&&x.token===address);
   if(!base.length){reject('NO_DEX_MARKET');continue;}
   report.withMarket++;
   const best=base.reduce((a,x)=>(!a||(x.liquidityUsd||0)>(a.liquidityUsd||0))?x:a,null);
   const liquidity=sum(base,x=>x.liquidityUsd),volume=sum(base,x=>x.volume24hUsd);
   if(!finite(best.priceUsd)||best.priceUsd<=0){reject('PRICE_NOT_OBSERVED');continue;}
   if(!finite(liquidity)||liquidity<floor){reject('INSUFFICIENT_LIQUIDITY');continue;}
   if(!finite(volume)||volume<G.MIN_VOLUME_24H){reject('INSUFFICIENT_TRADING_ACTIVITY');continue;}
   if(!best.baseSymbol){reject('SYMBOL_NOT_REPORTED');continue;}
   const buys=sum(base,x=>x.txnWindows?.h24?.buys),sells=sum(base,x=>x.txnWindows?.h24?.sells);
   const vw=w=>sum(base,x=>x.volumeWindows?.[w]),tw=w=>sum(base,x=>finite(x.txnWindows?.[w]?.buys)&&finite(x.txnWindows?.[w]?.sells)?x.txnWindows[w].buys+x.txnWindows[w].sells:null);
   found.push({address,chainId:4663,network:'pons',symbol:best.baseSymbol,name:best.baseName||best.baseSymbol,
    pool:best.pair,dex:best.dexId,quote:best.quoteAddress?{address:best.quoteAddress}:null,dexUrl:best.url,
    priceUsd:best.priceUsd,liquidityUsd:liquidity,volume24hUsd:volume,change24hPct:best.change24hPct,
    fdvUsd:best.fdvUsd??null,marketCapUsd:best.marketCapUsd??null,poolCreatedAt:best.pairCreatedAt||null,buys24h:buys,sells24h:sells,
    poolCount:base.length,logo:best.logo?{url:best.logo,source:'DEX Screener'}:null,
    activity:{source:'DEX Screener pair windows (summed over this contract’s base pairs)',volumeUsd:{h1:vw('h1'),h6:vw('h6'),h24:vw('h24')},
     trades:{h1:tw('h1'),h6:tw('h6'),h24:tw('h24')},buyers:{h24:null},sellers:{h24:null}},
    officialLinks:{websites:[...new Set(base.flatMap(x=>x.links?.websites||[]))].slice(0,3),socials:base.flatMap(x=>x.links?.socials||[]).slice(0,4)},
    launch:{status:'ONCHAIN_VERIFIED',factory:launch.factory,source:'PONS_FACTORY_LEDGER',verifiedAt:launch.verifiedAt},
    radarAsOf:new Date(now).toISOString(),radarFreshness:'FRESH',
    v3:{stage:'BUILDER_CROSS_CHECKED',originalStage:'PONS_LEDGER_MARKET',gates:[],
     verification:{crossCheck:null,fields:{priceUsd:'SOURCE_REPORTED',volume24hUsd:'SOURCE_REPORTED',liquidityUsd:'SOURCE_REPORTED',
      poolCreatedAt:best.pairCreatedAt?'SOURCE_REPORTED':'NOT_VERIFIED',change24hPct:finite(best.change24hPct)?'SOURCE_REPORTED':'NOT_VERIFIED'},sourcesDisagree:false,pairCount:base.length}},
    provenance:['PONS_LEDGER_MARKET']});
  }
 }
 found.sort((a,b)=>b.liquidityUsd-a.liquidityUsd||a.address.localeCompare(b.address));
 const rows=found.slice(0,maxCandidates);report.accepted=rows.length;
 if(found.length>rows.length)report.rejected.CANDIDATE_CAP=found.length-rows.length;
 return {rows,report};
}
module.exports={discover,BATCH};
