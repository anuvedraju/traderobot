const assert=require('node:assert/strict'),{EventEmitter}=require('node:events');
const {PaperRuntime}=require('../src/paperTrading/runtime');
const {PaperEngine}=require('../src/paperTrading/engine');
const {searchPaperContracts,isPaperInstrument}=require('../src/paperTrading/contracts');
const cash={token:'cash-test',symbol:'RELIANCE-EQ',name:'RELIANCE',exch_seg:'NSE',instrumenttype:'',lotsize:'1',tick_size:'1',strike:'-1',expiry:''};
const bse={...cash,token:'cash-bse',symbol:'RELIANCE',exch_seg:'BSE',tick_size:'5'};
const index={token:'index-test',symbol:'NIFTY31DEC209926000CE',name:'NIFTY',exch_seg:'NFO',instrumenttype:'OPTIDX',lotsize:'65',tick_size:'5',strike:'2600000',expiry:'31DEC2099'};
const stock={...index,token:'stock-test',symbol:'RELIANCE31DEC20992000PE',name:'RELIANCE',instrumenttype:'OPTSTK',strike:'200000',lotsize:'250'};
const rows=[...Array.from({length:60},(_,n)=>({...index,name:'BANKNIFTY',symbol:`BANKNIFTY31DEC2099${n}CE`,token:`bank-${n}`})),index,cash,bse,stock,{...cash,token:'benchmark',instrumenttype:'AMXIDX'},{...cash,token:'debt',symbol:'BOND-SG'},{...index,token:'bad',tick_size:'0'}];
let calls=0;const original=Date.prototype.toLocaleDateString;
Date.prototype.toLocaleDateString=function(...args){calls++;return original.apply(this,args)};
try{const result=searchPaperContracts(rows,'NIFTY');assert.equal(result[0].underlying,'NIFTY');assert.equal(calls,1,'timezone date must be computed once per query');}finally{Date.prototype.toLocaleDateString=original;}
assert.equal(searchPaperContracts(rows,'reliance').length,3);assert.equal(searchPaperContracts(rows,'RELIANCE NSE')[0].assetClass,'EQUITY');
assert.equal(isPaperInstrument(rows.find(r=>r.token==='benchmark')),false);assert.equal(isPaperInstrument(rows.find(r=>r.token==='debt')),false);
const feed={feedEmitter:new EventEmitter(),getFeedStatus:()=>({isFeedConnected:true,isSessionActive:true}),subscribeTokens(){}};
let disk,sequence=0;const runtime=new PaperRuntime({feed,loadMaster:async()=>rows,resolver:{},storage:{read:()=>undefined,write:s=>{disk=structuredClone(s)}}});
const tick=(token,exchange,price)=>feed.feedEmitter.emit('tick',{subscription_mode:'3',exchange_type:exchange,token,last_traded_price:String(price*100),best_bid_price:String(price*100),best_ask_price:String(price*100),best_bid_quantity:'100',best_ask_quantity:'100',exchange_timestamp:String(Date.now()),sequence_number:String(++sequence)});
(async()=>{try{
 runtime.engine.configure({exactLtpSimulation:false,enabled:true,defaultProductType:'CARRYFORWARD',latencyMs:0,slippageBps:0,spreadBps:0});
 for(const [row,exchange,price] of [[cash,'1',10],[bse,'3',20]]){
  const c=await runtime.contract(row.exch_seg,row.token);assert.equal(c.lotSize,1);assert.equal(c.expiry,null);
  tick(row.token,exchange,price);
  const o=await runtime.place({execution_mode:'PAPER',exchange:row.exch_seg,symboltoken:row.token,lots:10,ordertype:'MARKET',clientOrderId:`cash-${row.token}`});assert.equal(o.quantity,10);
  tick(row.token,exchange,price);const p=runtime.engine.state.positions.find(p=>p.entryOrderId===o.orderid);assert.equal(p.assetClass,'EQUITY');
  runtime.engine.close(p.orderid);tick(row.token,exchange,price);assert.equal(runtime.engine.position(p.orderid).trade_status,'closed');
 }
 assert.equal(runtime.engine.state.cash,100000-4*38);
 const restored=new PaperEngine({storage:{read:()=>structuredClone(disk),write(){}}});assert.equal(restored.state.positions.length,2);assert.equal(restored.state.cash,runtime.engine.state.cash);
 console.log('PASS: fast index search/exact-name ranking, equity/index/stock options, excluded benchmarks/debt, NSE/BSE equity fills/exits/charges and restart');
}finally{runtime.close();}})().catch(e=>{console.error(e);process.exitCode=1});
