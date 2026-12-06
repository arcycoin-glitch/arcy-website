'use strict';
// Radar V4 — snapshot contract between the out-of-request opportunity engine and the public Radar response (issue #279).
//
//   DISCOVERY → RESEARCH → VERIFICATION → RANKING  (scripts/radar-v4-snapshot.cjs, scheduled GitHub Actions job, bounded)
//   → SNAPSHOT  (validated JSON committed to the data-only branch `radar-v4-snapshots`; Vercel deployments disabled there)
//   → PUBLIC RADAR (this module: one cached, size/time-bounded read; release gate RADAR_V4_OPPORTUNITY_ENABLED=true; OFF by default)
//
// The public response keeps its exact DTO shape (tokens ≤10, rank, address, symbol, name, fields, discovery-2 block), so the
// existing UI, columns, SCORE and ⓘ Info render unchanged. Only the ORDER/MEMBERSHIP of `tokens` and the Info sentence come
// from the V4 engine, plus an additive `opportunity` block. If the snapshot is missing, invalid or older than 24 h the legacy
// list is served untouched and `opportunity.status` says why. Sections are independent: one stale chain never blocks another.
const D=require('./discovery'),{NETWORKS}=require('./sources'),RISK_HOLDS=require('./intel/risk-holds');
const {candidateArtwork,removeSharedArtwork}=require('./artwork-evidence');
const QX=require('./intel/quality-expansion'),QR=require('./intel/quality-rank');
const QUALITY=require('./intel/discovery-quality');
const SCHEMA='arcy-radar-v4-snapshot/2',OPPORTUNITY_VERSION='arcy-opportunity-intel-4';
const HOST='raw.githubusercontent.com',REPO_PATH='/arcycoin-glitch/arcy-website/',FILE='/radar-v4/snapshot.json',DEFAULT_REF='radar-v4-snapshots';
const REF_API='https://api.github.com/repos/arcycoin-glitch/arcy-website/git/ref/heads/';
const FRESH_MS=6*3600000,STALE_MS=24*3600000,CACHE_MS=10*60000,MAX_BYTES=3000000,TIMEOUT_MS=1500;
const MAX_V6_ROWS=40,MAX_LEGACY_ROWS=10;
const targetFor=sec=>sec?.display?.target===MAX_V6_ROWS?MAX_V6_ROWS:MAX_LEGACY_ROWS;
const ADDRESS=/^0x[0-9a-f]{40}$/,TIERS=new Set(['ELIGIBLE','WATCHLIST_NOT_VERIFIED']);
const finite=v=>typeof v==='number'&&Number.isFinite(v);
const enabled=env=>env?.RADAR_V4_OPPORTUNITY_ENABLED==='true';
function snapshotRef(env=process.env){
 return typeof env.RADAR_V4_SNAPSHOT_REF==='string'&&/^[a-z0-9][a-z0-9-]{0,39}$/.test(env.RADAR_V4_SNAPSHOT_REF)?env.RADAR_V4_SNAPSHOT_REF:DEFAULT_REF;
}
function url(env=process.env){return 'https://'+HOST+REPO_PATH+snapshotRef(env)+FILE;}
// GitHub raw caches branch URLs for ~5 minutes: it can return an OLD risk ledger even
// after the snapshot branch was updated. Resolve the exact HEAD and fetch its IMMUTABLE
// commit path on Vercel. The ref API is served with a shorter (~60s) cache.
// No dynamic host/URL from caller input, no redirect, bounded response and timeouts.
// On ref errors fail closed (or retain an already-validated in-memory snapshot), never
// silently trust a stale branch URL and describe its old list as FRESH.
async function immutableUrl(env,fetcher){
 const ref=snapshotRef(env);
 const res=await fetcher(REF_API+ref,{headers:{accept:'application/vnd.github+json','user-agent':'ARCY-Radar-ReadOnly','cache-control':'no-cache'},redirect:'error',signal:AbortSignal.timeout(TIMEOUT_MS)});
 if(!res?.ok){const e=new Error('REF_HTTP');e.code='SNAPSHOT_REF_HTTP_'+(Number.isInteger(res?.status)?res.status:'UNKNOWN');throw e;}
 const txt=await res.text();
 if(txt.length>4096){const e=new Error('REF_TOO_LARGE');e.code='SNAPSHOT_REF_INVALID';throw e;}
 let doc;try{doc=JSON.parse(txt);}catch{const e=new Error('REF_JSON');e.code='SNAPSHOT_REF_INVALID';throw e;}
 if(doc?.ref!=='refs/heads/'+ref||!(/^[0-9a-f]{40}$/).test(doc?.object?.sha||'')){const e=new Error('REF_INVALID');e.code='SNAPSHOT_REF_INVALID';throw e;}
 return 'https://'+HOST+REPO_PATH+doc.object.sha+FILE;
}
// ── build (engine → snapshot) ─────────────────────────────────────────────────────────────────────────
// Truthful field provenance (#279 hardening). A row that the live Radar returned only in its excluded/diversity list carries
// provider-reported numbers WITHOUT per-field source attribution, so they are published as SOURCE_REPORTED with
// sourceConfirmed:false and the exact route they came through — never with an invented provider name or a verified status.
const fieldOf=(v,ctx)=>finite(v)?{status:'SOURCE_REPORTED',value:v,sourceConfirmed:false,sources:[],
  provenance:{via:ctx.via,chainId:ctx.chainId,address:ctx.address,pool:ctx.pool||null,measuredAt:ctx.measuredAt,
   note:'Value returned by the ARCY Radar candidate window for this exact contract; the original provider is not identified per field.'}}
 :{status:'NOT_VERIFIED',value:null,reasonCode:'NOT_IN_SOURCE_ROW'};
// Explorer-linked artwork of the EXACT contract from the dated canonical-identity capture (allow-listed image hosts only).
function canonicalArtwork(network,address){
 const e=require('./intel/research').canonical(NETWORKS[network].chainId,address);
 return e?.icon?candidateArtwork({logo:{url:e.icon,source:'Blockscout token record'},network,address}):null;
}
function publicRow(rank,r,raw,network,now){
 const ranked=raw.provenance?.includes('RADAR_RANKED')&&raw.discovery?.version==='arcy-discovery-2'&&finite(raw.discovery?.score);
 let disc;
 if(ranked)disc={...raw.discovery,legacyReason:raw.discovery.reason||null,basis:'RADAR_RANKED'};
 else{
  // Same arcy-discovery-2 formula on the provider-reported values the Radar already returned for this exact contract.
  const view={...raw,scopeVolume:'POOL',crossShare:null};
  const sc=finite(raw.volume24hUsd)&&finite(raw.liquidityUsd)?D.score(view,network,now,{pons:network==='pons'}):null;
  disc=sc?{score:sc.score,version:sc.version,components:sc.components,missing:sc.missing,penalties:sc.penalties,flags:sc.flags,weightCoverage:sc.weightCoverage,
   legacyReason:null,basis:'ARCY_DISCOVERY_2_ON_SOURCE_REPORTED_ROW'}:{score:null,version:'arcy-discovery-2',weightCoverage:null,legacyReason:null,basis:'NOT_SCORED'};
 }
 disc.reason=r.infoV4;
 // Rows the live Radar shaped itself (ranked list, Arc watchlist) already carry per-field provider evidence: keep it verbatim.
 const shaped=raw.fields&&typeof raw.fields==='object'&&Object.keys(raw.fields).length>0;
 const fctx={via:(raw.provenance||[])[0]||'UNKNOWN',chainId:NETWORKS[network].chainId,address:r.address,pool:raw.pool,measuredAt:raw.radarAsOf||null};
 const fields=shaped?raw.fields:{priceUsd:fieldOf(raw.priceUsd,fctx),volume24hUsd:fieldOf(raw.volume24hUsd,fctx),
  liquidityUsd:fieldOf(raw.liquidityUsd,fctx),change24hPct:fieldOf(raw.change24hPct,fctx)};
 const o=r.opportunity||{};
 return {rank,network,chainId:NETWORKS[network].chainId,address:r.address,symbol:String(raw.symbol||r.symbol||''),name:String(raw.name||r.name||raw.symbol||''),
  logo:candidateArtwork({...raw,network,address:r.address})||(['DEX Screener','Blockscout token record'].includes(r.artwork?.source)?candidateArtwork({logo:r.artwork,network,address:r.address}):null)||canonicalArtwork(network,r.address),pool:raw.pool||null,dex:raw.dex||null,quote:raw.quote||null,dexUrl:raw.dexUrl||null,
  priceUsd:finite(raw.priceUsd)?raw.priceUsd:null,volume24hUsd:finite(raw.volume24hUsd)?raw.volume24hUsd:null,liquidityUsd:finite(raw.liquidityUsd)?raw.liquidityUsd:null,
  change24hPct:finite(raw.change24hPct)?raw.change24hPct:null,fdvUsd:finite(raw.fdvUsd)?raw.fdvUsd:null,marketCapUsd:finite(raw.marketCapUsd)?raw.marketCapUsd:null,
  measuredAt:raw.radarAsOf||null,fieldsProvenance:shaped?'ARCY_RADAR_FIELD_EVIDENCE':'SOURCE_REPORTED_UNCONFIRMED',
  poolCreatedAt:raw.poolCreatedAt||null,buys24h:finite(raw.buys24h)?raw.buys24h:null,sells24h:finite(raw.sells24h)?raw.sells24h:null,fields,
  ...(raw.launch?{launch:raw.launch}:{}),...(raw.graduation?{graduation:raw.graduation}:{}),...(raw.verification?{verification:raw.verification}:{}),
  discovery:disc,
  opportunity:{version:o.version||OPPORTUNITY_VERSION,score:o.score??null,coverage:o.coverage??null,dimensions:o.dimensions||null,flags:o.flags||[],
   divergence:o.divergence?{signal:o.divergence.signal,change7dPct:o.divergence.change7dPct??null,change30dPct:o.divergence.change30dPct??null,
    drawdownFromSustainedPeakPct:o.divergence.drawdownFromSustainedPeakPct??null,liquidityChangePct:o.divergence.liquidityChangePct??null,relative30dPct:o.divergence.relative30dPct??null,status:o.divergence.status}:null,
   poolFlow:require('./intel/pool-flow').usable(r),
   developmentEvidence:o.developmentEvidence||null,category:r.category?.category||null,eligibility:r.eligibility,displayTier:r.displayTier,selectionTier:r.selectionTier,
   evidenceConfidence:r.evidenceConfidence?.score??null,missingProof:r.missingProof||[],runup:r.runup?.history||'RUNUP_NOT_VERIFIED',provenance:r.provenance||[],
   sources:(r.sources||[]).slice(0,6),dossier:r.dossier||null,decisionHash:r.decisionHash||null,notForecast:true,
   discoveryClass:r.discoveryClass||'QUALIFIED',
   nearMatch:r.nearMatch&&r.discoveryClass!=='QUALIFIED'?{reason:r.nearMatch.reason,maxDistance:r.nearMatch.maxDistance,
    missed:(r.nearMatch.missed||[]).slice(0,4),pending:(r.nearMatch.pending||[]).slice(0,5),passed:(r.nearMatch.passed||[]).slice(0,5),
    v3Stage:r.v3Stage||null,passedCriticalChecks:'V4_HARD_GATES_AND_RISK_HOLDS_PASSED_IN_THIS_RUN; NOT_A_SAFETY_GUARANTEE'}:null,
   discoveryFilter:r.discoveryFilter||'A_EARLY_DISCOVERY',discoveryTier:r.discoveryTier||null,
   researchRank:r.researchRank?{version:r.researchRank.version,position:r.researchRank.position,researchBand:r.researchRank.researchBand||null,classOrder:r.researchRank.classOrder,evidenceTier:r.researchRank.evidenceTier,quality:r.researchRank.quality,basis:r.researchRank.basis,
    ...(['arcy-research-rank-3',CUSTOM.VERSION,CUSTOM_V3,CUSTOM_V2,CUSTOM_V1].includes(r.researchRank.version)?{researchScore:r.researchRank.researchScore,scoreVersion:r.researchRank.scoreVersion,signals:(r.researchRank.signals||[]).slice(0,5),...(r.researchRank.version===CUSTOM.VERSION?{tier:r.researchRank.tier,tierReasons:(r.researchRank.tierReasons||[]).slice(0,5),momentum:r.researchRank.momentum?{version:r.researchRank.momentum.version,state:r.researchRank.momentum.state,signals:r.researchRank.momentum.signals.slice(0,8),observed:r.researchRank.momentum.observed,missing:r.researchRank.momentum.missing.slice(0,8)}:null}:{}),...(r.researchRank.version===CUSTOM.VERSION||r.researchRank.version===CUSTOM_V3?{confidence:r.researchRank.confidence,warnings:(r.researchRank.warnings||[]).slice(0,10),components:r.researchRank.components||{},unmeasured:(r.researchRank.unmeasured||[]).slice(0,8),peerValuation:r.peerValuation||null,projectProfile:r.researchRank.projectProfile?{level:r.researchRank.projectProfile.level,evidence:(r.researchRank.projectProfile.evidence||[]).slice(0,3).map(x=>String(x).slice(0,160)),development:r.researchRank.projectProfile.development===true}:null}:{})}:{})}:null,
   ...(r.profileCompleteness?{profileCompleteness:PC.compact(r.profileCompleteness),compression:CX.compact(r.compression),integrity:INT.compact(r.integrity),
    officialCheck:r.officialCheck?{status:r.officialCheck.status,url:r.officialCheck.url,at:r.officialCheck.at}:null}:{}),
   qualityRank:r.qualityRank?{version:r.qualityRank.version,score:r.qualityRank.score,components:r.qualityRank.components,organicBasis:r.qualityRank.organicBasis||null,missing:(r.qualityRank.missing||[]).slice(0,8)}:null,
   sourceEvidence:{crossCheck:r.sourceEvidence?.crossCheck||null,sourcesDisagree:Boolean(r.sourceEvidence?.sourcesDisagree),identity:r.universe?.identity?.status||null},
   ...(r.researchTier?{researchTier:r.researchTier,identityLevel:r.identity?.level||null,identityEvidence:(r.identity?.evidence||[]).slice(0,3),
    researchProfile:r.researchProfile?{version:r.researchProfile.version,completeness:r.researchProfile.completeness,level:r.researchProfile.level,
     sections:Object.fromEntries(Object.entries(r.researchProfile.sections).map(([k,v])=>[k,v.status==='EVIDENCED'?{status:'EVIDENCED',...(typeof v.value==='string'?{value:v.value.slice(0,160)}:{}),...(v.source?{source:v.source}:{})}:{status:'NOT_AVAILABLE'}])),
     lastVerifiedAt:r.researchProfile.lastVerifiedAt,sources:r.researchProfile.sources,missing:r.researchProfile.missing}:null,
    marketSpread:r.marketSpread||null,researchTierReasons:Array.isArray(r.researchTierReasons)?r.researchTierReasons.slice(0,4):[],
    marketHistory:r.history?{version:r.history.version,observations:r.history.observations,from:r.history.from,to:r.history.to,flags:r.history.flags,
     peak24hRisePct:r.history.peak24hRisePct,peak24hRiseAt:r.history.peak24hRiseAt,maxRunupMultiple:r.history.maxRunupMultiple,drawdownFromPeakPct:r.history.drawdownFromPeakPct,growth:r.history.growth}:null}:{}),
   ...(r.universe?{universe:{source:r.universe.source,registry:r.universe.registry||null,identity:r.universe.identity||null,holdersCount:r.universe.holdersCount??null,
    priceCrossCheck:r.universe.priceCrossCheck||null,liquidityScope:r.universe.liquidityScope||null}}:{}),
   ...(r.discoveryFilter==='B_QUALITY_EXPANSION'?{earlyStage:r.earlyStage,expansion:r.expansion}:{})}};
}
function build(engineResult,sections,{now=Date.now(),commit=null}={}){
 const out={schema:SCHEMA,opportunityVersion:OPPORTUNITY_VERSION,generatedAt:new Date(now).toISOString(),engineCommit:commit,registry:engineResult.registry?{version:engineResult.registry.version,approvedProjects:engineResult.registry.approvedProjects}:null,
  cost:engineResult.cost||null,riskLedger:RISK_HOLDS.list(RISK_HOLDS.initial(engineResult.riskLedger)),sections:{}};
 const ponsAddresses=new Set((engineResult.networks?.pons?.all||[]).map(r=>r.address));
 const heldKeys=new Set(out.riskLedger.filter(e=>e.state==='HELD').map(e=>e.key));
 for(const network of Object.keys(NETWORKS)){
  const n=engineResult.networks?.[network];
  if(!n||n.source?.status!=='OBSERVED'&&n.source?.status!=='STALE_SOURCE'){out.sections[network]={status:'NOT_BUILT',reason:n?.source?.status||'NO_ENGINE_RESULT',asOf:null,rows:[]};continue;}
  const s=sections?.[network]||{},sourceAt=Date.parse(n.source.asOf||s.asOf||'');
  if(!Number.isFinite(sourceAt)||sourceAt>now+300000){out.sections[network]={status:'NOT_BUILT',reason:'SOURCE_OBSERVATION_TIME_INVALID',asOf:null,rows:[]};continue;}
  const raws=new Map();
  for(const t of [...(s.tokens||[]),...(s.watchlist||[]),...(s.nearMiss||[]),...(s.excluded||[]),...(s.categories?.newPools?.items||[]),...(n.universeRows||[])])if(ADDRESS.test(String(t?.address||'').toLowerCase())&&!raws.has(t.address.toLowerCase()))raws.set(t.address.toLowerCase(),t);
  // Pons coverage expansion moves factory-confirmed contracts from the Robinhood intake (same chain 4663, same exact contract):
  // their observed market rows live in the Robinhood section / universe, never re-estimated here.
  if(network==='pons'){const rs=sections?.robinhood||{},ru=engineResult.networks?.robinhood?.universeRows||[];
   for(const t of [...(rs.tokens||[]),...(rs.watchlist||[]),...(rs.nearMiss||[]),...(rs.excluded||[]),...ru])
    if(ADDRESS.test(String(t?.address||'').toLowerCase())&&!raws.has(t.address.toLowerCase()))raws.set(t.address.toLowerCase(),t);}
  const rows=[];
  for(const r of n.displayCandidates||[]){
   if(network==='robinhood'&&ponsAddresses.has(r.address))continue; // #286: Pons launches never appear in general Robinhood
   const base=raws.get(r.address)||{};
   // Expanded Pons rows can originate in the Robinhood intake. Keep their original market observation time rather
   // than borrowing a newer Pons section timestamp. Re-ranking old numbers never makes the market data current.
   const raw={...base,...(network==='pons'&&!base.launch&&r.launch?.status==='ONCHAIN_VERIFIED'?{launch:r.launch}:{}),provenance:r.provenance,radarAsOf:r.radarAsOf||base.radarAsOf||s.asOf||n.source.asOf||null};
   rows.push(publicRow(rows.length+1,r,raw,network,now));
  }
  const observedAt=Math.min(now,sourceAt,...rows.map(r=>Date.parse(r.measuredAt)).filter(Number.isFinite));
  out.sections[network]={status:n.source.status==='STALE_SOURCE'||now-observedAt>FRESH_MS?'BUILT_FROM_STALE_SOURCE':'BUILT',asOf:new Date(observedAt).toISOString(),sourceRadarAsOf:new Date(sourceAt).toISOString(),rows:removeSharedArtwork(rows),
   watchOnly:Array.isArray(n.display?.watch)?n.display.watch.slice(0,10):[],
   counts:n.counts,display:n.display,funnel:n.funnel||null,universe:n.universe?{...n.universe,sample:(n.universe.sample||[]).slice(0,40)}:null,categories:n.categories,bySource:n.bySource,historyCoverage:n.historyCoverage,
   legacyTop:(s.tokens||[]).map(t=>String(t.address).toLowerCase()).slice(0,10),
   // Presentation context the existing UI reads, copied from the same live Radar section (attribution duties preserved).
   presentation:{attribution:Array.isArray(s.attribution)?s.attribution.slice(0,4):[],sources:Array.isArray(s.sources)?s.sources.slice(0,4):[],
    statusLegend:s.statusLegend||null,categories:s.categories||null,watchlist:network==='arc'&&Array.isArray(s.watchlist)?s.watchlist.filter(t=>!heldKeys.has(NETWORKS.arc.chainId+':'+String(t.address||'').toLowerCase())).slice(0,5):[],
    uniqueCandidates:Number.isInteger(s.discovery?.uniqueCandidates)?s.discovery.uniqueCandidates:null}};
 }
 return out;
}
// ── validation (both before publishing and before serving) ───────────────────────────────────────────
const CLASS_RANK={QUALIFIED:0,NEAR_MATCH:1,MONITOR_ONLY:2};
const isB=x=>x?.opportunity?.discoveryFilter==='B_QUALITY_EXPANSION';
// V5 (arcy-research-rank-1): class order stays monotonic for ALL rows (QUALIFIED > NEAR_MATCH > MONITOR_ONLY), Filter A and
// quality-expansion rows interleave by evidence tier and Quality Ranking; every row must carry the rank once any row does.
// Pre-V5 snapshots (no research rank) keep the earlier rule: monotonic class order, Filter B after Filter A.
const RT_ORDER={RESEARCH_QUALIFIED:0,RESEARCH_CANDIDATE:1};
const PC=require('./intel/profile-completeness'),CX=require('./intel/compression'),INT=require('./intel/integrity'),CUSTOM=require('./intel/custom-filter'),TIER_RANK=require('./intel/mandatory-gates').TIERS;
const RESEARCH_BANDS_V3={TOP_RESEARCH_SIGNAL:0,QUALITY_GROWTH:1,ESTABLISHED_QUALITY:2,ADDITIONAL_RESEARCH:3};
// V6 (arcy-research-rank-3): every main row has profile completeness >= 60 with its own identity and market evidence, no confirmed
// critical integrity finding, bands in order, research score non-increasing inside a band; the top band is never an established
// project and never carries pump history or a suspicious integrity signal.
function rank3Ok(rows){
 let last=0,prev=Infinity;
 for(const x of rows){const o=x.opportunity||{},r=o.researchRank||{},p=o.profileCompleteness,k=RESEARCH_BANDS_V3[r.researchBand];
  if(r.version!=='arcy-research-rank-3'||k===undefined||k<last||!finite(r.researchScore))return false;
  if(!p||p.version!==PC.VERSION||!p.qualifiesMain||!finite(p.score)||p.score<PC.MIN_MAIN||(p.gates||[]).length)return false;
  if((p.components?.identity?.score??0)<PC.MIN_IDENTITY||(p.components?.market?.score??0)<PC.MIN_MARKET)return false;
  if(o.integrity?.confirmedCritical?.length)return false;
  if(o.compression&&!CX.STATUS.includes(o.compression.status))return false;
  if(r.researchBand==='TOP_RESEARCH_SIGNAL'&&(o.discoveryTier==='ESTABLISHED'||o.integrity?.pumpHistory||o.integrity?.suspicious?.length||o.researchTier!=='RESEARCH_QUALIFIED'))return false;
  if(r.researchBand==='ESTABLISHED_QUALITY'&&(o.discoveryTier!=='ESTABLISHED'||o.researchTier!=='RESEARCH_QUALIFIED'))return false;
  if(k!==last)prev=Infinity;
  if(r.researchScore>prev+0.001)return false;
  prev=r.researchScore;last=k;}
 return true;
}
// V8 never claims a project is safe or certain to rebound. Every slot carries its own confidence and warnings.
// The band is a descriptive label only: position follows the ARCY opportunity score, strictly non-increasing from #1 to #10.
// `arcy-custom-filter-1` (#302) snapshots stay readable (band-then-score order) so a data branch written by #302 is not
// treated as corrupt; they keep the P0 serve-time veto. New snapshots are `arcy-custom-filter-4` (tier, then score).
// `-3` rows (score order, no tiers) stay readable so the data branch written before `-4` is served until the first `-4` build.
const CUSTOM_V1='arcy-custom-filter-1',CUSTOM_V2='arcy-custom-filter-2',CUSTOM_V3='arcy-custom-filter-3',CUSTOM_VERSIONS=new Set([CUSTOM.VERSION,CUSTOM_V3,CUSTOM_V2,CUSTOM_V1]);
const TIERED=new Set([CUSTOM.VERSION]),PROFILED=new Set([CUSTOM.VERSION,CUSTOM_V3]),RANK_ONLY=new Set([CUSTOM.VERSION,CUSTOM_V3]);
const V1_BANDS={STRONG_RESEARCH_SIGNAL:0,MARKET_OPPORTUNITY_WATCH:1,LOW_CONFIDENCE_WATCH:2};
function customV1OrderOk(rows){
 let lastBand=0,previous=Infinity;
 for(const x of rows){
  const r=x.opportunity?.researchRank||{},band=V1_BANDS[r.researchBand];
  if(r.version!==CUSTOM_V1||band===undefined||band<lastBand||!finite(r.researchScore)||r.researchScore<0||r.researchScore>100||
    !finite(r.confidence)||r.confidence<0||r.confidence>100||!Array.isArray(r.warnings)||!Array.isArray(r.signals)||
    r.position!==x.rank||x.opportunity?.researchTier!=='RESEARCH_CANDIDATE')return false;
  if(band!==lastBand)previous=Infinity;
  if(r.researchScore>previous+0.001)return false;
  previous=r.researchScore;lastBand=band;
 }
 return true;
}
// `arcy-custom-filter-2` (earlier #303 previews) is score-ordered but predates the project-profile record.
function customOrderOk(rows,version=CUSTOM.VERSION){
 let previous=Infinity,lastTier=0;
 for(const x of rows){
  const r=x.opportunity?.researchRank||{};
  // tiered rows: A before B before C; the score is non-increasing inside each tier
  if(TIERED.has(version)){const t=TIER_RANK[r.tier];if(t===undefined||t<lastTier)return false;if(t!==lastTier){previous=Infinity;lastTier=t;}}
  if(r.version!==version||CUSTOM.BANDS[r.researchBand]===undefined||!finite(r.researchScore)||r.researchScore<0||r.researchScore>100||
    !finite(r.confidence)||r.confidence<0||r.confidence>100||!Array.isArray(r.warnings)||!Array.isArray(r.signals)||
    r.position!==x.rank||x.opportunity?.researchTier!=='RESEARCH_CANDIDATE'||!CUSTOM.PROFILE_IDENTITY.has(x.opportunity?.identityLevel)||
    (PROFILED.has(version)&&!['OFFICIAL_PROJECT','SELF_PUBLISHED_PROJECT_SITE','PROJECT_CHANNELS_LISTED'].includes(r.projectProfile?.level)))return false;
  if(r.researchScore>previous+0.001)return false;
  previous=r.researchScore;
 }
 return true;
}
const LAYERS=new Set(['EARLY','GROWTH','ESTABLISHED','MATURE']);
// Research-ranked rows are always identity-corroborated non-monitor candidates.
// V1 is supported for verified historical snapshots. V2 supports a separate
// evidence-based early signal band without changing the public Discovery Score.
// Never compare V1 and V2 rows within one snapshot.
const RESEARCH_BANDS_V2={EVIDENCED_EARLY_SIGNAL:0,RESEARCH_QUALIFIED:1,RESEARCH_CANDIDATE:2};
function researchOk(rows){
 if(!rows.some(x=>x.opportunity?.researchTier))return true;
 const version=rows[0]?.opportunity?.researchRank?.version;
 if(version===CUSTOM.VERSION)return customOrderOk(rows);
 if(version===CUSTOM_V3)return customOrderOk(rows,CUSTOM_V3);
 if(version===CUSTOM_V2)return customOrderOk(rows,CUSTOM_V2);
 if(version===CUSTOM_V1)return customV1OrderOk(rows);
 if(version==='arcy-research-rank-3'){if(!rank3Ok(rows))return false;}
 else if(version!=='arcy-research-rank-1'&&version!=='arcy-research-rank-2')return false;
 let last=0,prevQuality=Infinity;
 for(const x of rows){
  const o=x.opportunity||{},r=o.researchRank||{};
  if(r.version!==version||o.discoveryClass==='MONITOR_ONLY'||!LAYERS.has(o.discoveryTier)||
   !['OFFICIAL_CONTRACT_VERIFIED','METADATA_CROSS_CORROBORATED'].includes(o.identityLevel)||
   !o.researchProfile||o.researchProfile.level==='MINIMAL')return false;
  if(version==='arcy-research-rank-2'){
   const k=RESEARCH_BANDS_V2[r.researchBand];
   if(k===undefined||k<last||!finite(r.quality))return false;
   if(r.researchBand==='EVIDENCED_EARLY_SIGNAL'&&
    (o.researchTier!=='RESEARCH_QUALIFIED'||!['EARLY','GROWTH'].includes(o.discoveryTier)))return false;
   if(r.researchBand==='RESEARCH_QUALIFIED'&&o.researchTier!=='RESEARCH_QUALIFIED')return false;
   if(r.researchBand==='RESEARCH_CANDIDATE'&&o.researchTier!=='RESEARCH_CANDIDATE')return false;
   // The actual comparator sorts quality descending within the same band.
   if(k===last&&r.quality>prevQuality+0.001)return false;
   if(k!==last)prevQuality=Infinity;
   prevQuality=r.quality;last=k;
  }else if(version==='arcy-research-rank-1'){
   const k=RT_ORDER[o.researchTier];
   if(k===undefined||k<last)return false;
   last=k;
  }
 }
 return true;
}
function classOrderOk(rows,network){
 if(rows.some(x=>x.opportunity?.researchTier))return researchOk(rows);
 const ranked=rows.some(x=>x.opportunity?.researchRank);let mon=0;
 if(ranked){let last=0;for(const x of rows){const rr=x.opportunity?.researchRank,k=CLASS_RANK[x.opportunity?.discoveryClass||'QUALIFIED'];
   if(rr?.version!=='arcy-research-rank-1'||k===undefined||rr.classOrder!==k||k<last||!finite(rr.quality))return false;last=k;if(k===2)mon++;}}
 else{let last=0,seenB=false;for(const x of rows){if(isB(x)){seenB=true;continue;}if(seenB)return false;const k=CLASS_RANK[x.opportunity?.discoveryClass||'QUALIFIED'];if(k===undefined||k<last)return false;last=k;if(k===2)mon++;}}
 return mon<=(network==='arc'||network==='ethereum'?10:3);
}
// Filter B row: established-category research row with its own explicit label; never a hidden early-stage claim.
function validB(x,network){
 const o=x.opportunity;
 return QX.NETWORKS.has(network)&&o.eligibility==='QUALITY_EXPANSION_REVIEW'&&o.displayTier==='WATCHLIST_NOT_VERIFIED'&&QX.ALLOWED.has(o.category)&&
  o.earlyStage?.reason==='NOT_EARLY_STAGE_CATEGORY'&&o.earlyStage?.decision==='EXCLUDE'&&QX.SEGMENTS.has(o.expansion?.segment)&&
  (o.researchRank?(o.researchTier?(['ESTABLISHED','GROWTH','MATURE'].includes(o.discoveryTier)&&(o.expansion?.tier!=='ESTABLISHED'||o.discoveryTier==='ESTABLISHED')):QX.TIERS.has(o.discoveryTier)):true)&&
  ['QUALIFIED','NEAR_MATCH'].includes(o.discoveryClass||'QUALIFIED')&&o.qualityRank?.version===QR.VERSION&&finite(o.qualityRank.score)&&o.qualityRank.score>=QX.MIN_QUALITY;
}
function validSection(network,sec){
 if(!sec||!Array.isArray(sec.rows)||sec.rows.length>(sec.rows.some(r=>r.opportunity?.researchRank?.version==='arcy-research-rank-3')?MAX_V6_ROWS:MAX_LEGACY_ROWS))return false;
 if(sec.status==='NOT_BUILT')return sec.rows.length===0;
 if(!classOrderOk(sec.rows,network))return false;
 if(!Number.isFinite(Date.parse(sec.asOf)))return false;
 if(sec.sourceRadarAsOf!==undefined&&!Number.isFinite(Date.parse(sec.sourceRadarAsOf)))return false;
 const seen=new Set();
 return sec.rows.every((x,i)=>x&&x.rank===i+1&&x.network===network&&x.chainId===NETWORKS[network].chainId&&ADDRESS.test(x.address)&&!seen.has(x.address)&&seen.add(x.address)&&
  typeof x.symbol==='string'&&typeof x.name==='string'&&x.fields&&typeof x.fields==='object'&&x.discovery?.version==='arcy-discovery-2'&&typeof x.discovery.reason==='string'&&
  x.opportunity?.version===OPPORTUNITY_VERSION&&TIERS.has(x.opportunity.displayTier)&&
  (CUSTOM_VERSIONS.has(x.opportunity.researchRank?.version)||(x.opportunity.displayTier==='ELIGIBLE')===(x.opportunity.eligibility==='ELIGIBLE'))&&
  x.opportunity.notForecast===true&&(CUSTOM_VERSIONS.has(x.opportunity.researchRank?.version)?
   (x.opportunity.displayTier==='WATCHLIST_NOT_VERIFIED'&&CUSTOM.CATEGORIES.has(x.opportunity.category)&&
    finite(x.priceUsd)&&x.priceUsd>0&&finite(x.liquidityUsd)&&x.liquidityUsd>0&&finite(x.volume24hUsd)&&x.volume24hUsd>0&&
    !(x.opportunity.integrity?.confirmedCritical||[]).length&&
    !['EXCLUDE_ALREADY_RAN_8X','EXCLUDE_VERIFIED_24H_8X'].includes(x.opportunity.runup)):
   (isB(x)?validB(x,network):(x.opportunity.eligibility!=='EXCLUDE'&&x.opportunity.category==='EARLY_STAGE_CANDIDATE'&&
    (x.opportunity.researchRank?(x.opportunity.researchTier?['EARLY','GROWTH','MATURE'].includes(x.opportunity.discoveryTier):['EARLY','GROWTH'].includes(x.opportunity.discoveryTier)):true)&&
    ['QUALIFIED','NEAR_MATCH','MONITOR_ONLY'].includes(x.opportunity.discoveryClass||'QUALIFIED'))))&&
  !(network==='robinhood'&&x.launch?.status==='ONCHAIN_VERIFIED'));
}
function validate(snap){
 if(!snap||snap.schema!==SCHEMA||snap.opportunityVersion!==OPPORTUNITY_VERSION||!Number.isFinite(Date.parse(snap.generatedAt))||!snap.sections||typeof snap.sections!=='object')return {ok:false,reason:'SNAPSHOT_SCHEMA_INVALID'};
 const riskCheck=RISK_HOLDS.validate(snap.riskLedger);
 if(!riskCheck.ok)return riskCheck;
 const held=new Set(snap.riskLedger.filter(r=>r.state==='HELD').map(r=>r.key));
 for(const network of Object.keys(NETWORKS)){
  if((snap.sections[network]?.rows||[]).some(r=>held.has(NETWORKS[network].chainId+':'+r.address))||
     (Array.isArray(snap.sections[network]?.presentation?.watchlist)?snap.sections[network].presentation.watchlist:[]).some(r=>held.has(NETWORKS[network].chainId+':'+String(r?.address||'').toLowerCase())))
   return {ok:false,reason:'CRITICAL_RISK_ROW_LEAK',network};
 }
 const bad=Object.keys(NETWORKS).filter(n=>snap.sections[n]!==undefined&&!validSection(n,snap.sections[n]));
 if(bad.length)return {ok:false,reason:'SNAPSHOT_SECTION_INVALID',sections:bad};
 // Cross-tab rule: an exact contract in Pons Launch must not also be listed in general Robinhood.
 const pons=new Set((snap.sections.pons?.rows||[]).map(x=>x.address));
 if((snap.sections.robinhood?.rows||[]).some(x=>pons.has(x.address)))return {ok:false,reason:'PONS_ROBINHOOD_DUPLICATE'};
 return {ok:true};
}
// Per-section carry-forward: a section that failed this run keeps its previous valid rows, marked with their own old asOf.
// Re-number after a carried row is removed; custom-ranked rows keep researchRank.position equal to the public rank.
const renumber=rows=>rows.map((r,i)=>CUSTOM_VERSIONS.has(r.opportunity?.researchRank?.version)?
 {...r,rank:i+1,opportunity:{...r.opportunity,researchRank:{...r.opportunity.researchRank,position:i+1}}}:{...r,rank:i+1});
// requireRankVersion: when the current engine ranks with that version, a failed section may only be carried forward from a
// previous section ranked by the SAME engine version. An older engine's list is never presented as the current engine's result.
function merge(previous,next,{requireRankVersion=null}={}){
 const ok=previous&&validate(previous).ok?previous:null,out={...next,sections:{}};
 const sameEngine=sec=>!requireRankVersion||(Array.isArray(sec?.rows)&&sec.rows.length>0&&sec.rows.every(r=>r.opportunity?.researchRank?.version===requireRankVersion));
 for(const n of Object.keys(NETWORKS)){
  const s=next.sections[n],prev=ok?.sections?.[n];
  const carry=prev&&prev.status!=='NOT_BUILT'&&sameEngine(prev);
  out.sections[n]=s&&s.status!=='NOT_BUILT'?s:carry?{...prev,carriedForward:true,buildFailure:s?.reason||'NO_DATA'}:
   prev&&prev.status!=='NOT_BUILT'?{status:'NOT_BUILT',reason:'PREVIOUS_SECTION_FROM_OLDER_ENGINE',buildFailure:s?.reason||null,asOf:null,rows:[]}:
   s||{status:'NOT_BUILT',reason:'NO_DATA',asOf:null,rows:[]};
  // Carry-forward must never revive a row newly held by the current run's risk ledger.
  if(out.sections[n].carriedForward){
   const held=new Set(out.riskLedger.filter(x=>x.state==='HELD').map(x=>x.key));
   const old=out.sections[n].rows;
   const current=new Date(out.generatedAt).getTime();
   const qrow=r=>({...r,artwork:r.logo,trades24h:typeof r.buys24h==='number'&&typeof r.sells24h==='number'?r.buys24h+r.sells24h:null,
    snapshotNow:Number.isFinite(Date.parse(r.measuredAt))?Date.parse(r.measuredAt):current,
    discoveryClass:r.opportunity?.discoveryClass||'QUALIFIED',sourceEvidence:r.opportunity?.sourceEvidence||null,
    v3Verification:r.verification?.crossCheck?{crossCheck:r.verification.crossCheck}:null});
   // A source outage must not resurrect SHARK-like zero-liquidity/post-rally filler from an old snapshot.
   // Quality filtering is deterministic and uses the row's original observed measurements, not current prices.
   const riskRemoved=old.filter(r=>held.has(NETWORKS[n].chainId+':'+r.address)).length;
   const qualified=old.filter(r=>!held.has(NETWORKS[n].chainId+':'+r.address));
   // custom ranking applies its own gates at build time (-4) or penalties (-3): a carried row is not re-filtered by P0
   const rows=renumber(qualified.filter(r=>RANK_ONLY.has(r.opportunity?.researchRank?.version)||(!QUALITY.reason(qrow(r),n)&&(!isB(r)||!QX.publishedReason(r,n,{now:current})))));
   const qualityRemoved=qualified.length-rows.length;
   const present=out.sections[n].presentation||{};
   const watchlist=(present.watchlist||[]).filter(r=>!held.has(NETWORKS[n].chainId+':'+String(r.address||'').toLowerCase()));
   if(rows.length!==old.length||watchlist.length!==(present.watchlist||[]).length){
    const byClass=rows.reduce((m,r)=>{const k=r.opportunity?.discoveryClass||'QUALIFIED';m[k]=(m[k]||0)+1;return m;},{});
    const byFilter=rows.reduce((m,r)=>{const k=r.opportunity?.discoveryFilter||'A_EARLY_DISCOVERY';m[k]=(m[k]||0)+1;return m;},{});
    const byTier=rows.reduce((m,r)=>{const k=r.opportunity?.discoveryTier||'UNLABELLED';m[k]=(m[k]||0)+1;return m;},{});
    const original=out.sections[n];
    out.sections[n]={...original,rows,presentation:{...present,watchlist},
     counts:original.counts?{...original.counts,displayed:rows.length,watchOnly:rows.filter(r=>r.opportunity?.displayTier==='WATCHLIST_NOT_VERIFIED').length}:null,
     display:original.display?{...original.display,shown:rows.length,byClass,byFilter,byTier,
      shortfall:{shown:rows.length,target:targetFor(original),droppedByReason:{...(original.display.shortfall?.droppedByReason||{}),
       ...(qualityRemoved?{CARRIED_QUALITY_FILTER_REMOVED:qualityRemoved}:{}),
       ...(riskRemoved?{CARRIED_RISK_HOLD_REMOVED:riskRemoved}:{})},eligibleRows:rows.length}}:null,
     criticalRiskRowsRemoved:riskRemoved,qualityRowsRemoved:qualityRemoved};
   }
  }
 }
 return out;
}
// V5: after carry-forward, re-assess carried rows against the CURRENT market memory: a row whose recent history shows an extreme
// move (and is not an established project) leaves the main ranking even though its own old snapshot did not know it yet.
function applyMemory(snap,memory,now=Date.now()){
 const MM=require('./intel/market-memory');let removed=0;
 for(const [n,sec] of Object.entries(snap?.sections||{})){
  if(!sec?.carriedForward||!Array.isArray(sec.rows))continue;
  const keep=sec.rows.filter(r=>{const h=MM.assess(memory,NETWORKS[n].chainId+':'+r.address,now);const bad=r.opportunity?.discoveryTier!=='ESTABLISHED'&&MM.extreme(h);if(bad)removed++;return !bad;});
  if(keep.length!==sec.rows.length){sec.historyRowsRemoved=sec.rows.length-keep.length;sec.rows=renumber(keep);}
 }
 return removed;
}
// ── serve (public request path) ──────────────────────────────────────────────────────────────────────
const state={at:0,data:null,reason:null,inflight:null};
async function read({env=process.env,fetcher=global.fetch,now=Date.now()}={}){
 // 10 min positive cache; 60 s negative cache so a just-published first snapshot is picked up quickly.
 if(state.at&&now>=state.at&&now-state.at<(state.data&&!state.reason?CACHE_MS:60000))return state.data?{snapshot:state.data,reason:state.reason}:{snapshot:null,reason:state.reason};
 if(state.inflight)return state.inflight;
 state.inflight=(async()=>{
  let snapshot=null,reason=null;
  try{
   const resolved=env?.VERCEL==='1'?await immutableUrl(env,fetcher):url(env);
   const res=await fetcher(resolved,{headers:{accept:'application/json'},redirect:'error',signal:AbortSignal.timeout(TIMEOUT_MS)});
   if(!res.ok)reason='SNAPSHOT_HTTP_'+res.status;
   else{const text=await res.text();
    if(text.length>MAX_BYTES)reason='SNAPSHOT_TOO_LARGE';
    else{let parsed=null;try{parsed=JSON.parse(text);}catch{reason='SNAPSHOT_INVALID_JSON';}
     if(parsed){const v=validate(parsed);if(v.ok)snapshot=parsed;else reason=v.reason;}}}
  }catch(e){reason=e?.code||((e?.name==='TimeoutError'||e?.name==='AbortError')?'SNAPSHOT_TIMEOUT':'SNAPSHOT_UNREACHABLE');}
  // keep the last valid snapshot during an outage (its own section ages decide FRESH/STALE/expired)
  if(!snapshot&&state.data)snapshot=state.data;
  state.at=now;state.data=snapshot;state.reason=reason;
  return snapshot?{snapshot,reason}:{snapshot:null,reason};
 })();
 try{return await state.inflight;}finally{state.inflight=null;}
}
// Snapshot-first serving (#279 hardening). Called BEFORE the legacy provider-backed loader, after the handler's own
// publication / site-origin checks. A valid FRESH (<=6 h) or STALE-in-grace (<=24 h) section is served without any provider
// request; otherwise the caller falls back to the legacy Radar. Never fabricates rows.
async function serve(network,{env=process.env,fetcher=global.fetch,now=Date.now()}={}){
 if(!enabled(env))return {data:null,reason:'V4_DISABLED'};
 if(!Object.hasOwn(NETWORKS,network))return {data:null,reason:'INVALID_NETWORK'};
 const {snapshot,reason}=await read({env,fetcher,now});
 const sec=snapshot?.sections?.[network];
 if(!sec)return {data:null,reason:reason||'SNAPSHOT_SECTION_MISSING'};
 if(sec.status==='NOT_BUILT')return {data:null,reason:'SNAPSHOT_SECTION_NOT_BUILT'};
 const age=now-Date.parse(sec.asOf);
 const sourceTime=Date.parse(sec.sourceRadarAsOf||sec.asOf);
 const sourceAge=now-(Number.isFinite(sourceTime)?sourceTime:Date.parse(sec.asOf));
 if(!(age>=-300000)||!(sourceAge>=-300000)||Math.max(age,sourceAge)>STALE_MS)return {data:null,reason:'SNAPSHOT_SECTION_EXPIRED'};
 let rows=sec.rows;
 // Serving-path cross-tab guard: an exact contract listed in Pons Launch is never served in general Robinhood.
 if(network==='robinhood'){
  const pons=new Set((snapshot.sections.pons?.rows||[]).map(x=>x.address));
  rows=rows.filter(x=>!pons.has(x.address)&&x.launch?.status!=='ONCHAIN_VERIFIED').map((x,i)=>({...x,rank:i+1}));
 }
 // P0 #297 remains in force for old V4 and new V5 snapshots, before serving.
 const qualityVetoReasons={},previousCount=rows.length;
 if(network==='robinhood'||network==='pons'){
  rows=rows.filter(r=>{
   // ARCY custom ranking owns its market rules (-4: build-time mandatory gates; -3: penalties). Hard safety and
   // profile vetoes were already applied by the engine and are re-checked by validSection/customOrderOk.
   if(RANK_ONLY.has(r.opportunity?.researchRank?.version))return true;
   const cause=QUALITY.reason({...r,discoveryClass:r.opportunity?.discoveryClass||'QUALIFIED'},network);
   if(cause)qualityVetoReasons[cause]=(qualityVetoReasons[cause]||0)+1;
   return !cause;
  }).map((r,i)=>({...r,rank:i+1}));
 }
 const removed=previousCount-rows.length;
 const aggregate=(field,fallback)=>rows.reduce((m,r)=>{const k=r.opportunity?.[field]||fallback;m[k]=(m[k]||0)+1;return m;},{});
 const counts=removed&&sec.counts?{...sec.counts,displayed:rows.length,
  watchOnly:rows.filter(r=>r.opportunity?.displayTier==='WATCHLIST_NOT_VERIFIED').length}:sec.counts||null;
 const previousShortfall=sec.display?.shortfall||{};
 const shortfall=removed?{...previousShortfall,shown:rows.length,target:targetFor(sec),droppedByReason:{
  ...(previousShortfall.droppedByReason||{}),
  ...Object.fromEntries(Object.entries(qualityVetoReasons).map(([k,v])=>[k,(previousShortfall.droppedByReason?.[k]||0)+v]))
 },eligibleRows:rows.length}:sec.display?.shortfall||null;
 const status=sec.status==='BUILT_FROM_STALE_SOURCE'||Math.max(age,sourceAge)>FRESH_MS?'STALE':'FRESH',p=sec.presentation||{};
 const observedAt=new Date(Math.min(Date.parse(sec.asOf),sourceTime)).toISOString();
 const legacy=sec.legacyTop||[];
 return {data:{ok:true,version:2,engine:'arcy-radar-v3',network,chainId:NETWORKS[network].chainId,asOf:observedAt,freshness:status,
  ...(status==='STALE'?{staleReason:sec.status==='BUILT_FROM_STALE_SOURCE'?'UPSTREAM_MARKET_SOURCE_STALE':'V4_MARKET_OBSERVATION_OLDER_THAN_6H',staleAgeSeconds:Math.round(Math.max(age,sourceAge)/1000)}:{}),
  selection:'ARCY Opportunity Intelligence V4: research candidates ranked by verified project evidence, not 24h volume. WATCHLIST_NOT_VERIFIED rows are not verified opportunities. V5 Filter B rows (labelled established / growing projects, not early-stage) fill only empty slots. SCORE column remains arcy-discovery-2. Not a forecast.',
  discovery:{scoreVersion:'arcy-discovery-2',uniqueCandidates:p.uniqueCandidates??null},
  coverage:{ranked:rows.length},tokens:structuredClone(rows),categories:p.categories||null,
  ...(network==='arc'?{watchlist:structuredClone(p.watchlist||[])}:{}),
  sources:p.sources||[],attribution:p.attribution||[],statusLegend:p.statusLegend||null,
  opportunity:{version:OPPORTUNITY_VERSION,status,snapshotAsOf:sec.asOf,sourceRadarAsOf:sec.sourceRadarAsOf||null,generatedAt:snapshot.generatedAt,engineCommit:snapshot.engineCommit||null,
   servedList:'V4_OPPORTUNITY',shown:rows.length,target:targetFor(sec),shortfall,counts,
   shownByClass:removed?aggregate('discoveryClass','QUALIFIED'):sec.display?.byClass||null,
   shownByFilter:removed?aggregate('discoveryFilter','A_EARLY_DISCOVERY'):sec.display?.byFilter||null,
   shownByTier:removed?aggregate('discoveryTier','UNLABELLED'):sec.display?.byTier||null,
   shownByResearchTier:removed?aggregate('researchTier','UNLABELLED'):sec.display?.byResearchTier||null,
   filterB:sec.display?.filterB||null,universe:sec.universe||null,funnel:sec.funnel||null,
   qualityRowsRemovedAtServe:removed,qualityVetoReasons,
   legacyRemoved:legacy.filter(a=>!rows.some(r=>r.address===a)).length,carriedForward:sec.carriedForward===true,snapshotReadReason:reason||null,
   policy:'Snapshot computed outside visitor requests; served without a live provider call. V6 target up to 40 evidence-qualified rows per network; never padded. Legacy snapshots remain capped at 10.'}},reason:null};
}
// Legacy fallback marker: the legacy response is unchanged except for an additive explanation of why V4 was not served.
function markUnavailable(data,reason){
 if(data?.ok!==true)return data;
 // V4 gate ON but missing snapshot: even the legacy fallback must not reintroduce a known
 // verified exit hazard into a research watchlist. Gate OFF returns byte-identical V3 elsewhere.
 const ledger=state.data&&RISK_HOLDS.validate(state.data.riskLedger).ok?state.data.riskLedger:RISK_HOLDS.list(RISK_HOLDS.initial(null));
 const held=new Set(ledger.filter(x=>x.state==='HELD').map(x=>x.key));
 const safe=rows=>Array.isArray(rows)?rows.filter(x=>{
  if(held.has(data.chainId+':'+String(x.address||'').toLowerCase()))return false;
  if(data.network==='robinhood'||data.network==='pons')return !QUALITY.reason({...x,discoveryClass:x.opportunity?.discoveryClass||'QUALIFIED'},data.network);
  return true;
 }).map((x,i)=>({...x,rank:i+1})):rows;
 const tokens=safe(data.tokens),watchlist=safe(data.watchlist);
 return {...data,tokens,...(Array.isArray(data.watchlist)?{watchlist}:{}),
  opportunity:{version:OPPORTUNITY_VERSION,status:'UNAVAILABLE',reason:reason||'UNKNOWN',servedList:'LEGACY_DISCOVERY_2',criticalRiskRowsRemoved:(data.tokens?.length||0)-(tokens?.length||0)}};
}
// Back-compat for callers/tests of the earlier gate: prefer snapshot, else legacy marked.
async function apply(network,data,opts={}){
 if(!enabled(opts.env||process.env)||data?.ok!==true||data.network!==network)return data;
 const v=await serve(network,opts);
 return v.data||markUnavailable(data,v.reason);
}
function _reset(){state.at=0;state.data=null;state.reason=null;state.inflight=null;}
// Production publication gate. A snapshot is publishable only when it was built by THIS commit and every network section is a
// fresh build of the current ranking engine: no carried-forward or NOT_BUILT section, every row ranked by `rankVersion`, ten rows
// (or a fresh, recorded shortfall whose eligible pool really was smaller), unique exact contracts and no Pons/Robinhood overlap.
function publishable(snap,{commit=null,rankVersion=CUSTOM.VERSION,target=10}={}){
 const counts={},problems=[];
 if(!validate(snap).ok)problems.push('INVALID:'+validate(snap).reason);
 if(commit&&snap?.engineCommit!==commit)problems.push('ENGINE_COMMIT_MISMATCH');
 const keys=new Set();
 for(const n of ['arc','ethereum','robinhood','pons']){
  const sec=snap?.sections?.[n],rows=Array.isArray(sec?.rows)?sec.rows:[];counts[n]=rows.length;
  if(!sec||sec.status==='NOT_BUILT')problems.push(n+':NOT_BUILT:'+(sec?.reason||'MISSING'));
  else if(sec.carriedForward)problems.push(n+':CARRIED_FORWARD');
  if(sec&&sec.status!=='NOT_BUILT'){
   const gen=Date.parse(snap.generatedAt),at=Date.parse(sec.asOf),sourceAt=Date.parse(sec.sourceRadarAsOf||sec.asOf);
   if(!(Number.isFinite(at)&&Number.isFinite(sourceAt))||Math.max(at,sourceAt)>gen+300000)problems.push(n+':OBSERVATION_TIME_INVALID');
   else if(sec.status==='BUILT_FROM_STALE_SOURCE'||gen-Math.min(at,sourceAt)>FRESH_MS)problems.push(n+':STALE_SOURCE');
  }
  if(rows.some(r=>r.opportunity?.researchRank?.version!==rankVersion))problems.push(n+':OLDER_ENGINE_ROWS');
  if(rows.length<target){const sf=sec?.display?.shortfall;
   if(!(sf&&Number.isInteger(sf.rankedEligible)&&sf.rankedEligible===rows.length&&sf.shown===rows.length))problems.push(n+':INCOMPLETE_'+rows.length+'_OF_'+target);}
  if(rows.length>target)problems.push(n+':TOO_MANY_ROWS');
  for(const r of rows){const k=(sec.chainId||NETWORKS[n].chainId)+':'+n+':'+r.address;if(keys.has(k))problems.push(n+':DUPLICATE:'+r.address);keys.add(k);}
 }
 const pons=new Set((snap?.sections?.pons?.rows||[]).map(r=>r.address));
 const overlap=(snap?.sections?.robinhood?.rows||[]).filter(r=>pons.has(r.address)).length;
 if(overlap)problems.push('PONS_ROBINHOOD_OVERLAP:'+overlap);
 // a contract recorded as a factory-verified Pons launch is never published as a general Robinhood row
 const ledger=new Set((Array.isArray(snap?.ponsLaunchLedger)?snap.ponsLaunchLedger:[]).map(e=>String(e?.address||'').toLowerCase()));
 const known=(snap?.sections?.robinhood?.rows||[]).filter(r=>ledger.has(r.address)).map(r=>r.symbol);
 if(known.length)problems.push('ROBINHOOD_HAS_PONS_LAUNCH:'+known.join('+'));
 return {ok:problems.length===0,problems,counts,overlap,unique:keys.size};
}
// Section-isolated publication (issue #232). The strict gate above stays the definition of a COMPLETE Top 10. When it fails ONLY because
// some sections could not be rebuilt (carried forward with their own old asOf, or a carried section shortened by the risk/quality
// ledger, or no previous section at all), the healthy sections are still published: a Pons outage must not freeze Arc, Ethereum and
// Robinhood at an old timestamp. A degraded section keeps its true last-observed asOf, so the serving layer labels it STALE after
// 6 h and refuses it after 24 h; nothing is relabelled as current and no row is invented. Any structural, identity or engine problem
// (invalid schema, wrong engine commit, older-engine rows, duplicates, Pons/Robinhood overlap, a FRESH section that is itself short)
// still blocks publication of everything.
const DEGRADABLE=/^(?:[a-z]+:CARRIED_FORWARD|[a-z]+:STALE_SOURCE|[a-z]+:NOT_BUILT:.*|[a-z]+:INCOMPLETE_\d+_OF_\d+)$/;
function publishDecision(snap,opts={}){
 const strict=publishable(snap,opts),now=Number.isFinite(opts.now)?opts.now:Date.now();
 if(strict.ok)return {ok:true,mode:'COMPLETE',fresh:['arc','ethereum','robinhood','pons'],degraded:{},blocking:[],counts:strict.counts};
 const blocking=[],degraded={};
 for(const p of strict.problems){
  const n=/^([a-z]+):/.exec(p)?.[1];
  const sec=n?snap?.sections?.[n]:null;
  const carried=sec?.carriedForward===true,notBuilt=sec?.status==='NOT_BUILT',staleSource=strict.problems.includes(n+':STALE_SOURCE');
  const incompleteOk=/:INCOMPLETE_/.test(p)&&(carried||notBuilt);
  if(n&&DEGRADABLE.test(p)&&(carried||notBuilt||staleSource)&&(!/:INCOMPLETE_/.test(p)||incompleteOk)&&!/:OLDER_ENGINE_ROWS/.test(p))(degraded[n]=degraded[n]||[]).push(p);
  else blocking.push(p);
 }
 const gen=Date.parse(snap?.generatedAt||'');
 for(const n of Object.keys(degraded)){
  const sec=snap.sections[n];
  const at=Date.parse(sec.asOf||''),sourceAt=Date.parse(sec.sourceRadarAsOf||sec.asOf||'');
  if(sec.carriedForward){
   // a carried section must keep its own, strictly older observation time; a relabelled-as-current one never publishes
   if(!(Number.isFinite(at)&&Number.isFinite(gen)&&at<gen))blocking.push(n+':CARRIED_ASOF_NOT_OLDER_THAN_SNAPSHOT');
  }
  if(Number.isFinite(at)&&Number.isFinite(sourceAt)&&gen-Math.min(at,sourceAt)>STALE_MS)
   degraded[n].push(n+(sec.carriedForward?':CARRIED_BEYOND_24H_NOT_SERVED':':SOURCE_BEYOND_24H_NOT_SERVED'));
 }
 const fresh=['arc','ethereum','robinhood','pons'].filter(n=>!degraded[n]);
 if(!fresh.length)blocking.push('NO_FRESH_SECTION');
 void now;
 return {ok:blocking.length===0,mode:blocking.length===0?'SECTION_ISOLATED':'REFUSED',fresh,degraded,blocking,counts:strict.counts};
}
module.exports={publishDecision,publishable,applyMemory,build,validate,merge,read,apply,serve,markUnavailable,enabled,url,publicRow,_reset,SCHEMA,OPPORTUNITY_VERSION,FRESH_MS,STALE_MS,DEFAULT_REF};
