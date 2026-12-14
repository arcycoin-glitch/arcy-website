'use strict';
// ARCY Radar — mandatory quality gates and A/B/C tiers (`arcy-quality-tier-1`).
// Confirmed hazards (scam, honeypot, impersonation, identity conflict, dangerous controls, risk holds) stay in custom-filter's veto.
// The gates here remove what is NOT proven malicious but must never fill a Top 10 place. Each reason says which kind it is:
//   INSUFFICIENT_*   the market is too thin or too quiet (no accusation)
//   SUSPECTED_*      statistical indicators of artificial activity (explicitly unconfirmed)
//   EXHAUSTED_PUMP   an observed, dated price run-up that is already behind the entry
// A missing measurement never triggers a pump or manipulation gate.
const M=require('./momentum');
const TIER_VERSION='arcy-quality-tier-1';
const finite=v=>typeof v==='number'&&Number.isFinite(v);
const G=Object.freeze({
 MIN_VOLUME_24H:1000,
 PUMP_24H_PCT:70,        // current 24h change
 PUMP_7D_PCT:100,        // completed daily closes, 7 days
 PUMP_MULTIPLE:3,        // later close >= 3x an earlier close inside the window (daily series, or ARCY's own observations)
 PUMP_WINDOW_DAYS:14,
 PUMP_OBSERVED_24H_PCT:100,
 EXTREME_TURNOVER:10,    // 24h volume >= 10x the whole pool depth
 MIN_ACTIVITY_INDICATORS:2
});
// only indicators of the TRADING itself; provider disagreement is conflicting data, not manipulation
const ACTIVITY_INDICATORS=new Set(['THIN_LIQUIDITY_HIGH_VOLUME','WALLET_CONCENTRATION','WASH_TRADING_PATTERN','REPEATED_TRANSACTION_PATTERN',
 'ARTIFICIAL_ACTIVITY','SHORT_LIVED_VOLUME_SPIKE','LIQUIDITY_REMOVAL']);
// When two providers with full pool coverage disagree, the LOWER depth decides.
function conservativeLiquidity(r){
 const s=r.marketSpread?.liquidityUsd;
 if(!finite(r.liquidityUsd))return null;
 return finite(s?.min)&&!s.partialCoverage?Math.min(s.min,r.liquidityUsd):r.liquidityUsd;
}
function pumpEvidence(r,{now=Date.now()}={}){
 const why=[];
 if(finite(r.change24hPct)&&r.change24hPct>=G.PUMP_24H_PCT)why.push('24H_CHANGE_'+Math.round(r.change24hPct)+'PCT');
 const pts=M.completedDays(r,now).points;
 if(pts.length>=8){const c=pts.map(p=>p.c),d7=(c.at(-1)/c.at(-8)-1)*100;if(d7>=G.PUMP_7D_PCT)why.push('7D_CHANGE_'+Math.round(d7)+'PCT');}
 const win=pts.filter(p=>now-p.t<=(G.PUMP_WINDOW_DAYS+1)*86400000);
 if(win.length>=2){let low=win[0].c,best=1;for(const p of win){best=Math.max(best,p.c/low);low=Math.min(low,p.c);}
  if(best>=G.PUMP_MULTIPLE)why.push('DAILY_CLOSE_RUNUP_'+best.toFixed(1)+'X');}
 const h=r.history;
 if(finite(h?.maxRunupMultiple)&&h.maxRunupMultiple>=G.PUMP_MULTIPLE)why.push('OBSERVED_RUNUP_'+h.maxRunupMultiple+'X');
 if(finite(h?.peak24hRisePct)&&h.peak24hRisePct>=G.PUMP_OBSERVED_24H_PCT)why.push('OBSERVED_24H_RISE_'+Math.round(h.peak24hRisePct)+'PCT');
 return why;
}
// Historical Arc rallies are eligible for review only after seven complete, contiguous
// candles of the exact observed pool have formed after the last dated rally.
function arcConsolidation(r,now,why){
 if(r.network!=='arc'||!why.length||why.some(x=>/^(24H_CHANGE|7D_CHANGE)/.test(x)))return false;
 if(!finite(r.change24hPct)||Math.abs(r.change24hPct)>M.T.MOVE_7D_PCT||
    !finite(r.trades24h)||r.trades24h<M.T.MIN_TRADES)return false;
 if(!finite(r.history?.growth?.liquidityPct)||r.history.growth.liquidityPct<M.T.LIQ_FALL_PCT||
    !finite(r.history.growth.spanHours)||r.history.growth.spanHours<72||r.history?.flags?.includes('LIQUIDITY_REMOVAL_OBSERVED'))return false;
 const day=86400000,today=Math.floor(now/day);
 const daily=(r.ohlcvSeries?.points||[]).filter(p=>p.t>=(today-7)*day&&p.t<today*day);
 if(daily.length!==7||daily.some((p,i)=>Math.floor(p.t/day)!==today-7+i||
    ![p.h,p.l,p.c,p.v].every(x=>finite(x)&&x>0)||p.l>p.c||p.h<p.c))return false;
 const last=daily.at(-1);
 const lo=Math.min(...daily.map(p=>p.l)),hi=Math.max(...daily.map(p=>p.h));
 if((hi-lo)/((hi+lo)/2)*100>M.T.RANGE_7D_PCT||
    Math.abs(last.c/daily[0].c-1)*100>M.T.MOVE_7D_PCT||
    !finite(r.priceUsd)||r.priceUsd<lo||r.priceUsd>hi)return false;
 if(why.some(x=>x.startsWith('DAILY_CLOSE_RUNUP_'))){
  const points=M.completedDays(r,now).points.filter(p=>now-p.t<=(G.PUMP_WINDOW_DAYS+1)*day);
  let low=Infinity,above=false,lastCrossing=null;
  for(const p of points){
   const next=p.c/low>=G.PUMP_MULTIPLE;
   if(next&&!above)lastCrossing=p.t;
   above=next;
   low=Math.min(low,p.c);
  }
  if(lastCrossing===null||lastCrossing>=daily[0].t)return false;
 }
 const h=r.history||{};
 if(why.some(x=>x.startsWith('OBSERVED_RUNUP_'))&&(!finite(h.maxRunupAt)||h.maxRunupAt>=daily[0].t))return false;
 if(why.some(x=>x.startsWith('OBSERVED_24H_RISE_'))&&(!finite(h.latestPump24hAt)||h.latestPump24hAt>=daily[0].t))return false;
 return true;
}
// Returns null or {code, evidence}. `floor` = the network's existing research liquidity floor.
function gate(r,{floor,now=Date.now()}={}){
 const liq=conservativeLiquidity(r);
 if(!finite(liq)||liq<floor)return {code:'INSUFFICIENT_LIQUIDITY',evidence:['liquidity '+(finite(liq)?Math.round(liq):'unobserved')+' < floor '+floor]};
 if(!finite(r.volume24hUsd)||r.volume24hUsd<G.MIN_VOLUME_24H)return {code:'INSUFFICIENT_TRADING_ACTIVITY',evidence:['24h volume below '+G.MIN_VOLUME_24H]};
 const turnover=r.volume24hUsd/liq;
 const indicators=[...new Set((r.integrity?.suspicious||[]).filter(x=>ACTIVITY_INDICATORS.has(x)))];
 if(turnover>G.EXTREME_TURNOVER)return {code:'SUSPECTED_ARTIFICIAL_ACTIVITY',evidence:['volume/liquidity '+turnover.toFixed(1)+'x']};
 if(indicators.length>=G.MIN_ACTIVITY_INDICATORS)return {code:'SUSPECTED_ARTIFICIAL_ACTIVITY',evidence:indicators};
 const pump=pumpEvidence(r,{now});
 if(pump.length&&!arcConsolidation(r,now,pump))return {code:'EXHAUSTED_PUMP',evidence:pump};
 return null;
}
// ── tiers ───────────────────────────────────────────────────────────────────────────────────────────────────────
const TIERS=Object.freeze({A_QUALIFIED:0,B_EMERGING:1,C_MOMENTUM_WATCH:2});
const SHARP=['SUSPICIOUS_ACTIVITY','HISTORICAL_PRICE_EVENT','ALREADY_SPIKED_24H','SHARP_DAILY_FALL','EXCESSIVE_VOLUME_TO_LIQUIDITY','PROVIDER_DISAGREEMENT','CONCENTRATED_TRADING_ACTIVITY'];
const STRONG_PROFILE=new Set(['OFFICIAL_PROJECT','SELF_PUBLISHED_PROJECT_SITE']);
// A: strong identity, depth >= 2x floor, healthy two-sided activity, credible early momentum, no sharp warning.
// B: credible profile at or above the floor with developing activity. C: every other gate-passing project.
function tier(r,{floor,profileLevel,momentum,warnings=[]}){
 const liq=conservativeLiquidity(r),vol=r.volume24hUsd,turnover=liq>0?vol/liq:null;
 const trades=finite(r.trades24h)?r.trades24h:null;
 const blockA=[],sharp=warnings.filter(w=>SHARP.includes(w));
 if(!STRONG_PROFILE.has(profileLevel))blockA.push('PROJECT_PROFILE_NOT_STRONG');
 if(!finite(liq)||liq<2*floor)blockA.push('LIQUIDITY_BELOW_TWICE_FLOOR');
 if(trades===null)blockA.push('TRADE_COUNT_NOT_OBSERVED');else if(trades<M.T.MIN_TRADES)blockA.push('TOO_FEW_TRADES');
 if(turnover===null||turnover<0.02||turnover>5)blockA.push('TURNOVER_OUTSIDE_HEALTHY_RANGE');
 if(momentum?.state!=='CREDIBLE_EARLY_MOMENTUM')blockA.push('EARLY_MOMENTUM_NOT_CREDIBLE');
 if(sharp.length)blockA.push('OPEN_WARNING_'+sharp[0]);
 if(!blockA.length)return {version:TIER_VERSION,tier:'A_QUALIFIED',reasons:[]};
 if(!sharp.length&&['CREDIBLE_EARLY_MOMENTUM','DEVELOPING_ACTIVITY'].includes(momentum?.state))
  return {version:TIER_VERSION,tier:'B_EMERGING',reasons:blockA.slice(0,5)};
 return {version:TIER_VERSION,tier:'C_MOMENTUM_WATCH',reasons:blockA.slice(0,5)};
}
module.exports={TIER_VERSION,TIERS,G,ACTIVITY_INDICATORS,conservativeLiquidity,pumpEvidence,arcConsolidation,gate,tier};
