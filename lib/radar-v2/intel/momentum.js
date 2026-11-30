'use strict';
// ARCY Radar — early-momentum observations `arcy-momentum-1`.
// Pure function over evidence the builder ALREADY holds (no new request): completed daily candles of the exact pool (volume only
// from provider OHLCV), the provider's own 1h / 6h / 24h windows, ARCY's dated market memory and the compression engine.
// `observed` holds measurements, `signals` names the thresholds those measurements crossed. Neither is a forecast.
// A missing measurement is null and listed in `missing`; it is never zero and never counts for or against a project.
const VERSION='arcy-momentum-1';
const DAY=86400000;
const T=Object.freeze({
 MIN_ACTIVITY_USD:1000,  // below this 24h volume nothing counts as "expansion" (a tiny base makes any ratio meaningless)
 EXPANSION_DAY:1.3,      // last completed day >= 1.3x the median of the previous 7 days
 EXPANSION_WEEK:1.2,     // last 7 completed days >= 1.2x the previous 7
 EXPANSION_PACE:1.3,     // 6h volume annualised to a day >= 1.3x the 24h figure, and the last hour not slower than the 24h average
 DRY_UP:0.7,RE_EXPANSION:1.5, // 7 quiet days (median <= 0.7x of the earlier baseline), then 3 days >= 1.5x the quiet level
 RANGE_7D_PCT:20,MOVE_7D_PCT:15,   // consolidation
 LATE_7D_PCT:50,LATE_24H_PCT:25,FALL_24H_PCT:-15, // outside these bounds the move is not "early"
 LIQ_GROWTH_PCT:10,LIQ_FALL_PCT:-10,
 BUY_SHARE_MIN:0.5,BUY_SHARE_MAX:0.75,MIN_TRADES:50,
 MIN_SERIES_DAYS:21,MAX_SERIES_AGE_DAYS:3
});
const finite=v=>typeof v==='number'&&Number.isFinite(v);
const r2=v=>finite(v)?+v.toFixed(2):null;
const median=a=>{if(!a.length)return null;const s=[...a].sort((x,y)=>x-y),m=s.length>>1;return s.length%2?s[m]:(s[m-1]+s[m])/2;};
const sum=a=>a.reduce((s,v)=>s+v,0);
// The longer of the on-chain and provider series, completed UTC days only, and only when recent.
function completedDays(r,now){
 const pick=[r.ohlcvSeries,r.dailySeries].filter(s=>s?.points?.length).sort((a,b)=>b.points.length-a.points.length)[0]||null;
 if(!pick)return {points:[],volumePoints:[]};
 const today=Math.floor(now/DAY);
 const recent=list=>{const p=list.filter(x=>finite(x.t)&&finite(x.c)&&x.c>0&&Math.floor(x.t/DAY)<today);
  return p.length&&now-p.at(-1).t<=T.MAX_SERIES_AGE_DAYS*DAY?p:[];};
 // daily volume exists only in provider OHLCV
 const ohlcv=r.ohlcvSeries?.points?.length?recent(r.ohlcvSeries.points):[];
 return {points:recent(pick.points),volumePoints:ohlcv.filter(x=>finite(x.v))};
}
function assess(r,{now=Date.now()}={}){
 const {points,volumePoints}=completedDays(r,now),missing=[],signals=[];
 const o={volumePace1h:null,volumePace6h:null,volumeDayVs7dMedian:null,volumeWeekVsPriorWeek:null,volumeDryUpRatio:null,volumeReExpansionRatio:null,
  priceChange7dPct:null,priceRange7dPct:null,volatilityRatio:null,liquidityChangePct:null,liquiditySpanHours:null,buyShare24h:null,
  seriesDays:points.length,volumeDays:volumePoints.length};
 const vol24=finite(r.volume24hUsd)?r.volume24hUsd:null;
 const active=vol24!==null&&vol24>=T.MIN_ACTIVITY_USD;
 const w=r.activity?.volumeUsd;
 if(w&&finite(w.h24)&&w.h24>0){
  if(finite(w.h1))o.volumePace1h=r2(w.h1*24/w.h24);
  if(finite(w.h6))o.volumePace6h=r2(w.h6*4/w.h24);
 }
 if(o.volumePace6h===null)missing.push('INTRADAY_VOLUME_WINDOWS');
 const v=volumePoints.map(p=>p.v);
 if(v.length>=8){const base=median(v.slice(-8,-1));if(base>0)o.volumeDayVs7dMedian=r2(v.at(-1)/base);}
 if(v.length>=14){const prior=sum(v.slice(-14,-7));if(prior>0)o.volumeWeekVsPriorWeek=r2(sum(v.slice(-7))/prior);}
 if(v.length>=21){
  const baseline=median(v.slice(0,-10)),quiet=median(v.slice(-10,-3)),latest=median(v.slice(-3));
  if(baseline>0)o.volumeDryUpRatio=r2(quiet/baseline);
  if(quiet>0)o.volumeReExpansionRatio=r2(latest/quiet);
 }
 if(o.volumeWeekVsPriorWeek===null)missing.push('DAILY_VOLUME_7D');
 if(points.length>=8){
  const c=points.map(p=>p.c);o.priceChange7dPct=r2((c.at(-1)/c.at(-8)-1)*100);
  const last=c.slice(-7),lo=Math.min(...last),hi=Math.max(...last);o.priceRange7dPct=r2((hi-lo)/((hi+lo)/2)*100);
 }else missing.push('PRICE_HISTORY_7D');
 if(finite(r.compression?.metrics?.volatilityRatio))o.volatilityRatio=r.compression.metrics.volatilityRatio;
 const g=r.history?.growth;
 if(finite(g?.liquidityPct)){o.liquidityChangePct=g.liquidityPct;o.liquiditySpanHours=g.spanHours??null;}else missing.push('LIQUIDITY_TREND_72H');
 if(finite(r.buys24h)&&finite(r.sells24h)&&r.buys24h+r.sells24h>0)o.buyShare24h=r2(r.buys24h/(r.buys24h+r.sells24h));
 else missing.push('BUY_SELL_COUNTS');
 // No provider in use reports a unique-wallet SERIES: trader growth cannot be verified and is never inferred from trade counts.
 missing.push('UNIQUE_TRADER_GROWTH');
 const dailyExpansion=(o.volumeDayVs7dMedian!==null&&o.volumeDayVs7dMedian>=T.EXPANSION_DAY)||
  (o.volumeWeekVsPriorWeek!==null&&o.volumeWeekVsPriorWeek>=T.EXPANSION_WEEK);
 const intradayExpansion=o.volumePace6h!==null&&o.volumePace1h!==null&&o.volumePace6h>=T.EXPANSION_PACE&&o.volumePace1h>=1;
 if(active&&(dailyExpansion||intradayExpansion))signals.push('VOLUME_EXPANSION');
 if(active&&o.volumeDryUpRatio!==null&&o.volumeDryUpRatio<=T.DRY_UP&&o.volumeReExpansionRatio!==null&&o.volumeReExpansionRatio>=T.RE_EXPANSION)
  signals.push('VOLUME_DRY_UP_THEN_EXPANSION');
 if(active&&o.priceRange7dPct!==null&&o.priceRange7dPct<=T.RANGE_7D_PCT&&Math.abs(o.priceChange7dPct)<=T.MOVE_7D_PCT)signals.push('PRICE_CONSOLIDATION');
 if(['COMPRESSION_CONFIRMED','COMPRESSION_EMERGING','BREAKOUT_ACTIVITY_CONFIRMED'].includes(r.compression?.status))signals.push('VOLATILITY_COMPRESSION');
 if(o.liquidityChangePct!==null&&o.liquidityChangePct>=T.LIQ_GROWTH_PCT)signals.push('LIQUIDITY_GROWTH');
 const trades=finite(r.trades24h)?r.trades24h:null;
 if(o.buyShare24h!==null&&trades!==null&&trades>=T.MIN_TRADES&&o.buyShare24h>=T.BUY_SHARE_MIN&&o.buyShare24h<=T.BUY_SHARE_MAX)signals.push('BUY_SELL_BALANCE');
 const ch=finite(r.change24hPct)?r.change24hPct:null;
 const late=(o.priceChange7dPct!==null&&o.priceChange7dPct>T.LATE_7D_PCT)||(ch!==null&&(ch>T.LATE_24H_PCT||ch<T.FALL_24H_PCT));
 const liquidityFalling=o.liquidityChangePct!==null&&o.liquidityChangePct<T.LIQ_FALL_PCT||r.compression?.metrics?.liquidityStable===false;
 const has=k=>signals.includes(k);
 const structure=has('VOLATILITY_COMPRESSION')||has('PRICE_CONSOLIDATION')||has('VOLUME_DRY_UP_THEN_EXPANSION');
 // CREDIBLE needs expanding volume AND a price structure, on a measured history, before the price has already moved.
 // Quiet price or low volume alone is never enough.
 const credible=has('VOLUME_EXPANSION')&&structure&&!late&&!liquidityFalling&&ch!==null&&points.length>=T.MIN_SERIES_DAYS;
 const developing=!late&&!liquidityFalling&&['VOLUME_EXPANSION','VOLUME_DRY_UP_THEN_EXPANSION','VOLATILITY_COMPRESSION','LIQUIDITY_GROWTH'].some(has);
 return {version:VERSION,state:credible?'CREDIBLE_EARLY_MOMENTUM':developing?'DEVELOPING_ACTIVITY':'NO_EARLY_MOMENTUM_EVIDENCE',
  signals,observed:o,late,liquidityFalling:Boolean(liquidityFalling),missing,
  note:'Observed market measurements; not evidence of future price movement.'};
}
module.exports={VERSION,T,assess,completedDays};
