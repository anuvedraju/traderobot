const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const handlers={},middleware=[],calls=[];
const runtime={engine:{snapshot:()=>({execution_mode:'PAPER'}),execution:{modify:i=>calls.push(['modify',i]),cancel:i=>calls.push(['cancel',i])},close:id=>calls.push(['close',id]),risk:(id,patch)=>calls.push(['risk',id,patch]),configure:s=>calls.push(['settings',s]),reset:(capital,confirmation)=>calls.push(['reset',capital,confirmation])},place:i=>calls.push(['place',i]),executeSignal:id=>calls.push(['signal',id]),signalAction:(id,action)=>calls.push(['signal-action',id,action])};
const router={use:fn=>middleware.push(fn),get:(p,fn)=>handlers[`GET ${p}`]=fn,post:(p,fn)=>handlers[`POST ${p}`]=fn};
const moduleStub={exports:{}};
vm.runInNewContext(fs.readFileSync('src/paperTrading/routes.js','utf8'),{module:moduleStub,exports:moduleStub.exports,require:name=>{if(name==='express')return {Router:()=>router};if(name==='./contracts')return require('../src/paperTrading/contracts');if(name==='./runtime')return {getRuntime:()=>runtime};assert.fail(`Unexpected broker import ${name}`)}});
moduleStub.exports.routes();
const response=()=>({status(n){this.code=n;return this},json(body){this.body=body;return this}});
(async()=>{
 for(const mode of [undefined,'LIVE','paper']){const res=response();middleware[0]({method:'POST',body:{execution_mode:mode}},res,()=>assert.fail('mode bypass'));assert.equal(res.code,400)}
 // Reads and conflicting body/header tags must fail closed as well.
 for(const method of ['GET','POST']) for(const bodyMode of [undefined,'LIVE','PAPER']) for(const header of [undefined,'LIVE','PAPER']) {
  let allowed=false;const res=response();
  middleware[0]({method,body:{execution_mode:bodyMode},get:()=>header},res,()=>{allowed=true});
  assert.equal(allowed,(bodyMode??header)==='PAPER'&&(header==null||header==='PAPER'));
 }
 const {liveRequestGuard}=require('../src/liveTrading/middleware/liveRequestGuard');
 for(const bodyMode of [undefined,'LIVE','PAPER']) for(const header of [undefined,'LIVE','PAPER']) {
  let allowed=false;const res=response();
  liveRequestGuard({body:{execution_mode:bodyMode},get:()=>header},res,()=>{allowed=true});
  assert.equal(allowed,(bodyMode??header)==='LIVE'&&(header==null||header==='LIVE'));
 }
 for(const field of ['orderid','entry_orderid','token','symboltoken','positionId','id']) {
  let allowed=false;liveRequestGuard({body:{[field]:'PAPER-test'},get:()=> 'LIVE'},response(),()=>{allowed=true});assert.equal(allowed,false);
 }
 for(const file of ['orderRoutes','tradesRoutes','positionRoutes']) {
  const liveRouter=require(`../src/liveTrading/routes/${file}`);
  assert.ok(liveRouter.stack.some(layer=>layer.handle===liveRequestGuard),`${file} must guard reads and writes`);
 }
 const signalRouter=require('../src/liveTrading/telegram/signalRoutes').createRoutes({});
 assert.ok(signalRouter.stack.some(layer=>layer.handle===liveRequestGuard),'live settings/signals require mode guard');
 const paths=['orders','orders/:id/modify','orders/:id/cancel','positions/:id/close','positions/:id/risk','settings','reset','signals/:id/execute','signals/:id/delete'];
 for(const p of paths){const req={method:'POST',body:{execution_mode:'PAPER'},params:{id:'PAPER-test'}};middleware[0](req,response(),()=>{});await handlers[`POST /${p}`](req,response())}
 assert.equal(calls.length,9);assert.ok(calls.every(([name])=>['place','modify','cancel','close','risk','settings','reset','signal','signal-action'].includes(name)));
 console.log('PASS: live/paper APIs reject missing, foreign and conflicting modes; all live trading/settings routers are guarded; paper mutations dispatch exclusively to paper handlers');
})().catch(e=>{console.error(e);process.exitCode=1});
