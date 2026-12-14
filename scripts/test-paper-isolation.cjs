const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
const {EventEmitter}=require('node:events');const {PaperRuntime}=require('../src/paperTrading/runtime');
function load(file,mocks){const module={exports:{}};vm.runInNewContext(fs.readFileSync(file,'utf8'),{module,exports:module.exports,__dirname:path.dirname(path.resolve(file)),require:name=>mocks[name]||require('./helpers/refactorModules.cjs').resolve(name)||require(name),setTimeout:()=>1,clearTimeout(){},console:{log(){},warn(){},error(message){throw new Error(message)}}});return module.exports}
const feedEmitter=new EventEmitter();let brokerMutations=0,disk;
const store=load('src/liveTrading/data/trades.js',{'../../common/services/angelFeed':{subscribeTokens(){}},fs:{writeFileSync(){},renameSync(){}}});
const api={async placeOrder(){brokerMutations++;return {status:true,data:{orderid:'live-entry'}}}};
const controller=load('src/liveTrading/controllers/orderController.js',{'../services/sellQuantity':{},'../data/trades':store,'../../common/controllers/authorizationController':{getSmartApi:()=>api}});
const liveCloses=[];
load('src/liveTrading/tradeManager.js',{'../common/services/angelFeed':{feedEmitter},'./data/trades':store,'./functions':{closeTrade:id=>liveCloses.push(id)},'./services/searchCooldown':{startSearchCooldown(){}}}).initTradeManager();
const c={exchange:'BFO',symboltoken:'123',tradingsymbol:'SENSEX_TEST',lotSize:20,tickSize:0.05,expiry:'2099-12-31'};
const r=new PaperRuntime({feed:{feedEmitter,getFeedStatus:()=>({isFeedConnected:true,isSessionActive:true}),subscribeTokens(){}},storage:{read:()=>disk,write:s=>{disk=structuredClone(s)}},loadMaster:async()=>[],resolver:{resolve:async()=>c}});
let sequence=0;
const tick=price=>feedEmitter.emit('tick',{subscription_mode:'3',exchange_type:'4',token:'123',last_traded_price:price*100,exchange_timestamp:Date.now(),sequence_number:++sequence});
const response=()=>({status(){return this},json(body){this.body=body;return this}});
(async()=>{try{
 await controller.placeOrder({body:{exchange:'BFO',symboltoken:'123',tradingsymbol:'SENSEX_TEST',transactiontype:'BUY',quantity:20,ordertype:'MARKET',price:0,stoploss:800}},response());assert.equal(brokerMutations,1);
 feedEmitter.emit('orderUpdate',{orderid:'live-entry',exchange:'BFO',symboltoken:'123',tradingsymbol:'SENSEX_TEST',transactiontype:'BUY',quantity:20,status:'complete',averageprice:100});
 r.engine.configure({exactLtpSimulation:false,defaultProductType:'CARRYFORWARD',enabled:true,latencyMs:0});tick(100);r.engine.execution.place({execution_mode:'PAPER',contract:c,clientOrderId:'isolated-intent',lots:1,ordertype:'MARKET',stoploss:800});tick(100);tick(50);tick(49);
 assert.equal(brokerMutations,1,'paper fills/exits never use broker');assert.deepEqual(liveCloses,['live-entry']);assert.equal(store.getTrades().length,1);assert.equal(store.getTrades()[0].execution_mode,'LIVE');assert.equal(r.engine.state.positions.length,1);assert.equal(r.engine.state.positions[0].execution_mode,'PAPER');assert.equal(r.engine.state.positions[0].trade_status,'closed');
 assert.throws(()=>store.addTrade({execution_mode:'PAPER',...c,orderid:'PAPER-O-test'}),/forbidden/);assert.throws(()=>store.updateTrade('live-entry',{execution_mode:'PAPER'}),/Immutable/);
 feedEmitter.emit('orderUpdate',{execution_mode:'PAPER',orderid:'PAPER-O-foreign',...c,transactiontype:'BUY',quantity:20,status:'complete',averageprice:50});assert.equal(store.getTrades().length,1);
 for(const name of ['placeOrder','modifyOrder','cancelOrder','sellMarket']){await controller[name]({body:{execution_mode:'PAPER'}},response());assert.equal(brokerMutations,1)}
 for(const field of ['orderid','entry_orderid','token','symboltoken','positionId','id']){const res=response();await controller.sellMarket({body:{[field]:'PAPER-P-foreign'}},res);assert.equal(res.body.success,false);assert.equal(brokerMutations,1);}
 feedEmitter.emit('feedStatus',{isFeedConnected:false,isSessionActive:true});tick(100);assert.equal(brokerMutations,1);
 console.log('PASS: simultaneous live and paper same-contract positions use separate stores, fills, strategies and exits; foreign modes never reach broker');
}finally{r.close()}})().catch(e=>{console.error(e);process.exitCode=1});
