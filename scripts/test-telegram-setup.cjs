const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TelegramSetup } = require('../src/plugins/telegramSignals/telegramSetup');
const { setupAccess, createSetupRoutes } = require('../src/plugins/telegramSignals/telegramSetupRoutes');
function fixture(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-setup-'));
  const env = { TELEGRAM_API_ID:'123', TELEGRAM_API_HASH:'private-api-hash', TELEGRAM_SESSION_FILE:path.join(dir,'session') };
  let enabled = false, clock = 1000, destroyed = 0, requirePassword = false, authorized = true;
  const calls = [];
  const client = {
    connect:async()=>{}, sendCode:async phone => {calls.push(['phone',phone]);return {phoneCodeHash:'private-code-hash',isCodeViaApp:true};},
    signIn:async(phone,hash,code)=>{calls.push(['code',phone,hash,code]);if(code==='99999')throw {errorMessage:'PHONE_CODE_INVALID'};if(requirePassword)throw {errorMessage:'SESSION_PASSWORD_NEEDED'};},
    password:async password=>{if(password==='wrong')throw {errorMessage:'PASSWORD_HASH_INVALID'};},
    authorized:async()=>authorized,session:()=> 'private-session',destroy:async()=>{destroyed++;},
  };
  const manager={store:{settings:()=>({enabled})},assertOwnership:()=>{}};
  const setup = new TelegramSetup({manager,env,clientFactory:()=>client,now:()=>clock,...options});
  return {setup,env,client,calls,manager,setEnabled:v=>enabled=v,setClock:v=>clock=v,setPassword:v=>requirePassword=v,setAuthorized:v=>authorized=v,
    destroyed:()=>destroyed,async close(){await setup.shutdown();fs.rmSync(dir,{recursive:true,force:true});}};
}
test('phone/code login stores a private session and exposes no secrets',async()=>{
 const f=fixture();try{
  const start=await f.setup.start({phoneNumber:'+919876543210'});assert.equal(start.step,'CODE_REQUIRED');assert.equal(start.delivery,'TELEGRAM_APP');
  assert.ok(!JSON.stringify(start).includes('private-'));assert.equal(f.setup.status().sessionSaved,false);
  const result=await f.setup.verify({flowId:start.flowId,code:'12345'},'CODE_REQUIRED');assert.deepEqual(result,{step:'AUTHENTICATED',sessionSaved:true});
  assert.equal(fs.readFileSync(f.env.TELEGRAM_SESSION_FILE,'utf8'),'private-session');assert.equal(fs.statSync(f.env.TELEGRAM_SESSION_FILE).mode & 0o777,0o600);
  assert.equal(f.destroyed(),1);assert.equal(f.setup.flow,null);assert.equal(f.setup.status().sessionSaved,true);
 }finally{await f.close();}
});
test('2FA is a separate step, invalid passwords are sanitized and retryable',async()=>{
 const f=fixture();try{
  f.setPassword(true);const start=await f.setup.start({phoneNumber:'+919876543210'});
  const next=await f.setup.verify({flowId:start.flowId,code:'12345'},'CODE_REQUIRED');assert.equal(next.step,'PASSWORD_REQUIRED');
  await assert.rejects(f.setup.verify({flowId:start.flowId,password:'wrong'},'PASSWORD_REQUIRED'),/Incorrect Telegram 2FA password/);
  assert.equal(fs.existsSync(f.env.TELEGRAM_SESSION_FILE),false);
  assert.equal((await f.setup.verify({flowId:start.flowId,password:'correct'},'PASSWORD_REQUIRED')).step,'AUTHENTICATED');
 }finally{await f.close();}
});
test('wrong codes are bounded, attempts expire and wrong challenge IDs cannot finish login',async()=>{
 const f=fixture();try{
  const s=await f.setup.start({phoneNumber:'+919876543210'});
  await assert.rejects(f.setup.verify({flowId:'wrong',code:'12345'},'CODE_REQUIRED'),/expired/);
  for(let i=0;i<5;i++)await assert.rejects(f.setup.verify({flowId:s.flowId,code:'99999'},'CODE_REQUIRED'),/Incorrect Telegram login code/);
  assert.equal(f.setup.flow,null);
  const next=await f.setup.start({phoneNumber:'+919876543210'});f.setClock(next.expiresAt+1);
  await assert.rejects(f.setup.verify({flowId:next.flowId,code:'12345'},'CODE_REQUIRED'),/expired/);
  assert.equal(fs.existsSync(f.env.TELEGRAM_SESSION_FILE),false);
 }finally{await f.close();}
});
test('listener must be disabled at start and again before session persistence',async()=>{
 const f=fixture();try{
  f.setEnabled(true);await assert.rejects(f.setup.start({phoneNumber:'+919876543210'}),/Disable Receive/);
  f.setEnabled(false);const start=await f.setup.start({phoneNumber:'+919876543210'});
  f.client.authorized=async()=>{f.setEnabled(true);return true;};
  await assert.rejects(f.setup.verify({flowId:start.flowId,code:'12345'},'CODE_REQUIRED'),/Disable Receive/);
  assert.equal(fs.existsSync(f.env.TELEGRAM_SESSION_FILE),false);
 }finally{await f.close();}
});
test('existing session is preserved until explicit replacement succeeds; cancel preserves it',async()=>{
 const f=fixture();try{
  fs.writeFileSync(f.env.TELEGRAM_SESSION_FILE,'existing',{mode:0o600});
  await assert.rejects(f.setup.start({phoneNumber:'+919876543210'}),/already exists/);
  let start=await f.setup.start({phoneNumber:'+919876543210',replaceSession:true});await f.setup.cancel({flowId:start.flowId});
  assert.equal(fs.readFileSync(f.env.TELEGRAM_SESSION_FILE,'utf8'),'existing');
  start=await f.setup.start({phoneNumber:'+919876543210',replaceSession:true});
  await f.setup.verify({flowId:start.flowId,code:'12345'},'CODE_REQUIRED');assert.equal(fs.readFileSync(f.env.TELEGRAM_SESSION_FILE,'utf8'),'private-session');
 }finally{await f.close();}
});
test('incomplete signup, network errors and Telegram flood waits never save sessions or leak details',async()=>{
 const f=fixture();try{
  let start=await f.setup.start({phoneNumber:'+919876543210'});f.setAuthorized(false);
  await assert.rejects(f.setup.verify({flowId:start.flowId,code:'12345'},'CODE_REQUIRED'),/existing Telegram account/);
  f.client.sendCode=async()=>{throw Object.assign(new Error('secret phone/hash/session details'), {status:409});};
  await assert.rejects(f.setup.start({phoneNumber:'+919876543210'}),error=>!error.message.includes('secret')&&error.status===409);
  f.client.sendCode=async()=>{throw {errorMessage:'FLOOD_WAIT_90',seconds:90};};
  await assert.rejects(f.setup.start({phoneNumber:'+919876543210'}),e=>e.status===429);
  await assert.rejects(f.setup.start({phoneNumber:'+919876543210'}),e=>e.status===429);
  assert.equal(fs.existsSync(f.env.TELEGRAM_SESSION_FILE),false);
 }finally{await f.close();}
});
test('only one authentication request runs at once and shutdown cancels the challenge',async()=>{
 const f=fixture();try{
  let release;f.client.sendCode=()=>new Promise(resolve=>release=resolve);
  const task=f.setup.start({phoneNumber:'+919876543210'});while(!release)await Promise.resolve();
  await assert.rejects(f.setup.start({phoneNumber:'+919876543210'}),/in progress/);
  release({phoneCodeHash:'private-code-hash'});await task;await f.setup.shutdown();assert.equal(f.setup.flow,null);
  await assert.rejects(f.setup.start({phoneNumber:'+919876543210'}),/shutting down/);
 }finally{await f.close();}
});
test('timeout destroys the challenge; late responses cannot save or disturb the next flow',async()=>{
 const f=fixture({timeoutMs:20});try{
  let release;f.client.sendCode=()=>new Promise(resolve=>release=resolve);
  await assert.rejects(f.setup.start({phoneNumber:'+919876543210'}),e=>e.status===504);assert.equal(f.setup.flow,null);
  f.client.sendCode=async()=>({phoneCodeHash:'next-hash'});const next=await f.setup.start({phoneNumber:'+919876543210'});
  release({phoneCodeHash:'late-hash'});await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.setup.flow.id,next.flowId);assert.equal(fs.existsSync(f.env.TELEGRAM_SESSION_FILE),false);
 }finally{await f.close();}
});
test('setup access requires administrator secret, allowed origin and encrypted transport',()=>{
 const keys=['TELEGRAM_SETUP_ADMIN_KEY','TELEGRAM_SETUP_ALLOWED_ORIGIN','TELEGRAM_SETUP_TRUST_PROXY'];const old=keys.map(k=>process.env[k]);
 Object.assign(process.env,{TELEGRAM_SETUP_ADMIN_KEY:'long-test-admin-password-123456',TELEGRAM_SETUP_ALLOWED_ORIGIN:'https://dashboard.example'});delete process.env.TELEGRAM_SETUP_TRUST_PROXY;
 const check=(headers,remote='203.0.113.5',encrypted=true)=>{
  let code=200,passed=false;const res={set:()=>{},status:n=>(code=n,res),json:()=>{}};
  setupAccess({get:name=>headers[name],socket:{remoteAddress:remote,encrypted}},res,()=>passed=true);return {code,passed};
 };
 try{
  const headers={origin:'https://dashboard.example','x-telegram-setup-key':process.env.TELEGRAM_SETUP_ADMIN_KEY};
  assert.equal(check(headers).passed,true);assert.equal(check({...headers,'x-telegram-setup-key':'wrong'}).code,401);
  assert.equal(check({...headers,origin:'https://attacker.example'}).code,403);
  assert.equal(check({...headers,'x-forwarded-proto':'https'},'203.0.113.5',false).code,403);
  assert.equal(check({...headers,'x-forwarded-proto':'https'},'127.0.0.1',false).passed,true);
  delete process.env.TELEGRAM_SETUP_ALLOWED_ORIGIN;assert.equal(check({...headers,origin:'http://localhost:3000'},'127.0.0.1',false).passed,true);
  assert.equal(check({...headers,origin:'http://localhost:3000'},'203.0.113.5',false).code,403);
 }finally{keys.forEach((k,i)=>{if(old[i]===undefined)delete process.env[k];else process.env[k]=old[i];});}
});
test('every setup endpoint is behind application auth and setup access; request shape is strict',async()=>{
 const f=fixture();try{
  const router=createSetupRoutes(f.setup);assert.equal(router.stack[0].handle.name,'requireFrontendApiKey');assert.equal(router.stack[2].handle,setupAccess);
  const start=router.stack.find(l=>l.route?.path==='/start').route.stack[0].handle;
  let status,body;const res={status:n=>(status=n,res),json:v=>(body=v,res)};
  await start({body:{phoneNumber:'+919876543210',session:'browser-injected'}},res);assert.equal(status,400);assert.match(body.error,/Invalid Telegram setup fields/);
 }finally{await f.close();}
});
test('production client follows a Telegram phone data-center redirect before requesting a code',async()=>{
 const Module=require('module'),original=Module._load;
 const telegram=require('telegram'),{invoke}=require('telegram/client/users');
 let options;
 class MockClient {constructor(_session,_id,_hash,config){options=config;}setLogLevel(){}}
 Module._load=function(name,...args){if(name==='telegram')return {...telegram,TelegramClient:MockClient};return original.call(this,name,...args);};
 try {require('../src/plugins/telegramSignals/telegramAuthRuntime').defaultClient({apiId:123,apiHash:'mock-only'});}
 finally {Module._load=original;}
 let calls=0,redirects=0;
 const request={classType:'request',className:'auth.SendCode',resolve:async()=>{},getBytes:()=>Buffer.alloc(0)};
 const client={_requestRetries:options.requestRetries,_connectedDeferred:{promise:Promise.resolve()},
  _sender:{addStateToQueue:state=>{calls++;if(calls===1)state.reject(new telegram.errors.PhoneMigrateError({capture:4,request}));else state.resolve({phoneCodeHash:'mock-only'});}},
  session:{processEntities:()=>{}},_entityCache:{add:()=>{}},_log:{info:()=>{}},
  isUserAuthorized:async()=>false,_switchDC:async dc=>{assert.equal(dc,4);redirects++;}};
 assert.equal((await invoke(client,request)).phoneCodeHash,'mock-only');assert.equal(redirects,1);assert.equal(calls,2);
});
test('specific Telegram setup errors explain credentials, restrictions, network and retry failures without reflecting secrets',async()=>{
 const f=fixture();try{
  for(const code of ['API_ID_INVALID','API_ID_PUBLISHED_FLOOD','PHONE_NUMBER_BANNED','UPDATE_APP_TO_LOGIN','SMS_CODE_CREATE_FAILED']){
   const error=f.setup.safeError({errorMessage:code,message:'secret request payload'});assert.match(error.message,new RegExp(code));assert.ok(!error.message.includes('secret'));
  }
  assert.match(f.setup.safeError({code:'ECONNRESET',message:'secret'}).message,/backend network/);
  assert.match(f.setup.safeError(new Error('Request was unsuccessful 1 time(s)')).message,/data-center/);
  assert.equal(f.setup.safeError({errorMessage:'PHONE_NUMBER_FLOOD'}).status,429);
  assert.ok(f.setup.cooldownUntil>1000);
  const error=f.setup.safeError({errorMessage:'SECRET_SESSION_CONTENTS',message:'secret'},'SENDING_CODE');
  assert.match(error.message,/requesting the login code/);assert.ok(!error.message.includes('SECRET_SESSION_CONTENTS'));
 }finally{await f.close();}
});
test('confirmed 2FA saves immediately without a second network authorization check',async()=>{
 const f=fixture();try{
  f.setPassword(true);const start=await f.setup.start({phoneNumber:'+919876543210'});
  await f.setup.verify({flowId:start.flowId,code:'12345'},'CODE_REQUIRED');
  f.client.password=async()=>({authenticated:true});
  f.client.authorized=async()=>{throw new Error('GetState connection lost after successful 2FA');};
  assert.equal((await f.setup.verify({flowId:start.flowId,password:'correct'},'PASSWORD_REQUIRED')).step,'AUTHENTICATED');
  assert.equal(fs.readFileSync(f.env.TELEGRAM_SESSION_FILE,'utf8'),'private-session');
  // Retrying a lost response does not submit the password or create a second login.
  f.client.password=async()=>{throw new Error('2FA must not be repeated');};
  assert.equal((await f.setup.verify({flowId:start.flowId,password:'correct'},'PASSWORD_REQUIRED')).step,'AUTHENTICATED');
  assert.equal(f.setup.result({flowId:start.flowId}).step,'AUTHENTICATED');
  assert.equal(f.setup.result({flowId:'unrelated'}).step,'UNKNOWN');
 }finally{await f.close();}
});
test('slow cleanup cannot turn a persisted 2FA login into a timeout',async()=>{
 const f=fixture({timeoutMs:20});let release;
 try{
  const start=await f.setup.start({phoneNumber:'+919876543210'});
  f.client.signIn=async()=>({authenticated:true});f.client.destroy=()=>new Promise(resolve=>release=resolve);
  assert.equal((await f.setup.verify({flowId:start.flowId,code:'12345'},'CODE_REQUIRED')).step,'AUTHENTICATED');
  assert.equal(f.setup.status().sessionSaved,true);assert.equal(f.setup.result({flowId:start.flowId}).step,'AUTHENTICATED');
  release();
 }finally{await f.close();}
});
test('successful Telegram login with unwritable session location reports persistence failure and no completion receipt',async()=>{
 const f=fixture();try{
  const blocker=path.join(path.dirname(f.env.TELEGRAM_SESSION_FILE),'not-a-directory');fs.writeFileSync(blocker,'file');
  f.env.TELEGRAM_SESSION_FILE=path.join(blocker,'session');
  const start=await f.setup.start({phoneNumber:'+919876543210'});f.client.signIn=async()=>({authenticated:true});
  await assert.rejects(f.setup.verify({flowId:start.flowId,code:'12345'},'CODE_REQUIRED'),/Telegram accepted the login, but the backend could not save/);
  assert.equal(f.setup.result({flowId:start.flowId}).step,'UNKNOWN');
 }finally{await f.close();}
});
test('native mobile setup requires both HTTPS transport and the setup secret; browser origins remain restricted',()=>{
 const names=['TELEGRAM_SETUP_ADMIN_KEY','TELEGRAM_SETUP_ALLOWED_ORIGIN','TELEGRAM_SETUP_TRUST_PROXY'];const old=names.map(k=>process.env[k]);
 Object.assign(process.env,{TELEGRAM_SETUP_ADMIN_KEY:'long-mobile-test-setup-password',TELEGRAM_SETUP_ALLOWED_ORIGIN:'https://dashboard.example'});delete process.env.TELEGRAM_SETUP_TRUST_PROXY;
 const check=(headers,encrypted=true)=>{let code=200,passed=false;const res={set:()=>{},status:n=>(code=n,res),json:()=>{}};setupAccess({get:name=>headers[name],socket:{remoteAddress:'203.0.113.2',encrypted}},res,()=>passed=true);return {code,passed};};
 try{const headers={'x-telegram-client':'mobile','x-telegram-setup-key':process.env.TELEGRAM_SETUP_ADMIN_KEY};assert.equal(check(headers).passed,true);assert.equal(check(headers,false).code,403);assert.equal(check({...headers,'x-telegram-setup-key':'wrong'}).code,401);assert.equal(check({...headers,origin:'https://attacker.example'}).code,403);}finally{names.forEach((k,i)=>{if(old[i]===undefined)delete process.env[k];else process.env[k]=old[i];});}
});
