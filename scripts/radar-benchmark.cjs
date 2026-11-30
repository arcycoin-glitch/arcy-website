#!/usr/bin/env node
'use strict';
// Reproducible Radar benchmark from published snapshot files only (no network).
// Usage: node scripts/radar-benchmark.cjs snapshot.json [newer.json ...]  -> one JSON summary per file + top-10 overlap.
const fs=require('node:fs');
const NETWORKS=['arc','ethereum','robinhood','pons'];
const FIELDS=['priceUsd','liquidityUsd','volume24hUsd','change24hPct','marketCapUsd','fdvUsd','poolCreatedAt','buys24h','sells24h'];
const finite=v=>typeof v==='number'&&Number.isFinite(v);
const present=(r,f)=>f==='poolCreatedAt'?Number.isFinite(Date.parse(r[f]||'')):finite(r[f]);
const count=(a,f)=>a.reduce((m,x)=>{const k=f(x)??'NONE';m[k]=(m[k]||0)+1;return m;},{});
function summarize(snap){
 const sections={},seen=new Map();
 for(const n of NETWORKS){
  const s=snap.sections?.[n]||{},rows=s.rows||[];
  for(const r of rows){const k=r.chainId+':'+r.address;seen.set(k,(seen.get(k)||0)+1);}
  const cells=rows.length*FIELDS.length,usable=rows.reduce((t,r)=>t+FIELDS.filter(f=>present(r,f)).length,0);
  const rank=r=>r.opportunity?.researchRank||{};
  sections[n]={status:s.status||'MISSING',discovered:s.funnel?.v3?.uniqueCandidates??null,evaluated:s.counts?.candidates??null,
   eligible:s.display?.v6Funnel?.securityEligible??null,shown:rows.length,
   rejected:s.counts&&s.display?.v6Funnel?s.counts.candidates-s.display.v6Funnel.securityEligible:null,
   rejectedByReason:s.display?.customVetoes?.byReason||null,tiers:count(rows,r=>rank(r).tier),
   // usable = a value was observed; NOT the same as independently verified
   usableFieldPct:cells?+(100*usable/cells).toFixed(1):null,missingByField:Object.fromEntries(FIELDS.map(f=>[f,rows.filter(r=>!present(r,f)).length]).filter(x=>x[1])),
   crossVerifiedMarketFields:rows.reduce((t,r)=>t+['priceUsd','volume24hUsd','liquidityUsd','change24hPct'].filter(f=>r.fields?.[f]?.status==='CROSS_VERIFIED').length,0),
   crossVerifiedMarketCells:rows.length*4,
   withDailyHistory:rows.filter(r=>(r.opportunity?.compression?.days||0)>=21).length};
 }
 return {generatedAt:snap.generatedAt,engineCommit:snap.engineCommit,sections,
  duplicates:[...seen.values()].filter(v=>v>1).length,
  ponsRobinhoodOverlap:(snap.sections?.robinhood?.rows||[]).filter(r=>(snap.sections?.pons?.rows||[]).some(p=>p.address===r.address)).length,
  rpcRequests:snap.cost?.rpc?Object.values(snap.cost.rpc).reduce((a,b)=>a+b,0):null,httpRequests:snap.cost?.httpUsed??null,
  refreshMs:snap.run?.elapsedMs??null,peakRssMb:snap.run?.peakRssMb??null,ponsExpansion:snap.v6Sources?.ponsExpansion||null,ohlcv:snap.v6Sources?.ohlcv||null};
}
function overlap(a,b){
 return Object.fromEntries(NETWORKS.map(n=>{const x=new Set((a.sections?.[n]?.rows||[]).map(r=>r.address)),y=(b.sections?.[n]?.rows||[]).map(r=>r.address);
  return [n,{kept:y.filter(v=>x.has(v)).length,of:y.length}];}));
}
module.exports={summarize,overlap,FIELDS};
if(require.main===module){
 const docs=process.argv.slice(2).map(f=>JSON.parse(fs.readFileSync(f,'utf8')));
 if(!docs.length){console.error('USAGE: radar-benchmark.cjs snapshot.json [more.json]');process.exit(2);}
 console.log(JSON.stringify({runs:docs.map(summarize),overlap:docs.slice(1).map((d,i)=>overlap(docs[i],d))},null,1));
}
