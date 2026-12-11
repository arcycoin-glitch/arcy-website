'use strict';
// Mechanics-only read-only enrichment. No holder, market or worker dependency.
const {chain}=require('./chains');
const keccak=require('../../../lib/keccak');
const {nonDelegating}=require('../../../lib/mechanics-runtime');
const {addressWord}=require('./admin-getters');
const {createReader}=require('./source-request');
const crypto=require('node:crypto');
const authority=require('./mechanics-v8-authority');
const runtimeReview=require('./mechanics-v8-source');
const {recorder}=require('./mechanics-v8-evidence');
const reader=createReader({ttlMs:300000,maxEntries:32});
const WORD=/^0x[0-9a-f]{64}$/i,CODE=/^0x(?:[0-9a-f]{2})+$/i,ADDRESS=/^0x[0-9a-f]{40}$/i;
const SLOTS=Object.freeze({
 implementation:'0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc',
 beacon:'0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50',
 admin:'0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103',
 legacy:'0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3',
 legacyAdmin:'0x10d6a54a4754c8869d6886b5f5d7fbfa5b4522237ea5c60d11bc4e7a1ff9390b'
});
// Reviewed full-source fingerprints, NEVER token addresses, names or selectors alone.
const PROFILES=Object.freeze({
 [require('./mechanics-compiled-runtime').DIGEST]:'RECOMPILED_ROLE_BURN_MINT',
 '2fe87a0ede258f1d3827f837a1a42c860542e346867f64fe5c89fdb7feefe90b':'FIXED_SUPPLY_POOL_SETUP',
 '9799263b22d762e31d781b80bcf9efa38e24917e39a5d75c683ad04f80ce5965':'CAPPED_FEE_LEGACY_TOKEN',
 '292fad46b97e1b50bd191dfd857de081abfb199ad96ff02a055124da4a708cf2':'TIMED_CAPPED_MINTER',
 '3424b81acc01fc833b18f1e2341511fe1bffdd065376112ef979243834e13ba4':'WARD_AUTH_TOKEN',
 // Mechanics V6: Ethereum Sky.sol (SKY). Complete source reviewed: wards auth mint/rely/deny, full-value transfer/transferFrom
 // (reject only zero/self recipient), holder/allowance burn, permit; no pause, blacklist or fee. Same claims as the DAI-style profile.
 '039eb7a050281c1170fa41bf8525e2b159cb53f92ebaa44f975294c15b64be5d':'WARD_AUTH_TOKEN',
 '5f75f27c6b98783b82c28164831948668e502ee20bd302aaaeff35c74dbda664':'ALLOWANCE_MINTER_TOKEN',
 '82f4da21cdb0464ca580be2847548393fa678d7e06310fc169d74663ede571fd':'REGISTRY_AUTH_TOKEN',
 'f4abba6aa7071125168a9b9ea39cdfd08f01835d3c59aa74c55173c71e50daa1':'INITIALIZED_REWARD_LAUNCH_TOKEN',
 // Exact source and pinned runtime verified for Arc LaunchToken.sol (POLL).
 '7efbe9dc6a4a5b3d698f0d876e29844422bc000da755223e04738ff11dd13802':'FIXED_SUPPLY_BURNABLE_LAUNCH',
 'd8d6edfc12f71433b5efe6ab623af4db5b160750902daa4f08fe337865087ceb':'ALLOWANCE_MINTER_TOKEN',
 ...require('./mechanics-reviewed-v4').PROFILES,
 ...require('./mechanics-reviewed-tokens').PROFILES
});
const REVIEWED_LEGACY_PROXY='b49bec6077f927208196e052c2a55e5a37fe21fd8e9e1dc8e90f6f1116cf8c7e';
// a3ba0c7d…: ZeppelinOS AdminUpgradeabilityProxy (PAXG/BUSD outer source, Mechanics V5 review: ifAdmin admin surface,
// non-admin calls delegate to the zos implementation slot, admin in the zos admin slot).
const reviewedLegacy=digest=>[REVIEWED_LEGACY_PROXY,'316b86e4d73ad7a683188f2ac85162c763fd055d47d44c2be790d54b83a73a49','a3ba0c7db5955fb767f442aa5051daf19604498dc8bf7f8885ee90f6cec0b578'].includes(digest);
const REVIEWED_BEACON_PROXY='922425867904c46fb129080ebcd685ba70e0afb5aaa9fdc47b5f9327cee41196';
const selector=s=>keccak(Buffer.from(s)).slice(0,10);
function digest(sources){return crypto.createHash('sha256').update(JSON.stringify(Object.entries(sources).map(([p,x])=>[p,x.content]).sort(([a],[b])=>a.localeCompare(b)))).digest('hex');}
function validateSource(d,{chainId,address,code}){
 if(String(d?.chainId)!==String(chainId)||d?.address?.toLowerCase()!==address.toLowerCase())throw Error('SOURCE_IDENTITY_MISMATCH');
 if(!['match','exact_match'].includes(d.runtimeMatch)||!CODE.test(code)||d.runtimeBytecode?.onchainBytecode?.toLowerCase()!==code.toLowerCase())throw Error('SOURCE_BYTECODE_MISMATCH');
 if(!Array.isArray(d.abi)||!d.abi.every(f=>f&&typeof f.type==='string'&&(f.type!=='function'||typeof f.name==='string'&&Array.isArray(f.inputs)&&Array.isArray(f.outputs)&&[...f.inputs,...f.outputs].every(p=>typeof p?.type==='string')))||!d.sources||!Object.keys(d.sources).length||!Object.values(d.sources).every(x=>typeof x?.content==='string'))throw Error('SOURCE_SCHEMA_INVALID');
 return {abi:d.abi,digest:digest(d.sources),runtimeMatch:d.runtimeMatch,compilation:d.compilation,immutableReferences:d.runtimeBytecode.immutableReferences};
}
async function sourceFor(cfg,address,code,diagnostics){
 const compiled=require('./mechanics-compiled-runtime').match(code);
 if(compiled)return compiled;
 const url='https://sourcify.dev/server/v2/contract/'+cfg.chainId+'/'+address+'?fields=abi,sources,compilation,runtimeBytecode';
 try{
  const body=await reader.json(url,{maxBytes:4*1024*1024,timeoutMs:4000,validate:d=>{const yul=require('./mechanics-yul');if(yul.matchedYul(d,{chainId:cfg.chainId,address,code})){if(yul.reviewed(d,{chainId:cfg.chainId,address,code}))return true;throw Error('UNSUPPORTED_SOURCE_LANGUAGE_YUL');}validateSource(d,{chainId:cfg.chainId,address,code});return true;}});
  const reviewedYul=require('./mechanics-yul').reviewed(body,{chainId:cfg.chainId,address,code});
  const checked=reviewedYul||validateSource(body,{chainId:cfg.chainId,address,code});
  const family=reviewedYul?null:runtimeReview.classify(body.sources,body.compilation);
  const opts={lib:require('./oz-library-hashes'),main:typeof body.compilation?.name==='string'?body.compilation.name:undefined};
  let template=null,templateDiagnostic=null;
  if(!reviewedYul)try{const oz=require('./oz-template');template=oz.analyze(body.sources,opts);if(!template)templateDiagnostic=oz.diagnose(body.sources,opts)?.reason||'NOT_CLASSIFIED';}catch{}
  return {...checked,subjectAddress:address,runtimeFamily:family,...(template?{template}:{}),templateDiagnostic,
   sourceProvider:'Sourcify',sourceAssurance:'EXACT_DEPLOYED_BYTECODE_MATCH',
   url,retrievedAt:new Date(reader.observedAt(url)).toISOString()};
 }catch(e){
  const reason=e.httpStatus===404?'SOURCE_CODE_UNAVAILABLE':e.httpStatus===429?'SOURCE_RATE_LIMIT':
   e.code==='SOURCE_TIMEOUT'?'SOURCE_TIMEOUT':
   /exceeds .*size limit/.test(e.message)?'SOURCE_RESPONSE_LIMIT':e.code==='SOURCE_CAPACITY_LIMIT'?'SOURCE_CAPACITY_LIMIT':
   ['SOURCE_BYTECODE_MISMATCH','SOURCE_IDENTITY_MISMATCH','SOURCE_SCHEMA_INVALID','UNSUPPORTED_SOURCE_LANGUAGE_YUL'].includes(e.message)?e.message:
   e.code==='SOURCE_SCHEMA_INVALID'?'SOURCE_SCHEMA_INVALID':'SOURCE_API_FAILED';
  diagnostics.push({source:'Sourcify',address,chainId:cfg.chainId,sourceUrl:url,reason});
  // Unpublished source only: a curated, exact-matched sibling reference may be reused (see mechanics-sibling-runtime.js).
  // The caller still re-reads this token's own immutable getters at the pinned block before any field is published.
  if(e.httpStatus===404){const sibling=require('./mechanics-sibling-runtime'),hit=sibling.match(code,cfg.chainId);if(hit)return sibling.reference({cfg,code,reader,diagnostics,hit});}
  // One bounded no-key fallback; do not bypass source mismatch or rate limits.
  // The baseline and production contract explicitly prohibit additional
  // source requests. Keep this optional fallback disabled unless an operator
  // has independently approved its bounded public API budget.
  if(process.env.MECHANICS_BLOCKSCOUT_FALLBACK_ENABLED==='true'&&
    (e.httpStatus===404||e.httpStatus>=500||e.code==='SOURCE_TIMEOUT'||e.code==='SOURCE_CIRCUIT_OPEN')){
   return require('./mechanics-blockscout').retrieve({cfg,address,code,reader,diagnostics});
  }
  return null;
 }
}
function abiFn(source,signature,type){
 const name=signature.slice(0,signature.indexOf('(')),inputs=signature.slice(signature.indexOf('(')+1,-1).split(',').filter(Boolean);
 return source?.abi?.some(f=>f.type==='function'&&f.name===name&&['view','pure'].includes(f.stateMutability)&&f.inputs?.map(x=>x.type).join(',')===inputs.join(',')&&f.outputs?.length===1&&f.outputs[0].type===type);
}
function decodeArray(raw,max=32){
 if(typeof raw!=='string'||!/^0x(?:[0-9a-f]{64})+$/i.test(raw)||raw.length>2+(max+2)*64)return null;
 const words=raw.slice(2).match(/.{64}/g);if(words.length<2||BigInt('0x'+words[0])!==32n)return null;
 const n=Number(BigInt('0x'+words[1]));if(n<1||n>max||words.length!==n+2)return null;
 const addresses=words.slice(2).map(w=>addressWord('0x'+w));return addresses.every(Boolean)&&new Set(addresses).size===n?addresses:null;
}
async function inspect({network,address,block,rpc,sourceLoader=sourceFor,onSupplementary=null,card=null}={}){
 const cfg=chain(network);if(!ADDRESS.test(address||'')||!/^0x[0-9a-f]+$/i.test(block||'')||typeof rpc!=='function')throw Error('Invalid Mechanics identity');
 address=address.toLowerCase();const diagnostics=[],fields={},details={block,chainId:cfg.chainId,address,observations:[],sources:[],failures:diagnostics};
 const now=Date.now(),provider=cfg.label+' RPC';
 const stamp=recorder({chainId:cfg.chainId,network,address,block,provider,observedAt:new Date(now).toISOString()});
 const reads=new Map(),sources=new Map(),provenance=[];let active=0,cacheHits=0;
 const waiters=[],deadline=now+14000;
 const read=(method,params)=>{const key=method+JSON.stringify(params);if(reads.has(key)){cacheHits++;return reads.get(key);}const p=(async()=>{if(active>=4)await new Promise(r=>waiters.push(r));active++;let timer;try{const timeoutMs=Math.min(4000,deadline-Date.now());if(timeoutMs<=0)throw Error('Mechanics read budget exceeded');const onProvider=host=>{
  if(provenance.length>=64||!/^[a-z0-9.:-]{1,160}$/i.test(host||''))return;
  const contractAddress=method==='eth_call'?params[0]?.to:params[0];
  provenance.push({provider:host,method,contractAddress,block,
   ...(method==='eth_call'?{selector:params[0]?.data?.slice(0,10),caller:params[0]?.from||null}:method==='eth_getStorageAt'?{slot:params[1]}:{})});
 };
 return await Promise.race([rpc(method,params,{timeoutMs,onProvider}),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Mechanics RPC timeout')),timeoutMs);})]);}finally{clearTimeout(timer);active--;waiters.shift()?.();}})();reads.set(key,p);return p;};
 const safe=async(method,params)=>{try{return await read(method,params)}catch(e){const contractAddress=method==='eth_call'?params[0]?.to:params[0];
  diagnostics.push(stamp({source:provider,contractAddress,
   ...(method==='eth_call'?{selector:params[0]?.data?.slice(0,10)}:method==='eth_getStorageAt'?{slot:params[1]}:{}),
   reason:e?.code==='GETTER_REVERTED'?'GETTER_REVERTED':e?.code==='RPC_RATE_LIMIT'||e?.httpStatus===429||/429/.test(String(e?.message))?'RPC_RATE_LIMIT':/timeout|budget/i.test(String(e?.message))?'RPC_TIMEOUT':'RPC_READ_FAILED'},'RPC_FAILURE',method,'UNKNOWN'));return null;}};
 const sourceAt=(a,c)=>{
  if(sources.has(a))return sources.get(a);
  const p=(async()=>{
   const remaining=deadline-Date.now();
   if(remaining<=0){diagnostics.push(stamp({contractAddress:a,reason:'SOURCE_INSPECTION_DEADLINE'},'SOURCE_FAILURE','Verified source lookup','UNKNOWN'));return null;}
   let timer,expired=false;
   try{return await Promise.race([Promise.resolve().then(()=>sourceLoader(cfg,a,c,diagnostics)),new Promise((_,reject)=>{
    timer=setTimeout(()=>{expired=true;reject(Error('Inspection deadline'));},remaining);
   })]);}catch{
    diagnostics.push(stamp({contractAddress:a,reason:expired?'SOURCE_INSPECTION_DEADLINE':'SOURCE_LOADER_FAILED'},'SOURCE_FAILURE','Verified source lookup','UNKNOWN'));
    return null;
   }finally{clearTimeout(timer);}
  })();
  sources.set(a,p);return p;
 };
 const call=(to,signature,args='')=>safe('eth_call',[{to,data:selector(signature)+args},block]);
 const word=async(to,signature,args='')=>{const raw=await call(to,signature,args);return WORD.test(raw||'')?raw:null;};
 const fact=(value,method,extra={},status='ON_CHAIN')=>{const observedAt=new Date().toISOString();return {value,dataState:'DATA_FOUND',status,chainId:cfg.chainId,network,source:provider+' / contract evidence',freshness:{block,retrievedAt:observedAt},evidence:[stamp(extra,'PINNED_CONTRACT_OBSERVATION',method,status)]};};
  const code=await safe('eth_getCode',[address,block]);if(!CODE.test(code||'')||/^0xef/i.test(code)){diagnostics.push({reason:'RUNTIME_UNSUPPORTED_OR_UNAVAILABLE'});return {fields,details};}
 const runtimeCodeHash=keccak(Buffer.from(code.slice(2),'hex'));details.runtimeCodeHash=runtimeCodeHash;
 const sourcePromise=sourceAt(address,code);
 const roots=[];
 let target=address,targetCode=code,beacon=null,kind=null,admin=null,slots={},beaconSource=null;
 const recordSource=(a,s)=>{if(s&&!details.sources.some(x=>x.address===a))details.sources.push(stamp({
  address:a,contractAddress:a,digest:s.digest,url:s.url,retrievedAt:s.retrievedAt,runtimeMatch:s.runtimeMatch,sourceProvider:s.sourceProvider||null
 },'SOURCE_BINDING','Pinned runtime and verified source correspondence','VERIFIED'));};
 // Exact immutable forwarders only: canonical EIP-1167 (45 bytes) and the Solady LibClone 44-byte variant (PUSH0-free, RETURNDATASIZE
 // zeros). Both are pure CALLDATACOPY -> DELEGATECALL(impl) -> RETURNDATACOPY/RETURN|REVERT with no storage, admin or upgrade path.
 const clone=require('./mechanics-v8-path').cloneTarget(code);
 const deployed=async a=>{if(!a||a===address)return null;const c=await safe('eth_getCode',[a,block]);return CODE.test(c||'')&&!/^0xef/i.test(c)?c:null;};
 if(nonDelegating(code))fields.contractArchitecture=fact('NON-PROXY · runtime verified','Conservative complete runtime control-flow inspection',{runtimeCodeHash,scope:'No reachable DELEGATECALL, CALLCODE or SELFDESTRUCT; all JUMPDESTs are roots, metadata retained. External forwarding, permissions and future governance remain separate.'});
 else if(clone){target=clone.address;targetCode=await deployed(target);
  if(targetCode)kind=clone.kind;
  else details.delegationPath={addresses:[address],storageContext:address,status:target===address?'CYCLE':'TARGET_CODE_UNAVAILABLE',candidate:target};
 }
 else{
  const entries=await Promise.all(Object.entries(SLOTS).map(async([key,slot])=>[key,addressWord(await safe('eth_getStorageAt',[address,slot,block]))]));slots=Object.fromEntries(entries);admin=slots.admin;
  for(const [key,label]of [['implementation','EIP-1967 implementation'],['legacy','Legacy implementation slot']]){const c=await deployed(slots[key]);if(c){target=slots[key];targetCode=c;kind=label;break;}}
  if(!kind&&slots.beacon){const bcode=await deployed(slots.beacon);if(bcode){beacon=slots.beacon;const impl=addressWord(await safe('eth_call',[{from:address,to:beacon,data:selector('implementation()')},block]));const c=await deployed(impl);if(c){target=impl;targetCode=c;kind='EIP-1967 beacon';}}}
  if(!kind){
   // Loupe reports are explicitly observations, not proof of selector routing.
   const facets=decodeArray(await call(address,'facetAddresses()'));
   if(facets){const codes=await Promise.all(facets.map(deployed));if(codes.every(Boolean))details.observations.push({method:'facetAddresses()',facets,block,runtimeCodeHash,scope:'Diamond candidate only. Reported facet bytecode exists; actual selector routing/upgrade authority remains NOT VERIFIED.'});}
  }
 }
 let outer=await sourcePromise;
 // Token-specific state check for a sibling-reference source: this token's OWN getters must return exactly its own
 // immutable words at the pinned block, and the reference ABI must declare them. Any miss fails closed (no source).
 if(outer?.siblingReview){const checks=await Promise.all(Object.entries(outer.siblingReview.getters).map(async([name,id])=>abiFn(outer,name+'()','address')&&addressWord(await call(address,name+'()'))===outer.siblingReview.immutables[id]));if(!checks.length||!checks.every(Boolean)){diagnostics.push({reason:'SIBLING_TOKEN_STATE_MISMATCH',family:outer.siblingReview.family});outer=null;}}
 recordSource(address,outer);
 const family=outer?.runtimeFamily?.kind;
 const diamond=family==='DIAMOND'&&await require('./mechanics-v8-diamond').resolve({subject:address,source:outer,stamp,
  storageAt:slot=>safe('eth_getStorageAt',[address,slot,block]),codeAt:deployed,sourceAt});
 if(diamond){
  details.diamondRoutes=diamond.routes;
  roots.push(diamond.authority);
  fields.contractArchitecture=fact('EIP-2535 diamond · reviewed selector dispatch','Reviewed diamond runtime + pinned selector routing',
   {sourceDigest:outer.digest,sourceReference:outer.runtimeFamily.sourceReference,storageContext:address,selectorRoutes:diamond.routes,
    scope:'Only the selected routing entries are read; arbitrary facets, token ABI, all permissions and all upgrade paths are not inferred.'});
  kind=null;target=address;targetCode=code;admin=null;
 }
 const legacyBound=reviewedLegacy(outer?.digest)&&kind==='Legacy implementation slot';
 const proxyFamily=require('./mechanics-reviewed-v4').PROXY_SOURCES[outer?.digest];
 let adminBinding=null;
 if(legacyBound){
  admin=addressWord(await safe('eth_getStorageAt',[address,SLOTS.legacyAdmin,block]));
  adminBinding='LEGACY_PROXY_ADMIN';
 }else if(kind==='EIP-1967 implementation'&&family==='TRANSPARENT'){
  if(outer.runtimeFamily.release.startsWith('v5.')){
   const immutable=runtimeReview.immutableAddress(code,outer.immutableReferences);
   if(immutable&&admin!==immutable)diagnostics.push(stamp({slot:SLOTS.admin,slotValue:admin,immutableValue:immutable,reason:'ADMIN_SLOT_IMMUTABLE_MISMATCH'},'CONFLICT','Immutable transparent admin vs EIP-1967 slot','CONFLICTED'));
   admin=immutable;
  }
  adminBinding='TRANSPARENT_PROXY_ADMIN';
 }else if(kind==='EIP-1967 implementation'&&proxyFamily==='REVIEWED_TRANSPARENT_EIP1967'){
  adminBinding='TRANSPARENT_PROXY_ADMIN';
 }
 if(adminBinding)roots.push(authority.root(admin,adminBinding,'Proxy upgrade entry point',admin?'CONFIRMED_AUTHORITY':'UNKNOWN_AUTHORITY',outer,
  {method:adminBinding==='LEGACY_PROXY_ADMIN'?'Reviewed legacy upgrade gate and admin slot':'Reviewed transparent upgrade gate and pinned admin',implementation:target}));
 else if(admin)roots.push(authority.root(admin,'UNBOUND_ADMIN_SLOT','Upgrade permission not established','CANDIDATE_CONTROLLER',outer,{method:'eth_getStorageAt',slot:SLOTS.admin}));
 let beaconBinding=false;
 const template=require('./mechanics-reviewed-v4').immutableBeacon(code);
 if(outer?.digest===REVIEWED_BEACON_PROXY||template||family==='BEACON_PROXY'){
  if(template)details.runtimeTemplate=template;
  const immutable=template||outer?.digest===REVIEWED_BEACON_PROXY||outer?.runtimeFamily?.release.startsWith('v5.');
  const actual=template?.beacon||(immutable?runtimeReview.immutableAddress(code,outer?.immutableReferences):slots.beacon);
  const bcode=await deployed(actual);
  if(actual&&bcode){
   beaconSource=await sourceAt(actual,bcode);
   if(beaconSource&&(Object.hasOwn(require('./mechanics-reviewed-v4').BEACON_SOURCES,beaconSource.digest)||beaconSource.runtimeFamily?.kind==='BEACON')){
    recordSource(actual,beaconSource);
    if(immutable&&slots.beacon!==actual)diagnostics.push(stamp({slot:SLOTS.beacon,slotValue:slots.beacon,immutableValue:actual,reason:'BEACON_SLOT_IMMUTABLE_MISMATCH'},'CONFLICT','Immutable beacon vs EIP-1967 slot','CONFLICTED'));
    beacon=actual;
    const raw=await safe('eth_call',[{from:address,to:beacon,data:selector('implementation()')},block]);
    const impl=addressWord(raw),c=await deployed(impl);
    if(c){target=impl;targetCode=c;kind=immutable?'Reviewed immutable beacon proxy':'EIP-1967 beacon';beaconBinding=true;
     roots.push(authority.root(beacon,'PROXY_BEACON','Beacon supplies implementation','OBSERVED_CONTROLLER',beaconSource,{method:'implementation()',caller:address,implementation:impl}));}
   }else diagnostics.push({reason:'BEACON_EXECUTION_SOURCE_UNREVIEWED',contractAddress:actual});
  }
  if(!beaconBinding){
   diagnostics.push({reason:'BEACON_EXECUTION_UNRESOLVED',contractAddress:actual||address});
   // A reviewed beacon outer runtime does not route through the implementation slot.
   kind=null;target=address;targetCode=code;
  }
 }
 if(!beaconBinding&&beacon)roots.push(authority.root(beacon,'UNBOUND_BEACON_SLOT','Reported beacon; execution path unresolved','CANDIDATE_CONTROLLER',beaconSource,{method:'implementation()',caller:address}));
 const reviewedSlotProxy=outer&&Boolean(proxyFamily||family==='TRANSPARENT'||family==='ERC1967')&&kind==='EIP-1967 implementation';
 const boundTarget=target===address||Boolean(clone)||legacyBound||beaconBinding||reviewedSlotProxy;
 const immediateTarget=target;
 const delegationPath=boundTarget&&kind&&targetCode?await require('./mechanics-v8-path').resolveClonePath({address,target,targetCode,deployed}):null;
 if(delegationPath){
  details.delegationPath={...delegationPath,storageContext:address};
  if(delegationPath.status==='NO_FURTHER_STANDARD_CLONE'&&delegationPath.addresses.length>2){
   const terminal=delegationPath.addresses.at(-1);
   const terminalCode=await deployed(terminal);
   if(nonDelegating(terminalCode)){target=terminal;targetCode=terminalCode;}
  }
 }
 const pathComplete=!details.delegationPath||details.delegationPath.status==='NO_FURTHER_STANDARD_CLONE';
 const implementationSource=target!==address&&targetCode&&pathComplete?await sourceAt(target,targetCode):target===address?outer:null;
 if(target!==address)recordSource(target,implementationSource);
 let uups=false;
 const publishProxy=async()=>{
  // UUPS UUID is read on the implementation, never through the proxy.
  const uuid=pathComplete&&targetCode&&(!delegationPath||delegationPath.addresses.length===2||nonDelegating(targetCode))?await word(target,'proxiableUUID()'):null;
  uups=uuid?.toLowerCase()===SLOTS.implementation;
  const proxyType=legacyBound?'LEGACY_TRANSPARENT':family==='TRANSPARENT'||proxyFamily?'TRANSPARENT':beaconBinding?'BEACON':clone?'MINIMAL_CLONE':uups?'UUPS_COMPATIBLE':'EIP1967';
  details.proxyBinding=stamp({proxyType,pathComplete,implementation:pathComplete?target:null,immediateTarget,storageContext:address,
   sourceDigest:outer?.digest||null,sourceReference:outer?.runtimeFamily?.sourceReference||outer?.url||null,
   mechanism:clone?'IMMUTABLE_FORWARDER':beaconBinding?'BEACON_CALL':legacyBound?'LEGACY_SLOT':'IMPLEMENTATION_SLOT'},'EXECUTION_BINDING','Pinned outer execution and implementation target',pathComplete?'VERIFIED':'PARTIALLY_VERIFIED');
  fields.contractArchitecture=fact(kind+(uups?' · UUPS UUID observed':''),'Pinned proxy runtime/storage + deployed target bytecode',{...details.proxyBinding,implementation:target,immediateTarget,beacon,delegationPath,runtimeCodeHash,implementationCodeHash:keccak(Buffer.from(targetCode.slice(2),'hex')),scope:'Pinned execution path only. UUID compatibility is not upgrade authorization; an incomplete nested path is not a terminal implementation.'});
  if(admin&&(adminBinding||proxyFamily))fields.ownerAdmin=fact('Proxy admin: '+admin,kind==='Legacy implementation slot'?'Reviewed legacy proxy admin slot':'Reviewed transparent proxy admin',{admin,scope:adminBinding?'Proxy upgrade gate; token owner and delegated privileges are separate.':'Observed admin storage; upgrade authority is not established.'});
  if(beacon&&abiFn(beaconSource,'owner()','address')&&!fields.ownerAdmin){const owner=addressWord(await call(beacon,'owner()'));if(owner)fields.ownerAdmin=fact('Beacon owner() getter: '+owner,'Pinned beacon owner() getter',{beacon,implementation:target,scope:'Getter-reported, not a proof of complete authority.'},'GETTER_REPORTED');}
 }
 if(kind&&targetCode){
  if(boundTarget)await publishProxy();
  else{
   details.observations.push({method:'Unbound proxy storage candidate',implementation:target,admin,beacon,block,scope:'Storage/getter observations only. The outer execution path is not reviewed/bound; proxy architecture, upgradeability and admin authority remain unverified.'});
   // Architecture-only proof for an unreviewed outer runtime: differential state-override probe (see delegationProbe()).
   const slot=kind==='EIP-1967 implementation'?SLOTS.implementation:kind==='Legacy implementation slot'?SLOTS.legacy:null;
   const proven=slot?await require('./mechanics-proxy-probe').delegationProbe({read,address,slot,block}):null;
   if(proven)fields.contractArchitecture=fact((kind==='EIP-1967 implementation'?'EIP-1967 proxy':'Legacy OpenZeppelin proxy slot')+' · delegation proven','Pinned implementation slot + deployed target bytecode + eth_call state-override delegation probe',{implementation:target,implementationCodeHash:keccak(Buffer.from(targetCode.slice(2),'hex')),runtimeCodeHash,implementationSlot:slot,...(admin?{adminSlotValue:admin}:{}),probe:proven,scope:'At the pinned block, replacing ONLY this storage slot redirected a non-admin call with an unused selector to replacement code that executed in this contract\'s own address context (DELEGATECALL), while the same call without the override did not. This proves delegation to the address held in the slot. Upgrade authority, admin semantics, routing of other selectors, nested delegation and token mechanics are NOT verified.'});
   else if(slot)diagnostics.push({reason:'PROXY_DELEGATION_UNPROVEN',slot});
  }
 }
 const reviewedImplementation=implementationSource&&(Object.hasOwn(PROFILES,implementationSource.digest)||Boolean(implementationSource.template));
 const uupsFamily=implementationSource?.runtimeFamily?.kind;
 const uupsGate=kind==='EIP-1967 implementation'&&reviewedSlotProxy&&immediateTarget===target&&uups&&pathComplete&&
  ['UUPS_ONLY_OWNER','UUPS_ONLY_ROLE','UUPS_MORPHO_OWNER'].includes(uupsFamily);
 const resolved=Boolean(boundTarget&&pathComplete&&(target===address?nonDelegating(code):targetCode&&(nonDelegating(targetCode)||reviewedImplementation||uupsGate)));
 if(details.proxyBinding)details.proxyBinding.effectiveImplementation=resolved?target:null;
 if(uups&&kind==='EIP-1967 implementation'&&!uupsGate)roots.push(authority.root(null,'UUPS_UUID','Delegated upgrade authorization','UNKNOWN_AUTHORITY',implementationSource,{method:'proxiableUUID() on implementation',implementation:target}));
 const source=resolved?implementationSource:null;
 if(!resolved)diagnostics.push({reason:'IMPLEMENTATION_EXECUTION_UNRESOLVED'});
 details.sourceVerification={matched:Boolean(source),provider:source?.sourceProvider||null,
  assurance:source?.sourceAssurance||null,reviewedProfile:source?PROFILES[source.digest]||null:null,
  templateAccepted:Boolean(source?.template),templateRejection:source?.templateDiagnostic||null,
  implementationExecutionResolved:resolved};
 const sourceProof=source?{sourceUrl:source.url,sourceDigest:source.digest,
  sourceRetrievedAt:source.retrievedAt,sourceProvider:source.sourceProvider||'Pinned runtime',
  sourceAssurance:source.sourceAssurance||'VERIFIED_RUNTIME',implementation:target,
  runtimeMatch:source.runtimeMatch,...(source.runtimeReview?{runtimeReview:source.runtimeReview}:{})}:{};
 if(source){
  const getters=['owner','getOwner','admin','getAdmin','authority','masterMinter','pauser','blacklister','pendingOwner'];
  await Promise.all(getters.filter(n=>abiFn(source,n+'()','address')).map(async name=>{const value=addressWord(await call(address,name+'()'));if(value){details.observations.push({method:name+'()',value,...sourceProof,block,scope:name==='pendingOwner'?'Pending address; not active owner.':'ABI-matched getter; permission semantics not implied.'});if(!fields.ownerAdmin&&name!=='pendingOwner')fields.ownerAdmin=fact(name+'(): '+value,'Verified ABI + pinned getter',{...sourceProof,scope:'Observed authority getter; zero owner never establishes complete renouncement.'},'GETTER_REPORTED');}}));
  for(const name of ['paused','mintingFinished'])if(abiFn(source,name+'()','bool')){const v=await word(address,name+'()');if(v&&BigInt(v)<=1n)details.observations.push({method:name+'()',value:BigInt(v)===1n,block,...sourceProof});}
  // Raw fee values/exemptions are evidence only until their execution and units are reviewed.
  await Promise.all(['buyTax','sellTax','transferTax','buyFee','sellFee','transferFee','feeDenominator','taxDenominator','FEE_DENOMINATOR','cap'].filter(n=>abiFn(source,n+'()','uint256')).map(async n=>{const v=await word(address,n+'()');if(v)details.observations.push({method:n+'()',raw:BigInt(v).toString(),block,...sourceProof,scope:'Raw getter, not a verified tax rate/cap semantics.'});}));
  const candidates=source.abi.filter(f=>f.type==='function'&&/mint|bridge|blacklist|whitelist|pause|fee|tax|upgrade|role|timelock|delay|threshold/i.test(f.name||'')).slice(0,40).map(f=>({name:f.name,stateMutability:f.stateMutability,inputs:f.inputs?.map(x=>x.type),status:'INTERFACE_ONLY'}));
  details.interfaceCandidates=candidates;
  const rolePriority=['PAUSER_ROLE','BLACKLISTER_ROLE','UPGRADER_ROLE','BURNER_ROLE'];
  const customRoles=[...new Set(source.abi.filter(f=>f.type==='function'&&/^[A-Z][A-Z0-9_]*_ROLE$/.test(f.name||'')&&['view','pure'].includes(f.stateMutability)&&Array.isArray(f.inputs)&&f.inputs.length===0&&Array.isArray(f.outputs)&&f.outputs.length===1&&f.outputs[0]?.type==='bytes32').map(f=>f.name))]
   .filter(name=>rolePriority.includes(name))
   .sort((a,b)=>{const ai=rolePriority.indexOf(a),bi=rolePriority.indexOf(b);return (ai<0?rolePriority.length:ai)-(bi<0?rolePriority.length:bi)||a.localeCompare(b);}).slice(0,4);
  const enumerableRoles=abiFn(source,'getRoleMemberCount(bytes32)','uint256')&&abiFn(source,'getRoleMember(bytes32,uint256)','address')&&abiFn(source,'hasRole(bytes32,address)','bool');
  if(abiFn(source,'hasRole(bytes32,address)','bool')){
   const roleAdmin=abiFn(source,'getRoleAdmin(bytes32)','bytes32');
   for(const name of ['DEFAULT_ADMIN_ROLE','MINTER_ROLE']){
    const role=name==='DEFAULT_ADMIN_ROLE'?'0x'+'0'.repeat(64):abiFn(source,name+'()','bytes32')?await word(address,name+'()'):null;if(!role)continue;
    if(roleAdmin){const adminRole=await word(address,'getRoleAdmin(bytes32)',role.slice(2));if(adminRole)details.observations.push({method:'getRoleAdmin',role:name,roleId:role,adminRole,block,...sourceProof});}
    const accounts=[...new Set(details.observations.map(x=>x.value).filter(x=>ADDRESS.test(x||'')))].slice(0,3);
    for(const member of accounts){const has=await word(address,'hasRole(bytes32,address)',role.slice(2)+member.slice(2).padStart(64,'0'));if(has&&BigInt(has)<=1n)details.observations.push({method:'hasRole',role:name,roleId:role,member,value:BigInt(has)===1n,block,...sourceProof,scope:'One observed account, not a complete membership or permission proof.'});}
   }
   for(const name of customRoles){
    const role=abiFn(source,name+'()','bytes32')?await word(address,name+'()'):null;if(!role)continue;
    if(roleAdmin){const adminRole=await word(address,'getRoleAdmin(bytes32)',role.slice(2));if(adminRole)details.observations.push({method:'getRoleAdmin',role:name,roleId:role,adminRole,block,...sourceProof,scope:'Role-admin identifier only; its active members and execution semantics are separate.'});}
    if(enumerableRoles){
     const count=await word(address,'getRoleMemberCount(bytes32)',role.slice(2));if(!count)continue;const n=BigInt(count);
     details.observations.push({method:'getRoleMemberCount',role:name,roleId:role,count:n.toString(),block,...sourceProof,scope:'Count reported by the exact ABI; only the first indexed member is inspected.'});
     if(n===0n)continue;
     const member=addressWord(await call(address,'getRoleMember(bytes32,uint256)',role.slice(2)+'0'.repeat(64)));if(!member)continue;
     const has=await word(address,'hasRole(bytes32,address)',role.slice(2)+member.slice(2).padStart(64,'0'));
     if(has&&BigInt(has)===1n){const scope='Confirmed membership for the first indexed member only. Other members and role execution semantics are NOT verified.';details.observations.push({method:'hasRole',role:name,roleId:role,member,value:true,block,...sourceProof,scope});if(!fields.ownerAdmin)fields.ownerAdmin=fact(name+': '+member,'Verified ABI + pinned role enumeration',{...sourceProof,role:name,roleId:role,member,scope},'GETTER_REPORTED');}
    }else{
     const accounts=[...new Set(details.observations.map(x=>x.value).filter(x=>ADDRESS.test(x||'')))].slice(0,3);
     for(const member of accounts){const has=await word(address,'hasRole(bytes32,address)',role.slice(2)+member.slice(2).padStart(64,'0'));if(has&&BigInt(has)<=1n)details.observations.push({method:'hasRole',role:name,roleId:role,member,value:BigInt(has)===1n,block,...sourceProof,scope:'One observed account only; membership is not exhaustive and role execution semantics are separate.'});}
    }
   }
  }
  // Exact verified AccessControl interface; enumerate only a bounded sample.
  if(enumerableRoles){
   for(const name of ['DEFAULT_ADMIN_ROLE','MINTER_ROLE']){
    const role=name==='DEFAULT_ADMIN_ROLE'?'0x'+'0'.repeat(64):abiFn(source,name+'()','bytes32')?await word(address,name+'()'):null;if(!role)continue;
    const count=await word(address,'getRoleMemberCount(bytes32)',role.slice(2));if(!count)continue;const n=BigInt(count);details.observations.push({method:'getRoleMemberCount',role:name,roleId:role,count:n.toString(),block,...sourceProof,scope:'Zero members does not prove no alternative mint/admin authority.'});
    if(abiFn(source,'getRoleAdmin(bytes32)','bytes32')){const roleAdmin=await word(address,'getRoleAdmin(bytes32)',role.slice(2));if(roleAdmin)details.observations.push({method:'getRoleAdmin',role:name,roleAdmin,block});}
    for(let i=0;i<Math.min(Number(n>4n?4n:n),4);i++){const member=addressWord(await call(address,'getRoleMember(bytes32,uint256)',role.slice(2)+BigInt(i).toString(16).padStart(64,'0')));if(!member)continue;const has=await word(address,'hasRole(bytes32,address)',role.slice(2)+member.slice(2).padStart(64,'0'));if(has&&BigInt(has)===1n){details.observations.push({method:'hasRole',role:name,member,value:true,block,...sourceProof,scope:'Confirmed membership only. Role execution semantics and other roles not inferred.'});if(!fields.ownerAdmin)fields.ownerAdmin=fact(name+': '+member,'Verified ABI + enumerated role membership',{...sourceProof,role:name,roleId:role,member,scope:'Confirmed membership only. Role execution semantics and other roles not inferred.'},'GETTER_REPORTED');}}
   }
  }
  const profile=PROFILES[source.digest]||(source.template?'OZ_ERC20_TEMPLATE':undefined);details.reviewedProfile=profile||null;
  if(profile){
   const proof={...sourceProof,profile,scope:'Reviewed complete source matched to pinned deployed bytecode; token-level transfer mechanics only. DEX pool/hook fees are NOT VERIFIED; no trade simulation was performed.'};
   if(profile==='RECOMPILED_ROLE_BURN_MINT'&&source.runtimeReview){
    fields.tradingTaxes=fact('Transfer 0% · DEX/hook fees NOT VERIFIED','Locally recompiled complete ERC677 transfer execution',{
     ...proof,coverage:'TOKEN_TRANSFER_ONLY',scope:'Exact runtime proof: full token transfer amount reaches recipient; transferAndCall callback/restrictions can revert. Pool/router/hook fees are not established.'},'VERIFIED_SOURCE');
    const cap=await word(address,'maxSupply()'),members=decodeArray(await call(address,'getMinters()'));
    if(cap&&BigInt(cap).toString()===source.runtimeReview.maxSupplyRaw&&members){
     const inspected=members.slice(0,4);
     const membership=await Promise.all(inspected.map(member=>word(address,'isMinter(address)',member.slice(2).padStart(64,'0'))));
     if(membership.every(x=>x&&BigInt(x)===1n))fields.mintCapability=fact('Role-gated mint','Recompiled onlyMinter execution + pinned exact role membership',{
      ...proof,minters:inspected,reportedMemberCount:members.length,maxSupplyRaw:BigInt(cap).toString(),scope:'These up to four current members satisfy isMinter at the pinned block. Source mint increases supply subject to recipient and optional cap checks. No mint transaction was executed; owner may grant/revoke roles.'},'VERIFIED_SOURCE_AND_STATE');
    }
    const owner=details.observations.find(x=>x.method==='owner()'&&x.sourceDigest===source.digest)?.value;
    if(owner)fields.ownerAdmin=fact('Owner-governed mint/burn roles','Recompiled onlyOwner role management + pinned owner()',{
     ...proof,owner,scope:'This owner can grant/revoke mint and burn roles in the exact reviewed runtime. Full external bridge, timelock/multisig membership and DEX governance are not inferred.'},'VERIFIED_SOURCE_AND_STATE');
    details.observations.push({method:'Recompiled burn/mint role model',block,...sourceProof,
     scope:'onlyOwner grants/revokes mint and burn roles; onlyBurner gates supply-reducing burn/burnFrom. Cap0 means no source cap. This proves capability, not an actual burn, buyback or bridge-reserve amount.'});
   }
   if(profile==='FIXED_SUPPLY_BURNABLE_LAUNCH'){
    // Source-verified LaunchToken inherits OZ ERC20 and ERC20Burnable without
    // transfer overrides. Constructor is the ONLY _mint call and creator /
    // launchpad immutable getters confer no token-level authority.
    fields.tradingTaxes=fact('Transfer 0% · DEX/hook fees NOT VERIFIED',
     'Reviewed full-value OpenZeppelin ERC20 transfer; no tax overrides',
     {...proof,coverage:'TOKEN_TRANSFER_ONLY',mutable:false,
      scope:'The verified token source has no transfer-tax deduction or mutable token fee setter. This does NOT establish buy/sell swap fees, pool fees or third-party hook charges.'},'VERIFIED_SOURCE');
    fields.mintCapability=fact('NONE DETECTED ✓',
     'Verified constructor-only _mint; no runtime mint entry point',
     {...proof,scope:'Initial supply is minted once at deployment to launchpad. The runtime exposes burn and burnFrom only for reducing supply; no future token issuance interface exists in this exact source.'},'VERIFIED_SOURCE');
    fields.ownerAdmin=fact('No token owner/admin · creator and launchpad are informational',
     'Reviewed complete token runtime and immutable constructor assignments',
     {...proof,scope:'The only creator and launchpad getters are immutable informational addresses; neither has an authorization modifier or a token-level owner/admin setter. Independent launchpad/pool contracts can have separate privileges and are NOT audited here.'},'VERIFIED_SOURCE');
    details.observations.push({method:'Reviewed fixed-supply burnable launch token',
     block,...sourceProof,scope:'Source digest and pinned bytecode matched. Constructor-only mint; token transfers full value; voluntary burn available; no owner/admin. External DEX/hook fees, liquidity controls and launchpad governance require separate verification.'});
   }
   if(profile==='FIXED_SUPPLY_POOL_SETUP'){
    const scope='The exact reviewed launch token moves the full amount for every permitted transfer and transferFrom. The anti-snipe max-wallet rule can revert; it does not deduct tokens. Pool, router and hook fees are separate.';
    fields.tradingTaxes=target===address&&nonDelegating(code)?
     require('./mechanics-v8-fees').directZero(fact,proof,scope):
     fact('Transfer 0% · DEX/hook fees NOT VERIFIED','Reviewed constructor-only mint and full-value ERC20 _update',{...proof,coverage:'TOKEN_TRANSFER_ONLY',mutable:false,scope},'VERIFIED_SOURCE');
    fields.mintCapability=fact('NONE DETECTED ✓','Reviewed complete constructor-only mint execution',{...proof,scope:'The only _mint call is in the constructor; no runtime issuance entry point exists. This does not claim external pool or launchpad control is absent.'},'VERIFIED_SOURCE');
    const pad=addressWord(await call(address,'pad()')),poolRaw=await call(address,'pool()');
    if(pad&&WORD.test(poolRaw||'')&&/^0x0{24}[0-9a-f]{40}$/i.test(poolRaw)){
     const pool=addressWord(poolRaw);
     fields.ownerAdmin=fact(pool?'Pool setup completed':'Pad pool-setup authority','Reviewed only-pad one-time setPool + pinned pad/pool getters',{...proof,pad,pool:pool||'0x'+'0'.repeat(40),scope:pool?'The reviewed setPool entry point now reverts because pool is nonzero. No token owner, admin roles or further configuration setters exist in this runtime. External pad/pool permissions are not audited.':'Pad may call setPool once while pool is zero, adding that pool to the immutable-window max-wallet exemptions. No token owner or general admin role exists; do not label all control absent.'},'VERIFIED_SOURCE_AND_STATE');
    }
    details.observations.push({method:'Reviewed fixed-supply launch control paths',block,...sourceProof,pad,scope:'setPool is the only privileged runtime configuration path. Anti-snipe deadline/maxWallet are immutable; exemptions cannot be generally edited. Internal ERC20 burn is not externally exposed. Buyback and pool fees are not established.'});
   }
   if(profile==='INITIALIZED_REWARD_LAUNCH_TOKEN'){
    fields.tradingTaxes=fact('Transfer 0% · DEX/hook fees NOT VERIFIED','Reviewed full-value ERC20 _update + bounded, caught reward-share callbacks',{...proof,coverage:'TOKEN_TRANSFER_ONLY',mutable:false,scope:'The complete reviewed token source deducts no transfer tax. isExempt affects reward shares, not transfer fees. External pool/hook fees and buyback operations are not established.'},'VERIFIED_SOURCE');
    const portal=addressWord(await call(address,'portal()'));
    if(portal&&portal!=='0x'+'0'.repeat(40))fields.mintCapability=fact('NONE DETECTED ✓','Reviewed one-shot initialization mint + pinned nonzero portal',{...proof,portal,scope:'Nonzero portal is assigned only after the one-shot initialization guard. No subsequent public mint entry point exists in this exact runtime. This is not a statement about external hook/portal powers.'},'VERIFIED_SOURCE_AND_STATE');
    details.observations.push({method:'Reviewed token burn/buyback/control paths',block,...sourceProof,status:'VERIFIED_SOURCE',burn:'No exposed supply-reducing burn path; dead address is an ordinary holder.',buyback:'NOT VERIFIED: external portal/hook activity is outside this token runtime.',taxMutable:false,ownerScope:'Recorded owner is observational in the token; external reward-tracker authority is separate.',pause:'No token-level pause path in reviewed runtime.',blacklist:'No token-level blacklist path in reviewed runtime.'});
   }
   if(profile==='WARD_AUTH_TOKEN'){
    fields.tradingTaxes=fact('Transfer 0% · DEX/hook fees NOT VERIFIED','Reviewed transfer/transferFrom execution',{...proof,coverage:'TOKEN_TRANSFER_ONLY'},'VERIFIED_SOURCE');
    fields.mintCapability=fact('Ward-authorized mint','Reviewed mint(address,uint256) auth modifier',{...proof,scope:'Mint adds balance and totalSupply; wards[msg.sender] must equal 1. Active ward enumeration not claimed.'},'VERIFIED_SOURCE');
    fields.ownerAdmin=fields.ownerAdmin||fact('wards authorization','Reviewed rely/deny/auth permission model',{...proof,scope:'Source-defined ward authority, not a complete current ward member list or ownership absence.'},'VERIFIED_SOURCE');
   }
   if(profile==='ALLOWANCE_MINTER_TOKEN'){
    fields.tradingTaxes=fact('Transfer 0% · DEX/hook fees NOT VERIFIED','Reviewed transfer/transferFrom execution',{...proof,coverage:'TOKEN_TRANSFER_ONLY',scope:'Token transfer moves full value; blacklist/pause restrictions can revert. Pool/hook fees are separate.'},'VERIFIED_SOURCE');
    const master=addressWord(await call(address,'masterMinter()'));
    if(master)fields.mintCapability=fact('Allowance-limited mint','Reviewed mint/configureMinter + pinned masterMinter',{...proof,masterMinter:master,scope:'Configured minters mint within allowance; masterMinter configures them. Paused/blacklist checks apply. No complete minter list or executable mint simulation claimed.'},'VERIFIED_SOURCE_AND_STATE');
    details.observations.push({method:'Reviewed minter burn and operational permissions',block,...sourceProof,status:'VERIFIED_SOURCE',burn:'burn(uint256) reduces caller balance and totalSupply; onlyMinters, whenNotPaused and notBlacklisted guards apply. Capability is not proof a burn occurred.',pause:'pauser controls pause/unpause; owner updates pauser.',blacklist:'blacklister controls account restrictions; owner updates blacklister.',buyback:'NOT VERIFIED: no token-level buyback execution established.',taxMutable:false,scope:'Exact reviewed implementation only; proxy admin can replace it.'});
   }
   if(profile==='REGISTRY_AUTH_TOKEN'){
    const registry=addressWord(await call(address,'ACCESS_CONTROLLED_REGISTRY()'));const registryCode=await deployed(registry);
    if(registry&&registryCode){
     fields.mintCapability=fact('Registry MINTER_ROLE mint','Reviewed mint and external role enforcement',{...proof,registry,minterRole:keccak(Buffer.from('MINTER_ROLE')),scope:'Reviewed mint requires external registry MINTER_ROLE, unpaused state and unblocked accounts. Current role members and executable mint are not claimed.'},'VERIFIED_SOURCE_AND_STATE');
     fields.ownerAdmin=fact('Access registry: '+registry,'Reviewed immutable registry + pinned deployed registry',{...proof,registry,scope:'External registry controls mint/burn, pause, blocked accounts, metadata and UI multiplier roles; not an ownership-renouncement claim.'},'VERIFIED_SOURCE_AND_STATE');
     fields.tradingTaxes=fact('Transfer 0% · DEX/hook fees NOT VERIFIED','Reviewed inherited ERC20 full-value transfer',{...proof,coverage:'TOKEN_TRANSFER_ONLY',scope:'Base-unit transfers have no deduction; pause/block restrictions may revert. UI multiplier/rebase display is not a tax; DEX/hook fees unknown.'},'VERIFIED_SOURCE');
    }
   }
   if(profile==='TIMED_CAPPED_MINTER'){
    fields.tradingTaxes=fact('Transfer 0% · DEX/hook fees NOT VERIFIED','Reviewed full transfer execution',{...proof,coverage:'TOKEN_TRANSFER_ONLY'},'VERIFIED_SOURCE');
    const minter=addressWord(await call(address,'minter()'));const after=await word(address,'mintingAllowedAfter()');const cap=await word(address,'mintCap()');
    if(minter&&after&&cap){fields.mintCapability=fact('Capped / time-gated minter','Reviewed mint path + pinned minter/cap/timestamp',{...proof,minter,mintingAllowedAfter:BigInt(after).toString(),mintCapPct:BigInt(cap).toString(),scope:'Capability is time/cap constrained; this does not claim a mint can execute now.'},'VERIFIED_SOURCE_AND_STATE');fields.ownerAdmin=fields.ownerAdmin||fact('Minter authority: '+minter,'Reviewed setMinter and mint authority',{...proof,minter},'VERIFIED_SOURCE_AND_STATE');}
   }
   if(profile==='CAPPED_FEE_LEGACY_TOKEN'){
    const [deprecated,bps,maximumFee,owner]=await Promise.all([word(address,'deprecated()'),word(address,'basisPointsRate()'),word(address,'maximumFee()'),call(address,'owner()')]);const authority=addressWord(owner);
    if(deprecated&&BigInt(deprecated)===0n&&bps&&maximumFee&&BigInt(bps)<20n){const rate=BigInt(bps),max=BigInt(maximumFee);fields.tradingTaxes=fact('Transfer '+(max===0n?0:Number(rate)/100)+'% · DEX/hook fees NOT VERIFIED','Reviewed capped fee formula + pinned active parameters',{...proof,basisPointsRate:rate.toString(),denominator:'10000',maximumFeeRaw:max.toString(),deprecated:false,feeController:authority,mutable:true,coverage:'TOKEN_TRANSFER_ONLY',
     tokenTax:{classification:'VERIFIED_CONFIGURABLE_TAX',calculation:'min(floor(amount*basisPointsRate/10000),maximumFeeRaw)',basisPointsRate:rate.toString(),
      denominator:'10000',maximumFeeRaw:max.toString(),ownerMaximumRateBps:'19',ownerMaximumFee:'49 whole tokens',feeController:authority,
      activation:'CURRENT_NON_DEPRECATED_TRANSFER_PATH',scope:'TOKEN_CONTRACT_ONLY'},scope:'fee=min(amount*bps/10000, maximumFee). Owner can set bps<20 and maxFee<50 tokens. Rounding/cap changes effective rate. No sender exemption in reviewed transfer path; blacklist/pause can revert. DEX/hook fees separate.'},'VERIFIED_SOURCE_AND_STATE');}
    else diagnostics.push({reason:deprecated&&BigInt(deprecated)===1n?'LEGACY_FORWARDING_ACTIVE':'FEE_STATE_UNAVAILABLE'});
    if(authority)fields.mintCapability=fact('Owner-authorized issuance','Reviewed issue(uint256) + pinned owner',{...proof,owner:authority,scope:'Source issue() increases balances/supply under onlyOwner; no claim of successful execution now.'},'VERIFIED_SOURCE_AND_STATE');
   }
   if(profile==='OZ_ERC20_TEMPLATE'){
    // Source-structure proof over PINNED unmodified OpenZeppelin ERC20 libraries (see oz-template.js). Token-level only.
    const t=source.template,tmpl={libraries:t.libraries,contract:t.contract,ownerOnlyFunctions:t.ownerOnlyFunctions.slice(0,12),roleOnlyFunctions:(t.roleOnlyFunctions||[]).slice(0,12),otherExternalFunctions:t.ungatedFunctions.slice(0,12),unprovenGates:t.unprovenGates.slice(0,12)};
    const tproof={...proof,template:tmpl};
    fields.tradingTaxes=fact('Transfer 0% · DEX/hook fees NOT VERIFIED','Pinned OpenZeppelin ERC20 transfer path (no override) + exact source/bytecode match',{...tproof,coverage:'TOKEN_TRANSFER_ONLY',mutable:false,scope:'The verified source inherits unmodified OpenZeppelin ERC20 (library files matched by SHA-256; listed OpenZeppelin extensions keep full-value transfers) and its own code overrides no transfer, balance or supply path; no token fee setter exists. Pool, router and hook fees are separate and NOT VERIFIED.'},'VERIFIED_SOURCE');
    const ownerRaw=t.ownable?await word(address,'owner()'):null,ownerZero=ownerRaw!==null&&BigInt(ownerRaw)===0n,ownerAddr=ownerRaw&&!ownerZero?addressWord(ownerRaw):null;
    if(t.mint==='CONSTRUCTOR_ONLY'||t.mint==='NO_MINT_CALL')fields.mintCapability=fact('NONE DETECTED ✓','Pinned OpenZeppelin ERC20 + constructor-only _mint in verified source',{...tproof,scope:'Every _mint call is inside the constructor and no override or assembly can change supply; no runtime issuance entry point exists in this exact source. Burn capability, if any, is not a burn or buyback.'},'VERIFIED_SOURCE');
    else if(t.escalation){/* an ungated function can change ownership/roles: no gate-based conclusion */}
    else if(t.mint==='OWNER_GATED'&&ownerAddr)fields.mintCapability=fact('Owner-authorized mint','Verified onlyOwner mint path + pinned owner()',{...tproof,owner:ownerAddr,scope:'Every runtime _mint call is in a public onlyOwner function of unmodified OpenZeppelin Ownable; this owner may call it. No mint transaction was executed.'},'VERIFIED_SOURCE_AND_STATE');
    else if(t.mint==='OWNER_GATED'&&ownerZero)fields.mintCapability=fact('NONE ACTIVE ✓ · owner renounced','Verified onlyOwner mint path + pinned owner() = 0x0',{...tproof,scope:'The only runtime mint path requires the OpenZeppelin owner, which is the zero address at the pinned block. Applies to this implementation source only.'},'VERIFIED_SOURCE_AND_STATE');
    else if(t.mint==='ROLE_GATED')fields.mintCapability=fact('Role-gated mint','Verified onlyRole mint path in unmodified OpenZeppelin AccessControl',{...tproof,scope:'Every runtime _mint call is in a public onlyRole(...) function of unmodified OpenZeppelin AccessControl; accounts holding that role may mint, and role admins may grant it. Role holders were not enumerated and no mint transaction was executed.'},'VERIFIED_SOURCE');
    if(t.escalation){/* ownership/role escalation possible: owner/admin facts withheld */}
    else if(t.ownable&&ownerAddr)fields.ownerAdmin=fact('Owner-governed'+(t.ownerOnlyFunctions.length?' ('+t.ownerOnlyFunctions.slice(0,6).join(', ')+')':'')+' · '+ownerAddr,'Unmodified OpenZeppelin Ownable + pinned owner()',{...tproof,owner:ownerAddr,scope:'Owner-gated functions listed from verified source. Source-level role only: whether the owner is an EOA, multisig or contract is not inferred.'},'VERIFIED_SOURCE_AND_STATE');
    else if(t.ownable&&ownerZero)fields.ownerAdmin=fact('Ownership renounced · owner 0x0','Unmodified OpenZeppelin Ownable + pinned owner() = 0x0',{...tproof,scope:t.ungatedFunctions.length?'Owner-gated functions cannot be called. The source also has non-owner external functions ('+t.ungatedFunctions.slice(0,8).join(', ')+') whose access control was not analysed.':'Every state-changing entry point added by this source is onlyOwner, so none is callable. Standard ERC-20 user functions remain.'},'VERIFIED_SOURCE_AND_STATE');
    else if(!t.ownable&&!t.accessControl&&!t.ungatedFunctions.length&&!t.unprovenGates.length)fields.ownerAdmin=fact('No token owner/admin','Verified source: no owner, role or privileged entry point beyond OpenZeppelin ERC20',{...tproof,scope:'The source adds no state-changing function besides the standard ERC-20 library surface. External pool/launchpad contracts can hold separate privileges and are NOT audited.'},'VERIFIED_SOURCE');
    if(t.burnable)details.observations.push({method:'OpenZeppelin ERC20Burnable library',block,...sourceProof,scope:'Public burn/burnFrom capability exists (holders may burn their own or approved tokens). This is not evidence that any burn or buyback occurred.'});
   }
   await require('./mechanics-reviewed-v4').apply({profile,fields,details,proof,fact,word,call,address,block,keccak,admin,direct:target===address&&nonDelegating(code)});
   await require('./mechanics-reviewed-tokens').apply({profile,fields,details,proof,fact,word,address,block,admin,kind,prior:card?.fields||null,direct:target===address&&nonDelegating(code),
    storage:slot=>safe('eth_getStorageAt',[address,slot,block])});
   // Mechanics V5: Transfer Restrictions from the same reviewed source and pinned reads (supplementary field).
   const restriction=await require('./mechanics-restrictions').derive({profile,fields,details,proof,word,address,block,kind,direct:target===address&&nonDelegating(code)});
   // Delivered through the optional onSupplementary callback (mechanics-coverage), never as a fifth card field.
   if(restriction&&typeof onSupplementary==='function')onSupplementary({transferRestrictions:fact(restriction.value,restriction.method,{...proof,...restriction.extra,coverage:'TOKEN_TRANSFER_PATH',scope:restriction.scope},restriction.status)});
  }
  // Exact source + deployed runtime matched; this detector is scoped to one reviewed implementation.
  require('./mechanics-exact-gta6').apply({network,address,source,fields,details,fact});
 }
 // Source/ABI-matched owner getter returning the zero address: recorded as a diagnostic observation ONLY. Project policy (see
 // 'ABI zero owner cannot establish absence of all privileges') is that it never becomes the displayed owner/admin fact.
 if(source)for(const name of ['owner','getOwner'])if(abiFn(source,name+'()','address')){
  const raw=await word(address,name+'()');
  if(raw&&BigInt(raw)===0n){details.observations.push({method:name+'()',value:'zero address',zero:true,block,...sourceProof,scope:'ABI/source-matched getter returns the zero address at the pinned block. Not an absence-of-control proof: roles, other admin getters, proxy/upgrade authority and external controllers are not excluded.'});break;}
 }
 if(uupsGate&&['UUPS_ONLY_OWNER','UUPS_MORPHO_OWNER'].includes(uupsFamily)){
  const owner=abiFn(source,'owner()','address')?addressWord(await call(address,'owner()')):null;
  let authorizationBound=true;
  if(uupsFamily==='UUPS_MORPHO_OWNER'&&family==='ERC1967'&&abiFn(source,'getImplementation()','address')){
   // Independent current-implementation review of the ERC20 vote-bookkeeping
   // override, not the V7 direct-runtime zero rule.
   const reported=addressWord(await call(address,'getImplementation()'));
   if(reported===target){
    details.reviewedProfile='MORPHO_UUPS';
    fields.tradingTaxes=require('./mechanics-v8-fees').pinnedUupsZero(fact,{...sourceProof,profile:'MORPHO_UUPS'},details.proxyBinding);
    if(owner)fields.mintCapability=fact('Owner-authorized mint','Exact UUPS implementation mint + pinned proxy owner()',
     {...sourceProof,owner,scope:'The current implementation allows only the owner to mint. An upgrade can change this; no ownership or governance permanence is inferred.'},'VERIFIED_SOURCE_AND_STATE');
   }else{
    authorizationBound=false;
    diagnostics.push({reason:reported?'IMPLEMENTATION_GETTER_SLOT_MISMATCH':'IMPLEMENTATION_GETTER_UNAVAILABLE',implementation:target,reported});
   }
  }
  roots.push(authority.root(authorizationBound?owner:null,'UUPS_ONLY_OWNER','upgradeToAndCall(address,bytes)',owner&&authorizationBound?'CONFIRMED_AUTHORITY':'UNKNOWN_AUTHORITY',source,{implementation:target,method:'Reviewed UUPS onlyOwner gate + proxy-context owner()'}));
 }
 if(uupsGate&&uupsFamily==='UUPS_ONLY_ROLE'){
  const role=keccak(Buffer.from('UPGRADER_ROLE'));
  const members=details.observations.filter(x=>x.method==='hasRole'&&x.roleId===role&&x.value===true&&x.sourceDigest===source.digest);
  for(const {member} of members)roots.push(authority.root(member,'UUPS_ONLY_ROLE','upgradeToAndCall(address,bytes)','CONFIRMED_AUTHORITY',source,{implementation:target,role,method:'Reviewed UUPS onlyRole gate + proxy-context hasRole()'}));
  if(!members.length)roots.push(authority.root(null,'UUPS_ONLY_ROLE','Current UPGRADER_ROLE holders','UNKNOWN_AUTHORITY',source,{implementation:target,role,method:'Reviewed UUPS onlyRole gate; current holders not established'}));
 }
 for(const x of details.observations){
  if(ADDRESS.test(x.value||'')&&['owner()','getOwner()','authority()','pendingOwner()'].includes(x.method))
   roots.push(authority.root(x.value,x.method==='pendingOwner()'?'PROPOSED_OWNER':'ABI_CONTROLLER_GETTER','No upgrade permission inferred','OBSERVED_CONTROLLER',source,{method:x.method,implementation:target===address?null:target}));
  if(x.method==='hasRole'&&x.value===true&&x.member)roots.push(authority.root(x.member,'ACCESS_CONTROL_MEMBERSHIP','Membership in '+x.role+'; execution gate separate','OBSERVED_CONTROLLER',source,{role:x.roleId||null,method:x.method}));
 }
 const registry=fields.ownerAdmin?.evidence?.[0]?.registry;
 if(registry&&PROFILES[source?.digest]==='REGISTRY_AUTH_TOKEN')roots.push(authority.root(registry,'EXTERNAL_ROLE_REGISTRY','Token permission registry','OBSERVED_CONTROLLER',source,{method:'Reviewed external registry calls + ACCESS_CONTROLLED_REGISTRY()'}));
 if(kind&&!(roots.some(x=>x.verificationStatus==='CONFIRMED_AUTHORITY'))&&!clone&&!roots.some(x=>x.verificationStatus==='UNKNOWN_AUTHORITY'))
  roots.push(authority.root(null,'UPGRADE_PATH','Complete upgrade authority not established','UNKNOWN_AUTHORITY',outer));
 details.authorityGraph=await authority.trace({subject:address,roots,codeAt:a=>a===address?code:safe('eth_getCode',[a,block]),sourceAt,call,abiFn,decodeArray,stamp,deadline});
 const confirmed=details.authorityGraph.edges.find(e=>e.contractAddress===address&&e.verificationStatus==='CONFIRMED_AUTHORITY')?.controller||null;
 require('./mechanics-upgrade-caveat').qualifyUpgradeable(fields,kind,{admin:confirmed,beacon,stamp});
 details.rpcProvenance=provenance.slice();
 details.forensics=require('./mechanics-v8-forensics').describe({profile:details.reviewedProfile||null,proof:sourceProof,stamp,details:{...details,subjectAddress:address,block}});
 details.readBudget={uniqueRpcRequests:reads.size,cacheHits,sourceLookups:sources.size,inspectionMs:Date.now()-now};
 details.failures=details.failures.map(x=>x.evidenceType?x:stamp({...x,contractAddress:x.contractAddress||x.address||address},'ANALYSIS_DIAGNOSTIC',x.method||'Mechanics analysis',x.reason?.includes('MISMATCH')?'CONFLICTED':'UNKNOWN'));
 details.observations=details.observations.map(x=>stamp({contractAddress:address,...x},'ANALYSIS_OBSERVATION',x.method,x.status||'OBSERVED'));
 const detail=stamp(details,'ANALYSIS_DETAIL','Mechanics analysis detail','OBSERVED');
 for(const f of Object.values(fields))f.evidence.push(detail);
 return {fields,details};
}
function originalTradeScopeIsBroader(field,{network,address,block}){
 if(network!=='arc'||field?.dataState!=='DATA_FOUND'||typeof field.value!=='string'||field.source==='GoPlus')return false;
 // Buy/sell values from the existing reviewed Arc route are not superseded by
 // a token-transfer-only finding from the newly reviewed implementation.
 if(!/\bBuy\s+\d+(?:\.\d+)?%\s*·\s*Sell\s+\d+(?:\.\d+)?%/.test(field.value))return false;
 const reviewedHook=require('../../../lib/mechanics-hook').reviewed;
 return Array.isArray(field.evidence)&&field.evidence.some(e=>
  e?.chainId===5042&&e.address?.toLowerCase()===address&&e.block===block&&
  e.hookSourceDigest===reviewedHook.hook&&e.portalSourceDigest===reviewedHook.portal&&
  ADDRESS.test(e.hook||'')&&['REVIEWED_COMPILER_TEMPLATE_IMMUTABLES_ONLY','match','exact_match'].includes(e.runtimeMatch));
}
function onlyTokenTransfer(field){
 return field?.evidence?.some(e=>e?.coverage==='TOKEN_TRANSFER_ONLY'||e?.tokenTaxScope==='TOKEN_CONTRACT_ONLY')||
   /^Transfer\s+\d+(?:\.\d+)?%\s*·\s*DEX\/hook fees NOT VERIFIED/.test(String(field?.value||''));
}
async function enrich(options){
 const card=options.card,old=card?.fields||{};let result;
 try{result=await inspect(options);}catch{return card;}
 const fields={...old};
 for(const[key,value]of Object.entries(result.fields)){
  // Strong source/state proof wins over a secondary provider; generic getters
  // only fill gaps. Never discard established reviewed Arc mechanics evidence.
  const preserveTrade=key==='tradingTaxes'&&onlyTokenTransfer(value)&&
    originalTradeScopeIsBroader(old[key],options);
  if(!preserveTrade&&(key==='contractArchitecture'||old[key]?.dataState!=='DATA_FOUND'||
   (value.status.startsWith('VERIFIED_SOURCE')&&!['VERIFIED_SOURCE','VERIFIED_SOURCE_AND_STATE','ONCHAIN_VERIFIED'].includes(old[key]?.status))))fields[key]={...value,evidence:[...value.evidence,...(old[key]?.dataState==='DATA_FOUND'&&Array.isArray(old[key].evidence)?old[key].evidence.map(e=>({...e,retainedFrom:'Existing Mechanics evidence; original block preserved'})):[])]};
  else fields[key]={...fields[key],evidence:[...(fields[key].evidence||[]),...value.evidence.map(e=>({...e,observationValue:value.value,observationStatus:value.status,retainedFrom:'Additional validated observation; existing displayed value preserved'}))]};
 }
 // Unknown architecture observations must not retain an unchecked storage word.
 if(!result.fields.contractArchitecture&&old.contractArchitecture?.dataState==='DATA_FOUND'&&
  /EIP-1967 implementation|DELEGATECALL opcode|No DELEGATECALL/.test(String(old.contractArchitecture.value)))fields.contractArchitecture={value:null,status:'NOT_VERIFIED',dataState:'NOT_VERIFIED',source:null,evidence:[],reasonCode:'ARCHITECTURE_TARGET_UNRESOLVED',reason:'Proxy target/runtime proof could not be established at the pinned block.'};
 for(const key of Object.keys(fields))if(fields[key]?.dataState==='DATA_FOUND'&&!Object.hasOwn(result.fields,key))fields[key]={...fields[key],evidence:[...(fields[key].evidence||[]),{method:'Additional Mechanics evidence',chainId:chain(options.network).chainId,network:options.network,address:options.address,block:options.block,...result.details}]};
  for(const [key,field]of Object.entries(fields))if(field?.dataState!=='DATA_FOUND')fields[key]={...field,analysisDiagnostics:result.details,evidence:[...(field?.evidence||[]),{method:'Unresolved Mechanics evidence',chainId:chain(options.network).chainId,network:options.network,address:options.address,block:options.block,...result.details}]};
 return {...card,fields};
}
module.exports={inspect,enrich,validateSource,digest,abiFn,decodeArray,PROFILES,SLOTS,selector};
