'use strict';
// Mandatory quality gates, A/B/C tiers, early-momentum observations, artificial-activity indicators, Pons ledger discovery.
const test=require('node:test'),assert=require('node:assert/strict');
const CF=require('../lib/radar-v2/intel/custom-filter'),Q=require('../lib/radar-v2/intel/mandatory-gates'),MO=require('../lib/radar-v2/intel/momentum');
const CX=require('../lib/radar-v2/intel/compression'),INT=require('../lib/radar-v2/intel/integrity'),MM=require('../lib/radar-v2/intel/market-memory');
const E=require('../lib/radar-v2/intel/engine'),S=require('../lib/radar-v2/v4-snapshot'),PL=require('../lib/radar-v2/intel/pons-ledger-market');
const BM=require('../scripts/radar-benchmark.cjs');
const NOW=Date.parse('2026-11-30T09:00:00Z'),DAY=86400000,A=n=>'0x'+n.toString(16).padStart(40,'0');
// completed daily candles ending yesterday; close(i,n) and volume(i,n) shape the series
const series=(n=40,close=()=>1,vol=()=>100000)=>CX.fromOhlcv(Array.from({length:n},(_,i)=>{const t=(Math.floor(NOW/DAY)-n+i)*86400,c=close(i,n);
 return [t,c,c*1.01,c*0.99,c,vol(i,n)];}));
const coiled=(i,n)=>i<n-10?1+(i%2?0.09:-0.09):1+(i%2?0.008:-0.008);
const rising=(i,n)=>i>=n-3?220000:100000;
const r=(n,o={})=>({key:'1:'+A(n),network:'ethereum',chainId:1,address:A(n),symbol:'T'+n,name:'Token '+n,
 category:{category:'EARLY_STAGE_CANDIDATE'},eligibility:'REVIEW',reasons:[],risk:[],discoveryClass:'QUALIFIED',marketObserved:true,
 poolCreatedAt:new Date(NOW-90*DAY).toISOString(),snapshotNow:NOW,radarAsOf:new Date(NOW-60000).toISOString(),radarFreshness:'FRESH',
 priceUsd:1,liquidityUsd:900000,volume24hUsd:220000,change24hPct:2,trades24h:300,buys24h:170,sells24h:130,marketCapUsd:2e7,fdvUsd:2.4e7,
 universe:{identity:{status:'TWO_SOURCE_SYMBOL_MATCH'}},officialLinks:{websites:['https://project.example'],socials:[]},
 history:{observations:6,flags:[],drawdownFromPeakPct:-20},evidenceConfidence:{score:0.4,missing:[]},opportunity:{score:25,dimensions:{},flags:[]},...o});
// the project's own site publishes the exact contract (a strong profile that selection re-derives from this evidence)
const official={dossier:{status:'PARTIAL_EVIDENCE',siteShowsExactAddress:true,officialSite:'https://project.example'}};
const early=(n,o={})=>{const x=r(n,{...official,ohlcvSeries:series(40,coiled,rising),...o});x.compression=o.compression||CX.compute({series:x.ohlcvSeries,liquidityUsd:x.liquidityUsd,floor:200000,now:NOW});return x;};
const sel=(rows,o={})=>E.selectDisplay(rows,{network:'ethereum',now:NOW,filterB:false,customFilter:true,...o});

test('QT-1: compression with expanding volume before the move is CREDIBLE; quiet price or low volume alone is not',()=>{
 const m=MO.assess(early(1),{now:NOW});
 assert.equal(m.state,'CREDIBLE_EARLY_MOMENTUM',JSON.stringify(m));
 assert.ok(m.signals.includes('VOLUME_EXPANSION'));
 const quiet=early(2,{ohlcvSeries:series(40,coiled,(i,n)=>i>=n-10?8000:100000)});
 const q=MO.assess(quiet,{now:NOW});
 assert.notEqual(q.state,'CREDIBLE_EARLY_MOMENTUM');assert.equal(q.signals.includes('VOLUME_EXPANSION'),false);
 // tiny base: a large ratio on negligible volume is not expansion
 assert.equal(MO.assess(early(3,{volume24hUsd:500}),{now:NOW}).signals.includes('VOLUME_EXPANSION'),false);
 // dried-up volume followed by expansion is reported as its own observation
 const dry=early(4,{ohlcvSeries:series(40,coiled,(i,n)=>i>=n-3?150000:i>=n-10?40000:120000)});
 assert.ok(MO.assess(dry,{now:NOW}).signals.includes('VOLUME_DRY_UP_THEN_EXPANSION'));
});

test('QT-2: a move that already happened is late; missing evidence stays null and never credible',()=>{
 const late=early(5,{ohlcvSeries:series(40,(i,n)=>i>=n-6?1+(i-(n-7))*0.12:1,rising),change24hPct:28});
 const l=MO.assess(late,{now:NOW});assert.equal(l.late,true);assert.equal(l.state,'NO_EARLY_MOMENTUM_EVIDENCE');
 const none=MO.assess(r(6,{ohlcvSeries:null,activity:null,history:null,buys24h:null,sells24h:null}),{now:NOW});
 for(const k of ['volumePace1h','volumePace6h','volumeWeekVsPriorWeek','priceChange7dPct','liquidityChangePct','buyShare24h'])assert.equal(none.observed[k],null,k+' is not zero');
 assert.equal(none.signals.length,0);
 for(const k of ['DAILY_VOLUME_7D','PRICE_HISTORY_7D','UNIQUE_TRADER_GROWTH'])assert.ok(none.missing.includes(k));
 // stale or still-forming candles are not measured
 assert.equal(MO.assess(early(7),{now:NOW+10*DAY}).observed.priceChange7dPct,null);
 // intraday windows alone: expansion needs both the 6h and the 1h pace
 const w=(h1,h6)=>MO.assess(r(8,{activity:{volumeUsd:{h1,h6,h24:240000}}}),{now:NOW}).signals.includes('VOLUME_EXPANSION');
 assert.equal(w(15000,90000),true);assert.equal(w(1000,90000),false);
});

test('QT-3: mandatory gates name thin, quiet, artificial and exhausted markets without accusing; missing data never triggers pump/manipulation',()=>{
 const code=o=>Q.gate(r(10,o),{floor:200000,now:NOW})?.code??null;
 assert.equal(code({}),null);
 assert.equal(code({liquidityUsd:199999}),'INSUFFICIENT_LIQUIDITY');
 assert.equal(code({liquidityUsd:null}),'INSUFFICIENT_LIQUIDITY');
 assert.equal(code({marketSpread:{liquidityUsd:{min:50000,max:900000,ratio:18}}}),'INSUFFICIENT_LIQUIDITY','conflicting full-coverage providers: lower depth decides');
 assert.equal(code({marketSpread:{liquidityUsd:{min:50000,max:900000,ratio:18,partialCoverage:true}}}),null,'partial coverage is not a contradiction');
 assert.equal(code({volume24hUsd:999}),'INSUFFICIENT_TRADING_ACTIVITY');
 assert.equal(code({volume24hUsd:900000*10.5}),'SUSPECTED_ARTIFICIAL_ACTIVITY');
 assert.equal(code({integrity:{suspicious:['REPEATED_TRANSACTION_PATTERN']}}),null,'one statistic never excludes');
 assert.equal(code({integrity:{suspicious:['REPEATED_TRANSACTION_PATTERN','PROVIDER_DISCREPANCY']}}),null,'provider disagreement is not manipulation');
 assert.equal(code({integrity:{suspicious:['REPEATED_TRANSACTION_PATTERN','WASH_TRADING_PATTERN']}}),'SUSPECTED_ARTIFICIAL_ACTIVITY');
 assert.equal(code({change24hPct:null,history:null}),null);
 assert.equal(code({change24hPct:71}),'EXHAUSTED_PUMP');
 assert.equal(code({history:{maxRunupMultiple:4.9,flags:[]}}),'EXHAUSTED_PUMP');
 assert.equal(code({history:{maxRunupMultiple:2.4,peak24hRisePct:80,flags:[]}}),null,'below the exhaustion thresholds stays a ranking penalty');
 // ran up 4x and round-tripped inside 14 days: the daily series remembers it although today looks calm
 const roundTrip=series(40,(i,n)=>i>=n-9&&i<n-5?4:1.05);
 assert.equal(code({ohlcvSeries:roundTrip}),'EXHAUSTED_PUMP');
 assert.equal(code({ohlcvSeries:series(40,(i,n)=>i<10?0.2:1)}),null,'a move older than the window does not exclude');
});

test('QT-4: tiers — A needs strong profile, double depth, observed activity and credible momentum; order is tier then score',()=>{
 const a=early(20),b=early(21,{dossier:null}),c=r(22,{...official,history:{observations:6,flags:[],drawdownFromPeakPct:-35},volume24hUsd:800000});
 const [x,y,z]=[a,b,c].map(v=>CF.compute(v));
 assert.equal(x.tier,'A_QUALIFIED',JSON.stringify([x.tierReasons,x.warnings,x.momentum]));
 assert.equal(y.tier,'B_EMERGING');assert.ok(y.tierReasons.includes('PROJECT_PROFILE_NOT_STRONG'));
 assert.equal(z.tier,'C_MOMENTUM_WATCH');assert.ok(z.tierReasons.includes('EARLY_MOMENTUM_NOT_CREDIBLE'));
 assert.ok(CF.compute(early(23,{liquidityUsd:300000})).tierReasons.includes('LIQUIDITY_BELOW_TWICE_FLOOR'));
 assert.ok(CF.compute(early(24,{trades24h:null,buys24h:null,sells24h:null})).tierReasons.includes('TRADE_COUNT_NOT_OBSERVED'));
 const out=sel([c,b,a]);
 assert.deepEqual(out.map(v=>v.researchRank.tier),['A_QUALIFIED','B_EMERGING','C_MOMENTUM_WATCH']);
 assert.deepEqual(out.map(v=>v.address),[a.address,b.address,c.address]);
 assert.deepEqual(sel([a,c,b]).map(v=>v.address),out.map(v=>v.address),'input order does not matter');
 assert.match(out[0].infoV4,/Kademe A \(nitelikli\)/);assert.match(out[0].infoV4,/fiyat tahmini değildir/);
 assert.doesNotMatch(out[0].infoV4,/VOLUME_EXPANSION|A_QUALIFIED|SCORE_CAPPED/,'no untranslated new codes reach the Info view');
});

test('QT-5: missing critical evidence caps the score',()=>{
 const x=CF.compute(r(30,{...official,history:null,trades24h:null,buys24h:null,sells24h:null}));
 assert.deepEqual(x.criticalMissing,['PRICE_HISTORY','TRADE_PARTICIPATION']);
 assert.ok(x.score<=CF.MISSING_EVIDENCE_CAP);
 assert.deepEqual(CF.compute(early(31)).criticalMissing,[]);
});

test('QT-6: published snapshot carries tier and momentum, validates tier order, and still reads untiered -3 snapshots',async()=>{
 const rows=sel([early(40),early(41,{dossier:null}),r(42,official)]);
 const at=new Date(NOW).toISOString();
 const eng={riskLedger:[],networks:{ethereum:{source:{status:'OBSERVED',asOf:at},displayCandidates:rows,all:rows,display:{target:10}}}};
 const input={ethereum:{asOf:at,tokens:rows.map(x=>({address:x.address,chainId:1,symbol:x.symbol,priceUsd:x.priceUsd,volume24hUsd:x.volume24hUsd,liquidityUsd:x.liquidityUsd,change24hPct:x.change24hPct}))}};
 const s=S.build(eng,input,{now:NOW});
 assert.equal(S.validate(s).ok,true,JSON.stringify(S.validate(s)));
 const rr=s.sections.ethereum.rows[0].opportunity.researchRank;
 assert.equal(rr.tier,'A_QUALIFIED');assert.equal(rr.momentum.state,'CREDIBLE_EARLY_MOMENTUM');
 const bad=structuredClone(s);bad.sections.ethereum.rows[2].opportunity.researchRank.tier='A_QUALIFIED';
 assert.equal(S.validate(bad).ok,false,'a Tier A row below Tier C is rejected');
 const missing=structuredClone(s);delete missing.sections.ethereum.rows[0].opportunity.researchRank.tier;
 assert.equal(S.validate(missing).ok,false);
 const v3=structuredClone(s);
 v3.sections.ethereum.rows.forEach((x,i)=>{const q=x.opportunity.researchRank;q.version='arcy-custom-filter-3';delete q.tier;delete q.momentum;q.researchScore=60-i;});
 assert.equal(S.validate(v3).ok,true,'data branch written by -3 stays readable');
 S._reset();
 const served=await S.serve('ethereum',{env:{RADAR_V4_OPPORTUNITY_ENABLED:'true'},fetcher:async()=>({ok:true,status:200,text:async()=>JSON.stringify(v3)}),now:NOW});
 assert.equal(served.data.tokens.length,3);
 // stale: labelled after 6 h, refused after 24 h
 const at7={env:{RADAR_V4_OPPORTUNITY_ENABLED:'true'},fetcher:async()=>({ok:true,status:200,text:async()=>JSON.stringify(s)})};
 S._reset();assert.equal((await S.serve('ethereum',{...at7,now:NOW+7*3600000})).data.freshness,'STALE');
 S._reset();assert.equal((await S.serve('ethereum',{...at7,now:NOW+25*3600000})).data,null);
 S._reset();
 const b=BM.summarize(s);
 assert.deepEqual(b.sections.ethereum.tiers,{A_QUALIFIED:1,B_EMERGING:1,C_MOMENTUM_WATCH:1});assert.equal(b.duplicates,0);
});

test('QT-7: short-lived volume spike and sustained liquidity removal are suspicious indicators, not confirmed findings',()=>{
 const spike=r(50,{ohlcvSeries:series(40,()=>1,(i,n)=>i===n-4?2e6:i>n-4?30000:100000)});
 const a=INT.assess(spike,{now:NOW});
 assert.deepEqual(a.findings.filter(f=>f.code==='SHORT_LIVED_VOLUME_SPIKE').map(f=>f.status),['SUSPICIOUS']);
 assert.equal(a.confirmedCritical.length,0);
 assert.equal(INT.assess(r(51,{ohlcvSeries:series(40)}),{now:NOW}).suspicious.includes('SHORT_LIVED_VOLUME_SPIKE'),false);
 const mem=liq=>{const m=MM.empty(),k='1:'+A(52);liq.forEach((l,i)=>MM.observe(m,k,{at:NOW-(liq.length-i)*7200000,priceUsd:1,liquidityUsd:l,volume24hUsd:5000}));return MM.assess(m,k,NOW);};
 assert.ok(mem([100,100,100,100,40,35]).flags.includes('LIQUIDITY_REMOVAL_OBSERVED'));
 assert.equal(mem([100,100,100,100,100,35]).flags.includes('LIQUIDITY_REMOVAL_OBSERVED'),false,'one odd reading never counts');
 assert.ok(INT.assess(r(52,{history:mem([100,100,100,100,40,35])}),{now:NOW}).suspicious.includes('LIQUIDITY_REMOVAL'));
});

const pair=(a,o={})=>({pair:A(900000+Number(BigInt(a))),token:a,side:'base',priceUsd:0.5,liquidityUsd:50000,volume24hUsd:20000,change24hPct:1,baseSymbol:'L',baseName:'L',
 volumeWindows:{h1:1,h6:2,h24:20000},txnWindows:{h24:{buys:30,sells:20}},links:{websites:['https://l.example'],socials:[]},pairCreatedAt:new Date(NOW-20*DAY).toISOString(),...o});
const ledger=n=>new Map(Array.from({length:n},(_,i)=>[A(i+1),{factory:A(7),verifiedAt:new Date(NOW-i*1000).toISOString()}]));

test('QT-8: Pons ledger discovery uses only exact base-token markets that clear the gates; missing stays missing',async()=>{
 const dex=async(net,list)=>new Map(list.map((a,i)=>[a,a===A(1)?[pair(a)]:a===A(2)?[pair(a,{liquidityUsd:500})]:a===A(3)?[pair(a,{volume24hUsd:null})]:a===A(4)?[pair(a,{side:'quote'})]:[]]));
 const x=await PL.discover({ledger:ledger(45),existing:new Set([A(5)]),floor:10000,now:NOW,dexTokens:dex});
 assert.deepEqual(x.rows.map(v=>v.address),[A(1)]);
 assert.equal(x.report.queried,44);assert.equal(x.report.dexCalls,3);
 assert.equal(x.report.rejected.INSUFFICIENT_LIQUIDITY,1);assert.equal(x.report.rejected.INSUFFICIENT_TRADING_ACTIVITY,1);
 assert.equal(x.rows[0].launch.factory,A(7));assert.equal(x.rows[0].marketCapUsd,null);
 // outage / rate limit: stop after two consecutive failures, discover nothing, report why
 let calls=0;const down=await PL.discover({ledger:ledger(200),floor:10000,now:NOW,dexTokens:async()=>{calls++;throw Object.assign(Error('x'),{code:'RADAR_PROVIDER_RATE_LIMITED'});}});
 assert.equal(calls,2);assert.equal(down.rows.length,0);assert.equal(down.report.stopped,'PROVIDER_FAILING');assert.equal(down.report.queried,0);
 // partial response: a failed middle batch does not lose the others
 let n=0;const partial=await PL.discover({ledger:ledger(60),floor:10000,maxCandidates:30,now:NOW,dexTokens:async(net,list)=>{if(++n===2)throw Error('boom');return new Map(list.map(a=>[a,[pair(a)]]));}});
 assert.equal(partial.report.failedBatches,1);assert.equal(partial.report.queried,40);assert.equal(partial.rows.length,30);assert.equal(partial.report.rejected.CANDIDATE_CAP,10);
});

test('QT-9: engine — ledger launches reach Pons only, never Robinhood; every provider down yields no invented rows',async()=>{
 const at=new Date(NOW).toISOString(),addr=A(1);
 const tok=a=>({address:a,chainId:4663,symbol:'RH',name:'RH',priceUsd:1,liquidityUsd:90000,volume24hUsd:50000,change24hPct:1});
 const sections={robinhood:{ok:true,network:'robinhood',chainId:4663,asOf:at,freshness:'FRESH',tokens:[tok(A(60))]},
  pons:{ok:true,network:'pons',chainId:4663,asOf:at,freshness:'FRESH',tokens:[]}};
 const urls=[];
 const universeFetcher=async url=>{urls.push(url);const list=String(url).split('/').pop().split(',');
  const body=String(url).includes('/tokens/v1/robinhood/')&&list.includes(addr)?[{chainId:'robinhood',pairAddress:A(500),baseToken:{address:addr,symbol:'LP',name:'LP'},quoteToken:{address:A(2000),symbol:'W'},priceUsd:'0.5',liquidity:{usd:50000},volume:{h24:20000},priceChange:{h24:1}}]:[];
  return {ok:true,status:200,headers:{get:()=>null},text:async()=>JSON.stringify(body),json:async()=>body};};
 const base={customFilter:true,exit:false,pace:false,crossCheck:false,universe:false,ponsLedgerMarket:true,ponsLaunchLedger:[{address:addr,factory:A(7),verifiedAt:at}]};
 require('../lib/radar-v2/http')._resetCooldowns();
 const ok=await E.run({sections,now:NOW,env:{},fetcher:async()=>{throw Error('NO_NETWORK');},limits:{...base,universeFetcher}});
 assert.ok(ok.networks.pons.all.some(x=>x.address===addr),JSON.stringify(ok.ponsExpansion));
 assert.equal(ok.networks.robinhood.all.some(x=>x.address===addr),false);
 assert.equal(ok.ponsExpansion.ledgerMarket.accepted,1);
 require('../lib/radar-v2/http')._resetCooldowns();
 const dead=async()=>{throw Error('PROVIDER_DOWN');};
 const out=await E.run({sections,now:NOW,env:{},fetcher:dead,limits:{...base,universeFetcher:dead}});
 assert.equal(out.networks.pons.all.length,0);
 assert.equal(out.networks.pons.displayCandidates.length,0);
 assert.equal(out.ponsExpansion.ledgerMarket.accepted,0);assert.equal(out.ponsExpansion.ledgerMarket.failedBatches,1);
 require('../lib/radar-v2/http')._resetCooldowns();
});

test('QT-10: four networks — at most ten each, never padded, no duplicates, Pons/Robinhood disjoint',()=>{
 for(const [network,chainId,floor] of [['arc',5042,20000],['ethereum',1,200000],['robinhood',4663,25000],['pons',4663,10000]]){
  const mk=(i,o={})=>r(1000+i,{network,chainId,key:chainId+':'+A(1000+i),liquidityUsd:floor*4,volume24hUsd:floor,
   ...(network==='pons'?{launch:{status:'ONCHAIN_VERIFIED'}}:{}),...o});
  const many=Array.from({length:14},(_,i)=>mk(i));
  const out=sel([...many,many[0]],{network});
  assert.equal(out.length,10,network);assert.equal(new Set(out.map(x=>x.address)).size,10);
  const few=sel([mk(1),mk(2),mk(3,{liquidityUsd:floor-1}),mk(4,{change24hPct:300}),mk(5,{identity:null,universe:null,officialLinks:null})],{network});
  assert.equal(few.length,2,network+' is not padded');assert.equal(few.shortfall.rankedEligible,2);
 }
 assert.equal(CF.veto(r(2000,{network:'robinhood',chainId:4663,key:'4663:'+A(2000),launch:{status:'ONCHAIN_VERIFIED'}})),'LISTED_IN_PONS');
});
