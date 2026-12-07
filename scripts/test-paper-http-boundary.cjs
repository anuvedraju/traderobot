const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const handlers={},middleware=[],calls=[];
const runtime={engine:{snapshot:()=>({execution_mode:'PAPER'}),execution:{modify:i=>calls.push(['modify',i]),cancel:i=>calls.push(['cancel',i])},close:id=>calls.push(['close',id]),risk:(id,patch)=>calls.push(['risk',id,patch]),configure:s=>calls.push(['settings',s]),reset:(capital,confirmation)=>calls.push(['reset',capital,confirmation])},place:i=>calls.push(['place',i]),executeSignal:id=>calls.push(['signal',id])};
const router={use:fn=>middleware.push(fn),get:(p,fn)=>handlers[`GET ${p}`]=fn,post:(p,fn)=>handlers[`POST ${p}`]=fn};
const moduleStub={exports:{}};
vm.runInNewContext(fs.readFileSync('src/paperTrading/routes.js','utf8'),{module:moduleStub,exports:moduleStub.exports,require:name=>{if(name==='express')return {Router:()=>router};if(name==='./runtime')return {getRuntime:()=>runtime};assert.fail(`Unexpected broker import ${name}`)}});
moduleStub.exports.routes();
const response=()=>({status(n){this.code=n;return this},json(body){this.body=body;return this}});
(async()=>{
 for(const mode of [undefined,'LIVE','paper']){const res=response();middleware[0]({method:'POST',body:{execution_mode:mode}},res,()=>assert.fail('mode bypass'));assert.equal(res.code,400)}
 const paths=['orders','orders/:id/modify','orders/:id/cancel','positions/:id/close','positions/:id/risk','settings','reset','signals/:id/execute'];
 for(const p of paths){const req={method:'POST',body:{execution_mode:'PAPER'},params:{id:'PAPER-test'}};middleware[0](req,response(),()=>{});await handlers[`POST /${p}`](req,response())}
 assert.equal(calls.length,8);assert.ok(calls.every(([name])=>['place','modify','cancel','close','risk','settings','reset','signal'].includes(name)));
 console.log('PASS: paper HTTP mutations require PAPER mode and dispatch exclusively to paper handlers');
})().catch(e=>{console.error(e);process.exitCode=1});
