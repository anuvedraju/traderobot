const {test}=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const path=require('node:path');const vm=require('node:vm');
function fixture(){const handlers={};let manual=0,tagged=0,loads=0,available=true;const router={use:()=>{},post:(p,fn)=>{handlers[p]=fn;},get:()=>{}};
 const controller={placeOrder:(_req,res)=>{manual++;return res.status(200).json({success:true});},modifyOrder:()=>{},cancelOrder:()=>{},sellMarket:()=>{},getAllOrders:()=>{}};
 const manager={placeBuy:async(req,res,place)=>{tagged++;assert.equal(typeof place,'function');return place(req,res);}};
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../src/liveTrading/routes/orderRoutes.js'),'utf8'),{module:{exports:{}},require:name=>{
  if(name==='../middleware/liveRequestGuard')return require('../src/liveTrading/middleware/liveRequestGuard');
  if(name==='../../common/execution/interface')return require('../src/common/execution/interface');
  if(name==='express')return {Router:()=>router};if(name==='../controllers/orderController')return controller;
  if(name==='../../integrations/telegram.js'){loads++;if(!available)throw new Error('Optional plugin unavailable');return {getManager:()=>manager};}throw new Error(name);
 }});
 const response=()=>({headersSent:false,status(n){this.code=n;return this;},json(value){this.body=value;this.headersSent=true;return this;}});
 return {place:handlers['/place'],response,counts:()=>({manual,tagged,loads}),fail:()=>available=false};}
test('ordinary Traderobot API orders never load or depend on the Telegram plugin',()=>{const f=fixture();f.fail();const res=f.response();f.place({body:{execution_mode:'LIVE'},get:()=>undefined},res);assert.equal(res.code,200);assert.deepEqual(f.counts(),{manual:1,tagged:0,loads:0});});
test('Telegram forms use the same existing placeOrder controller through /api/order/place',async()=>{const f=fixture(),res=f.response();await f.place({body:{execution_mode:'LIVE'},get:()=> 'signal-one'},res);assert.equal(res.code,200);assert.deepEqual(f.counts(),{manual:1,tagged:1,loads:1});});
test('a missing plugin fails only tagged form submissions and cannot place an order',()=>{const f=fixture();f.fail();const res=f.response();f.place({body:{execution_mode:'LIVE'},get:()=> 'signal-one'},res);assert.equal(res.code,503);assert.equal(f.counts().manual,0);});
