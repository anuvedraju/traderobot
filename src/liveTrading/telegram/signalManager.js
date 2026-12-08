const { AUTO_FIELDS } = require('../../common/automation/settings');
const {parseSignal}=require('../../common/telegram/signalParser');
const {fresh,validateSettings}=require('./signalValidator');
const {buildOrderProposal,sameContract}=require('../../common/telegram/orderProposal');
const {channelIds,expiryKey}=require('../../common/telegram/sources');
const pending=['PENDING_APPROVAL','NEEDS_REVIEW'];
const fingerprintOf=p=>JSON.stringify([p.underlying,p.strike,p.optionType,p.entryType,p.entryPrice,p.entryMin,p.entryMax,p.targets]);
function brokerOrderId(body){let value=body;for(let i=0;i<5&&value;i++){if(value.orderid)return String(value.orderid);value=value.data;}return null;}
class SignalManager{
  constructor({store,resolver,listener,emit=()=>{},getTrades=()=>require('../data/trades').getTrades()}){
    Object.assign(this,{store,resolver,listener,emit,getTrades});this.connection='Disabled';this.listenerFaulted=false;this.generation=0;this.queue=Promise.resolve();this.busy=false;
  }
  status(){return {connection:this.connection,enabled:this.store.settings().enabled,executionReady:!this.closed&&!this.listenerFaulted&&this.connection==='Connected'&&this.store.settings().enabled,executionBlockReason:this.listenerFaulted?'Telegram listener failed; reconnect before using the form.':this.closed?'Telegram service stopped':!this.store.settings().enabled?'Telegram receiving is disabled':this.connection!=='Connected'?`Telegram ${this.connection.toLowerCase()}; reconnect before using the form`:null};}
  setStatus(connection){this.connection=connection;this.emit('telegram:status',this.status());}
  change(id,expected,status,patch){const s=this.store.transition(id,expected,status,patch);this.emit('telegram:signalUpdated',s);return s;}
  async initialize(){
    for(const s of this.store.interrupted())this.change(s.id,[s.status],s.status==='RECEIVED'?'PARSE_FAILED':'NEEDS_REVIEW',{validationErrors:['Ingestion interrupted by restart; refresh the order details']});
    for(const s of this.store.active()){
      if(['APPROVED','WAITING_FOR_ENTRY'].includes(s.status))this.change(s.id,[s.status],'CANCELLED',{rejectionReason:'Old plugin entry intention cancelled; submit a fresh BUY form'});
      if(s.status==='ORDER_SUBMITTING')this.change(s.id,[s.status],'EXECUTION_UNKNOWN',{executionError:'Server restarted during placement. Check Traderobot orders; do not submit again.'});
    }
    for(const s of this.store.reviewable())if(s.orderProposal?.version!==2){
      this.change(s.id,[s.status],'NEEDS_REVIEW',{validationErrors:['Refresh to use the Traderobot BUY order format; plugin risk checks have been removed']});
    }
    if(this.store.settings().enabled)await this.enable();
  }
  async enable(){const generation=++this.generation;
    try{await this.listener.start(channelIds(this.store.settings()),
      m=>generation===this.generation&&this.receive(m),(chat,ids,reason)=>generation===this.generation&&this.invalidate(chat,ids,reason),
      state=>{if(generation!==this.generation)return;if(state==='Connected')this.listenerFaulted=false;if(state==='Error')this.listenerFailure();else this.setStatus(state);});
    }catch(_){this.listenerFailure();this.emit('telegram:error',{error:'Telegram connection failed; check backend setup and source membership'});}
  }
  listenerFailure(){this.listenerFaulted=true;for(const s of this.store.reviewable())if(s.status==='PENDING_APPROVAL')this.change(s.id,[s.status],'NEEDS_REVIEW',{validationErrors:['Telegram listener failed; reconnect and refresh the form']});this.setStatus('Error');}
  async disable(){++this.generation;await this.listener.stop();this.setStatus('Disabled');for(const s of this.store.reviewable())if(s.status==='PENDING_APPROVAL')this.change(s.id,[s.status],'NEEDS_REVIEW',{validationErrors:['Receiving disabled; enable and refresh the form']});}
  updateSettings(input){
    // Kill/enable controls persist before yielding: queued quotes or cancellation
    // work cannot race past a confirmed disable. No Telegram listener restart.
    try {
      if(this.closed)throw new Error('Plugin has shut down');
      if(input && Object.keys(input).length && Object.keys(input).every(key=>AUTO_FIELDS.includes(key))){
        this.assertOwnership?.();
        const next=validateSettings(input,this.store.settings());this.store.saveSettings(next);
        this.emit('telegram:settingsUpdated',next);
        this.emit('telegram:automationStatus',this.automation?.status());
        return Promise.resolve(next);
      }
    }catch(error){return Promise.reject(error);}
    const operation=async()=>{
      if(this.closed)throw new Error('Plugin has shut down');
      const previous=this.store.settings();let next=validateSettings(input,previous);
      if(next.niftyExpiry||next.sensexExpiry||next.bankniftyExpiry){
        const available=await this.resolver.expiries();
        for(const[key,name]of[['niftyExpiry','NIFTY'],['bankniftyExpiry','BANKNIFTY'],['sensexExpiry','SENSEX']])
          if(next[key]&&!(available[name]||[]).includes(next[key]))throw new Error(`Unavailable ${name} expiry`);
      }
      if(this.closed)throw new Error('Plugin has shut down');
      this.assertOwnership?.();
      // Merge again after instrument IO so an unrelated save cannot undo a kill.
      next=validateSettings(input,this.store.settings());
      if(next.enabled&&!channelIds(next).length)throw new Error('Configure the Telegram source ID first');
      ++this.generation;this.store.saveSettings(next);
      this.setStatus(next.enabled?'Connecting':'Disabled');
      this.emit('telegram:settingsUpdated',next);
      for(const s of this.store.reviewable()){
        const key=expiryKey(s.parsedSignal?.underlying);
        if(s.status==='PENDING_APPROVAL'&&(next[key]!==previous[key]||!channelIds(next).includes(String(s.telegramChatId))))
          this.change(s.id,[s.status],'NEEDS_REVIEW',{validationErrors:['Settings changed; refresh the original expiry snapshot']});
      }
      await this.listener.stop();if(!next.enabled)await this.disable();else await this.enable();
      const confirmed=this.store.settings();this.emit('telegram:settingsUpdated',confirmed);return confirmed;
    };
    const task=this.queue.then(operation);this.queue=task.catch(()=>{});return task;
  }
  async receive(message){const settings=this.store.settings(),generation=this.generation;
    if(this.closed||this.listenerFaulted||!settings.enabled||!channelIds(settings).includes(String(message.telegramChatId)))return null;
    if(typeof message.rawMessage!=='string'||message.rawMessage.length>8000)return null;
    const parsed=parseSignal(message.rawMessage);if(parsed.status==='PARSE_FAILED')return null;
    let s=this.store.create(message);if(!s)return null;
    if(!fresh(s,settings))return this.change(s.id,['RECEIVED'],'EXPIRED',{validationErrors:['Stale Telegram message']});
    const fingerprint=fingerprintOf(parsed);
    if(this.store.list().some(v=>v.parsedSignal&&fingerprintOf(v.parsedSignal)===fingerprint&&fresh(v,settings)&&!['REJECTED','CANCELLED','PARSE_FAILED'].includes(v.status))){this.change(s.id,['RECEIVED'],'PARSED',{parsedSignal:parsed});return this.change(s.id,['PARSED'],'NEEDS_REVIEW',{invalidated:true,validationErrors:['Duplicate call within freshness window']});}
    const expirySnapshot=settings[expiryKey(parsed.underlying)];
    s=this.change(s.id,['RECEIVED'],'PARSED',{parsedSignal:parsed,fingerprint,expirySnapshot,stopLossAmount:settings.defaultStopLossAmount,stopLossSource:'DEFAULT_AMOUNT'});
    try{const instrument=await this.resolver.resolve(parsed,expirySnapshot);const orderProposal=buildOrderProposal(s,instrument,settings.defaultLots,s.stopLossAmount);
      if(generation!==this.generation||!this.store.settings().enabled)throw new Error('Settings changed during preparation');
      if(this.store.get(s.id).status!=='PARSED')return this.store.get(s.id);
      s=this.change(s.id,['PARSED'],'PENDING_APPROVAL',{resolvedInstrument:instrument,orderProposal,lots:settings.defaultLots,quantity:orderProposal.order.quantity,validationErrors:[]});
    }catch(error){if(this.store.get(s.id).status!=='PARSED')return this.store.get(s.id);s=this.change(s.id,['PARSED'],'NEEDS_REVIEW',{validationErrors:[error.message]});}
    if(s.status==='PENDING_APPROVAL')this.automation?.enqueue(s.id);
    s=this.store.get(s.id);this.emit('telegram:newSignal',s);return s;
  }
  invalidate(chat,ids,reason){for(const id of ids){const s=this.store.find(chat,id);if(!s)continue;this.emit('telegram:sourceInvalidated',{id:s.id});if(['PARSED',...pending,...(s.executionSource==='TELEGRAM_AUTO'?['APPROVED','WAITING_FOR_ENTRY']:[])].includes(s.status))this.change(s.id,[s.status],'NEEDS_REVIEW',{invalidated:true,validationErrors:[reason]});else this.store.audit(s.id,'SOURCE_CHANGED_AFTER_SUBMISSION',{reason});}}
  assertForm(s){const settings=this.store.settings();if(!s||!pending.includes(s.status)||s.invalidated)throw new Error('This proposal is not available for a BUY order');if(this.closed||this.listenerFaulted||this.connection!=='Connected'||!settings.enabled||!channelIds(settings).includes(String(s.telegramChatId)))throw new Error('Enable Telegram receiving and reconnect before using this form');if(!fresh(s,settings))throw new Error('Signal expired; use a fresh call');return settings;}
  async prepare(id,{lots,stopLossAmount}={}){const s=this.store.get(id),settings=this.assertForm(s),generation=this.generation;
    const instrument=await this.resolver.resolve(s.parsedSignal,s.expirySnapshot);const amount=stopLossAmount??s.stopLossAmount??settings.defaultStopLossAmount;
    const orderProposal=buildOrderProposal(s,instrument,lots??s.lots??settings.defaultLots,amount);
    if(generation!==this.generation)throw new Error('Settings changed; refresh again');const current=this.store.get(id);this.assertForm(current);
    if(current.orderProposal?.id!==s.orderProposal?.id)throw new Error('Proposal changed; refresh again');
    return this.change(id,[s.status],'PENDING_APPROVAL',{resolvedInstrument:instrument,orderProposal,lots:orderProposal.lots,quantity:orderProposal.order.quantity,stopLossAmount:amount,validationErrors:[],estimatedRisk:null});
  }
  revalidate(id){return this.prepare(id);}
  reject(id){const s=this.store.get(id);if(!s)throw new Error('Unknown proposal');return this.change(id,pending,'REJECTED',{dismissedAt:new Date().toISOString(),rejectionReason:'User rejected proposal'});}
  deleteProposal(id){
    if(this.closed)throw new Error('Plugin has shut down');this.assertOwnership?.();
    const result=this.store.deleteProposal(id);this.emit('telegram:signalDeleted',result);return result;
  }
  async placeBuy(req,res,placeOrder){
    const id=req.get('x-telegram-signal-id'),proposalId=req.get('x-telegram-proposal-id'),s=this.store.get(id),generation=this.generation;this.assertForm(s);
    if(!s.orderProposal||s.orderProposal.version!==2||proposalId!==s.orderProposal.id)throw new Error('Refresh the latest Traderobot order form before placing');
    const instrument=await this.resolver.resolve(s.parsedSignal,s.expirySnapshot);
    if(!sameContract(instrument,s.resolvedInstrument))throw new Error('Contract changed; refresh the form');
    const body=req.body||{},lots=body.quantity/instrument.lotSize;
    const proposal=buildOrderProposal(s,instrument,lots,body.stoploss,body.ordertype==='MARKET'?'MARKET':'SIGNAL');
    const keys=Object.keys(proposal.order);
    if(Object.keys(body).length!==keys.length||keys.some(key=>body[key]!==proposal.order[key]))throw new Error('Order must match the prepared BUY format; only lots, stop-loss amount or the explicit MARKET BUY format may change');
    const current=this.store.get(id);this.assertForm(current);
    if(generation!==this.generation||current.orderProposal?.id!==proposalId)throw new Error('Proposal changed; review again');this.assertOwnership?.();
    this.change(id,['PENDING_APPROVAL'],'APPROVED',{executionSource:'TELEGRAM_APPROVED',orderProposal:proposal,lots,quantity:body.quantity,stopLossAmount:body.stoploss,approvedAt:new Date().toISOString(),estimatedRisk:null});
    this.change(id,['APPROVED'],'ORDER_SUBMITTING',{submissionStartedAt:new Date().toISOString()});
    // Delegate to the exact existing controller once. No quote, margin or risk layer.
    let code=200,sent=false;
    const response={status(value){code=value;return response;},json:payload=>{
      sent=true;const orderid=brokerOrderId(payload);const status=orderid?'ORDER_SUBMITTED':code>=400&&code<500?'REJECTED':'EXECUTION_UNKNOWN';
      let telegramSignal;try{telegramSignal=this.change(id,['ORDER_SUBMITTING'],status,{brokerOrderId:orderid,executionError:status==='EXECUTION_UNKNOWN'?'Placement outcome unknown. Check Traderobot orders; do not submit again.':status==='REJECTED'?(payload.error||payload.message||'Order rejected'):null});}catch(_){/* A committed broker request must never be retried if recording fails. */}
      return res.status(code).json({...payload,...(telegramSignal?{telegramSignal}:{})});
    }};
    req.executionContext={source:'TELEGRAM_APPROVED',signalId:id};
    try{await placeOrder(req,response);}catch(_){if(!sent){try{this.change(id,['ORDER_SUBMITTING'],'EXECUTION_UNKNOWN',{executionError:'Placement outcome unknown. Check Traderobot orders; do not submit again.'});}catch(_){}res.status(502).json({success:false,error:'Placement outcome unknown; check Traderobot orders before any new order'});}}
  }
  async tick(){if(this.busy)return;this.busy=true;try{
    const trades=this.getTrades();for(const s of this.store.active()){
      if(!s.brokerOrderId||!['ORDER_SUBMITTED','PARTIALLY_FILLED','EXECUTION_UNKNOWN'].includes(s.status))continue;
      const trade=trades.find(t=>String(t.orderid)===s.brokerOrderId);if(!trade)continue;
      const state=String(trade.trade_status||trade.status||'').toLowerCase();const target=Number(trade.entry_filled_quantity)>0&&Number(trade.entry_filled_quantity)<Number(trade.entry_requested_quantity)&&state!=='closed'?'PARTIALLY_FILLED':['running','closing','closed','complete'].includes(state)?'FILLED':state==='rejected'?'REJECTED':['cancelled','canceled'].includes(state)?'CANCELLED':null;
      if(target&&target!==s.status)this.change(s.id,[s.status],target,{...(s.executionSource==='TELEGRAM_AUTO'?{automation:{...s.automation,decision:target==='FILLED'?'AUTOMATICALLY_EXECUTED':target,reason:target==='FILLED'?'Automatically executed':target==='PARTIALLY_FILLED'?'Partially filled — live inventory managed':target}}:{}),executedPrice:Number(trade.buy_price)||null,executedQuantity:Number(trade.entry_filled_quantity??trade.quantity)||0,slippage:s.executionSource==='TELEGRAM_AUTO'&&Number.isFinite(Number(s.automation?.ltp))?Number(trade.buy_price)-Number(s.automation.ltp):null});
    }
  }finally{this.busy=false;}}
}
module.exports={SignalManager,brokerOrderId};
