'use strict';
// Read official launch records at the report block. Configuration is not a
// simulated swap, a total execution fee, or a full audit of the launch stack.
const {AsyncLocalStorage}=require('node:async_hooks');
const requestScope=new AsyncLocalStorage();
const {PONS}=require('../../../lib/radar-v2/sources');
const {launchObservation}=require('../../../lib/radar-v2/pons');
const keccak=require('../../../lib/keccak');
const {address,ZERO,recorder}=require('./mechanics-v8-evidence');
const {withTimeout}=require('./timeout');
const selector=s=>keccak(Buffer.from(s)).slice(0,10);
const arg=a=>a.slice(2).padStart(64,'0');
const word=(r,i)=>r.slice(2+i*64,2+(i+1)*64);
const uint=w=>/^[0-9a-f]{64}$/i.test(w||'')?BigInt('0x'+w):null;
const addr=w=>/^0{24}[0-9a-f]{40}$/i.test(w||'')?address('0x'+w.slice(24)):null;
const readUint=r=>typeof r==='string'&&/^0x[0-9a-f]{64}$/i.test(r)?uint(r.slice(2)):null;
const rate=(v,max)=>v!==null&&v>=0n&&v<=BigInt(max);
async function inspect({network,address:token,block,rpc,deadline=Date.now()+2200}){
 token=address(token);
 if(network!=='robinhood'||!token||!/^0x[0-9a-f]+$/i.test(block||'')||typeof rpc!=='function')return null;
 const context={chainId:4663,network,address:token,block,provider:'Robinhood Chain RPC'};
 const stamp=recorder(context);
 const call=async(to,sig,a='')=>{
  if(Date.now()>=deadline)throw Error('Launch fee read deadline');
  const data=selector(sig)+a;
  return requestScope.run({token,block,to,data},()=>rpc('eth_call',[{to,data},block]));
 };
 const settled=await Promise.allSettled(PONS.factories.map(f=>call(f,'getLaunchedToken(address)',arg(token))));
 const candidates=[];
 for(let i=0;i<settled.length;i++){
  const result=settled[i],factory=PONS.factories[i],version=PONS.versions[factory];
  if(result.status!=='fulfilled')continue;
  const raw=result.value,obs=launchObservation(raw,token,version);
  if(obs.status==='MEMBER')candidates.push({factory,version,raw,launch:obs.launch});
 }
 if(candidates.length!==1||settled.some(r=>r.status!=='fulfilled'))return null;
 const {factory,version,raw,launch}=candidates[0];
 const base={factory,version,phase:version==='v2'?launch.phase:null,creator:launch.deployer,
  sourceUrl:version==='v2'?'https://docs.ponsfamily.com/v2':'https://docs.ponsfamily.com/',
  externalAuthorityStatus:'NOT_VERIFIED',totalExecutionFeeStatus:'NOT_VERIFIED'};
 const make=(value,status,method)=>({value,dataState:'DATA_FOUND',status,chainId:4663,network,
  source:'Robinhood Chain RPC / pons launch configuration',freshness:{block,retrievedAt:new Date().toISOString()},
  evidence:[stamp({...base,scope:'Configured launch-specific rates only; external control, execution, slippage and gas not audited.'},'LAUNCHPAD_FEE_CONFIGURATION',method,status)]});
 if(version==='v1'){
  const fee=uint(word(raw,10));
  if(!rate(fee,1000000)||!address(launch.pairToken)||launch.pairToken===ZERO)return null;
  return make({...base,poolFeeMillionths:fee.toString(),feeBasis:'FACTORY_CONFIGURED_V3_POOL_FEE'},
   'GETTER_REPORTED','Official factory getLaunchedToken(address): poolFee');
 }
 const curve=address(launch.curve),creatorTax=uint(word(raw,8)),poolFee=uint(word(raw,6));
 if(!curve||curve===ZERO||!rate(creatorTax,1000)||!rate(poolFee,1000000))return null;
 const values=await Promise.allSettled([call(curve,'feeBps()'),call(curve,'creatorTaxBps()'),call(factory,'getLaunchFeePolicy(address)',arg(token))]);
 const read=i=>values[i].status==='fulfilled'?values[i].value:null;
 const baseFee=readUint(read(0)),curveTax=readUint(read(1));
 if(baseFee!==null&&!rate(baseFee,10000)||curveTax!==null&&(!rate(curveTax,1000)||curveTax!==creatorTax))return null;
 const ordinary=baseFee!==null&&curveTax!==null?baseFee+curveTax:null;
 if(ordinary!==null&&ordinary>10000n)return null;
 const policy=read(2),hookFee=typeof policy==='string'&&/^0x[0-9a-f]{320}$/i.test(policy)?uint(word(policy,3)):null;
 const v={...base,curve,baseFeeBps:baseFee?.toString()??null,creatorTaxBps:curveTax?.toString()??null,
  poolFeeMillionths:poolFee.toString(),hookFeeBps:rate(hookFee,10000)?hookFee.toString():null,
  ordinaryCurveFeeBps:launch.phase===0&&ordinary!==null?ordinary.toString():null,
  openingTaxStatus:'NOT_VERIFIED',feeBasis:'PINNED_LAUNCH_CONFIGURATION'};
 return make(v,'GETTER_REPORTED','Official factory launch record + curve feeBps()/creatorTaxBps() + optional launch fee policy');
}
async function attach(card,options){
 if(options.network!=='robinhood'||!card?.fields)return card;
 // Known pons template or positive factory read, never infer membership from a symbol.
 // Keep the optional reads on a strict wall-clock budget; no failure alters existing fields.
 let field;
 try{field=await withTimeout(inspect(options),2200,'Launch fee read deadline');}catch{}
 return field?{...card,supplementary:{...card.supplementary,launchpadFees:field}}:card;
}
module.exports={inspect,attach,activeRequest:()=>requestScope.getStore(),MAX_REQUESTS:PONS.factories.length+3};
