const assert=require('node:assert/strict');
const {PaperEngine}=require('../src/paperTrading/engine');
function fixture({manual=true,profit=null}={}){
 let now=Date.parse('2026-12-14T10:00:00+05:30'),seq=0;
 const e=new PaperEngine({storage:{read:()=>null,write:()=>{}},now:()=>now});
 e.configure({enabled:true,defaultProductType:'CARRYFORWARD'});e.setConnected(true);
 const c={exchange:'NFO',symboltoken:'1',tradingsymbol:'TEST',lotSize:20,tickSize:.05};
 const tick=price=>{now+=1000;e.onTick({...c,price,at:now,sequence:++seq});};
 tick(100);e.place({execution_mode:'PAPER',clientOrderId:'manual-test-order',contract:c,lots:1,stoploss:2000,take_profit:profit,first_peak_autoclose:!manual});
 const p=e.state.positions[0];assert.equal(p.first_peak_autoclose,!manual);
 return {e,p,tick};
}
{
 const {p,tick}=fixture();tick(180);assert.equal(p.take_profit,null);assert.equal(p.stop_loss,2000);tick(145);assert.equal(p.trade_status,'running','no automatic 950 floor');tick(50);assert.equal(p.trade_status,'running','no automatic 800 loss limit');tick(0.05);assert.equal(p.trade_status,'running');
}
{
 const {e,p,tick}=fixture();e.risk(p.orderid,{target:50});tick(180);tick(139);assert.equal(p.trade_status,'closed','selected percentage trailing remains active');
}
{
 const {p,tick}=fixture({profit:950});tick(180);tick(145);assert.equal(p.trade_status,'closed','explicit entry floor remains active');
}
{
 const {e,p,tick}=fixture({manual:false});tick(180);assert.equal(p.take_profit,950);assert.equal(p.stop_loss,10);e.risk(p.orderid,{first_peak_autoclose:false});assert.equal(p.take_profit,null);e.risk(p.orderid,{take_profit:950});tick(145);assert.equal(p.trade_status,'closed','explicit manual 950 floor remains active');
}
{
 const {e,p,tick}=fixture();e.risk(p.orderid,{stop_loss:800});tick(59);assert.equal(p.trade_status,'closed','user-selected stop-loss remains active');
}
console.log('PASS: paper manual trailing skips automatic 950 floor and stop tightening, preserves selected profit floors and percentage trailing');
