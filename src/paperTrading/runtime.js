const path = require('node:path');
const { PaperStorage } = require('./storage');
const { PaperEngine, active } = require('./engine');
const { buildOrderProposal, sameContract } = require('../common/telegram/orderProposal');
const { decideEntry } = require('../common/automation/entryDecision');
let singleton;
class PaperRuntime {
  constructor({ feed, loadMaster, resolver, storage, emit = () => {} }) {
    Object.assign(this, { feed, loadMaster, resolver, emit }); this.watched = new Map(); this.busySignals = new Set(); this.closed = false;
    this.engine = new PaperEngine({ storage, onChange: () => {} });
    this.onStatus = status => { this.engine.setConnected(Boolean(status.isFeedConnected && status.isSessionActive)); };
    this.onTick = tick => {
      if (String(tick.subscription_mode) !== '3') return; // Avoid duplicate LTP/depth fills.
      const exchange = { '2': 'NFO', '4': 'BFO' }[tick.exchange_type]; if (!exchange) return;
      try { this.engine.onTick({ symboltoken: String(tick.token || tick.symboltoken), exchange,
        at: Number(tick.exchange_timestamp), sequence: tick.sequence_number,
        price: Number(tick.last_traded_price) / 100,
        bid: tick.best_bid_price == null ? undefined : Number(tick.best_bid_price) / 100,
        ask: tick.best_ask_price == null ? undefined : Number(tick.best_ask_price) / 100,
        bidQty: tick.best_bid_quantity == null ? undefined : Number(tick.best_bid_quantity),
        askQty: tick.best_ask_quantity == null ? undefined : Number(tick.best_ask_quantity) }); }
      catch (error) { console.error('Paper tick processing halted:', error.message); }
    };
    feed.feedEmitter.on('feedStatus', this.onStatus); feed.feedEmitter.on('tick', this.onTick);
    this.onStatus(feed.getFeedStatus());
    for (const c of [...this.engine.state.orders.filter(active), ...this.engine.state.positions.filter(p => p.trade_status !== 'closed')]) this.watch(c);
    this.timer = setInterval(() => {
      try { this.engine.enforceSession(); this.pruneWatches(); }
      catch(error) { console.error('Paper session processing halted:',error.message); return; }
      void this.processSignals().catch(error => console.error('Paper signal processing:', error.message));
      try { this.emit('paper:state', this.engine.snapshot()); } catch (_) {}
    }, 1000); this.timer.unref();
  }
  watch(c) {
    if (this.closed) throw new Error('Paper runtime stopped');
    const key = this.engine.quoteKey(c);
    if (!this.watched.has(key)) {
      this.pruneWatches();
      if (this.watched.size >= 100) throw new Error('Paper quote limit reached; close unused paper exposure before adding contracts');
      this.feed.subscribeTokens(c.symboltoken,c.exchange,3);
    }
    this.watched.set(key,{ ...c, watchedAt: Date.now() }); return c;
  }
  pruneWatches() {
    const needed = new Set([...this.engine.state.orders.filter(active), ...this.engine.state.positions.filter(p => p.trade_status !== 'closed')].map(c => this.engine.quoteKey(c)));
    for (const [key,c] of this.watched) {
      if (!needed.has(key) && Date.now() - c.watchedAt > 300000) {
        this.feed.unsubscribeTokens?.(c.symboltoken,c.exchange,3);
        this.watched.delete(key); this.engine.quotes.delete(key);
      }
    }
  }
  async contract(exchange, token) {
    const { expiryDate, today } = require('../common/telegram/instrumentResolver');
    const rows = (await this.loadMaster()).filter(r => r.exch_seg === exchange && String(r.token) === String(token) && r.instrumenttype === 'OPTIDX' && expiryDate(r.expiry) >= today());
    if (rows.length !== 1) throw new Error('Exact unexpired option contract required');
    const r = rows[0]; const c = { exchange, symboltoken: String(r.token), tradingsymbol: r.symbol, lotSize: Number(r.lotsize), tickSize: Number(r.tick_size) / 100, expiry: expiryDate(r.expiry) };
    if (!Number.isSafeInteger(c.lotSize) || c.lotSize <= 0 || !(c.tickSize > 0)) throw new Error('Invalid contract metadata');
    return c;
  }
  async place(input) {
    if (input.execution_mode !== 'PAPER') throw new Error('PAPER mode required');
    const contract = await this.contract(input.exchange, input.symboltoken);
    if (this.closed) throw new Error('Paper runtime stopped');
    this.watch(contract);
    return this.engine.execution.place({ ...input, contract, source: 'MANUAL', signalId: null });
  }
  observe(signal) {
    if (this.closed) return;
    if (!signal?.id || !signal.parsedSignal || signal.invalidated) {
      if (signal?.invalidated && this.engine.state.signals[signal.id]) this.invalidate(signal.id);
      return;
    }
    if (this.engine.state.signals[signal.id]) return;
    this.engine.transaction(() => {
      this.engine.state.signals[signal.id] = { id: signal.id, execution_mode: 'PAPER', parsedSignal: signal.parsedSignal,
        receivedAt: signal.receivedAt, expirySnapshot: signal.expirySnapshot, rawMessage: signal.rawMessage,
        telegramChatId: signal.telegramChatId, status: 'RECEIVED' };
      this.engine.log('SIGNAL_RECEIVED', { signalId: signal.id });
    });
  }
  invalidate(id) {
    const signal = this.engine.state.signals[id]; if (!signal || signal.invalidated) return;
    this.engine.transaction(() => {
      signal.invalidated = true;
      for (const o of this.engine.state.orders.filter(o => o.signalId === id && o.transactiontype === 'BUY' && active(o))) { o.status = 'cancelled'; o.reserved = 0; }
      this.engine.log('SIGNAL_INVALIDATED', { signalId: id });
    });
  }
  async prepareSignal(id, refresh = false) {
    if (this.closed) throw new Error('Paper runtime stopped');
    const signal=this.engine.state.signals[id];
    if (!signal || signal.invalidated || signal.orderid || ['REJECTED','EXPIRED'].includes(signal.status)) return signal;
    const age=Date.now()-Date.parse(signal.receivedAt);
    if (!Number.isFinite(age) || age < -1000 || age > this.engine.state.settings.maxSignalAgeSeconds*1000) {
      this.engine.transaction(()=>{signal.status='EXPIRED';});return signal;
    }
    if (signal.orderProposal && !refresh) { this.watch(signal.resolvedInstrument); return signal; }
    const settings=this.engine.state.settings, initial=JSON.stringify(this.engine.state.settings), proposalId=signal.orderProposal?.id;
    const expiry=settings[{NIFTY:'niftyExpiry',BANKNIFTY:'bankniftyExpiry',SENSEX:'sensexExpiry'}[signal.parsedSignal.underlying]] || signal.expirySnapshot;
    const contract=await this.resolver.resolve(signal.parsedSignal,expiry);
    const current=this.engine.state.signals[id];
    if (this.closed || !current || current.invalidated || current.orderid || ['REJECTED','EXPIRED'].includes(current.status)) throw new Error('Paper signal unavailable');
    if (JSON.stringify(this.engine.state.settings)!==initial || current.orderProposal?.id!==proposalId) throw Object.assign(new Error('Paper proposal changed; refresh again'),{code:'PAPER_PROPOSAL_CHANGED'});
    const currentAge=Date.now()-Date.parse(current.receivedAt);
    if (!Number.isFinite(currentAge) || currentAge < -1000 || currentAge > this.engine.state.settings.maxSignalAgeSeconds*1000) throw new Error('Paper signal expired');
    const proposal=buildOrderProposal(current,contract,settings.defaultLots,settings.stopLoss);
    proposal.order.producttype=settings.defaultProductType;
    this.watch(contract);
    this.engine.transaction(()=>{current.orderProposal=proposal;current.resolvedInstrument=contract;current.expirySnapshot=contract.expiry;current.status='PENDING_APPROVAL';delete current.error;});
    return current;
  }
  signalAction(id, action) {
    const signal=this.engine.state.signals[id];
    if(action==='delete'&&signal?.deleted)return {id,deleted:true};
    const order=this.engine.state.orders.find(o=>o.orderid===signal?.orderid);
    if (!signal || (signal.orderid && (action!=='delete' || !order || active(order)))) throw new Error('Paper signal is active or unavailable');
    if (!['reject','delete'].includes(action)) throw new Error('Unsupported paper proposal action');
    return this.engine.transaction(()=>{signal.invalidated=true;signal.status='REJECTED';if(action==='delete'){signal.deleted=true;signal.archived=true;return {id,deleted:true};}return signal;});
  }
  async executeSignal(id, automated = false, input = {}) {
    if (this.busySignals.has(id)) throw new Error('Paper signal execution already in progress');
    this.busySignals.add(id);
    try {
      let signal = this.engine.state.signals[id];
      if (!signal || signal.invalidated || ['REJECTED','EXPIRED'].includes(signal.status)) throw new Error('Paper signal unavailable');
      if (signal.orderid) return this.engine.state.orders.find(o => o.orderid === signal.orderid);
      const initial = JSON.stringify(this.engine.state.settings), s = this.engine.state.settings;
      const fresh = () => {
        const current = this.engine.state.signals[id];
        const age = Date.now() - Date.parse(current?.receivedAt);
        if (this.closed || !current || current.invalidated || !Number.isFinite(age) || age < -1000 || age > (automated ? Math.min(this.engine.state.settings.autoMaxSignalAgeSeconds,this.engine.state.settings.maxSignalAgeSeconds) : this.engine.state.settings.maxSignalAgeSeconds) * 1000 || !this.engine.state.settings.enabled || (automated && !this.engine.state.settings.autoTradingEnabled) || JSON.stringify(this.engine.state.settings) !== initial) throw new Error('Paper signal expired, disabled or settings changed');
      };
      fresh();
      const expiry = s[{ NIFTY: 'niftyExpiry', BANKNIFTY: 'bankniftyExpiry', SENSEX: 'sensexExpiry' }[signal.parsedSignal.underlying]];
      const contract = await this.resolver.resolve(signal.parsedSignal, expiry || signal.expirySnapshot);
      fresh(); this.watch(contract);
      if (!automated && signal.resolvedInstrument && !sameContract(signal.resolvedInstrument,contract)) throw new Error('Paper proposal contract changed; refresh before placing');
      const q = this.engine.quote(contract);
      if (!automated && (!signal.orderProposal || !input.proposalId || input.proposalId !== signal.orderProposal.id)) throw new Error('Paper proposal changed; refresh before placing');
      const lots=automated ? s.defaultLots : (input.lots ?? s.defaultLots);
      const stoploss=automated ? s.stopLoss : (input.stoploss ?? s.stopLoss);
      if (!['SIGNAL','MARKET'].includes(input.mode || 'SIGNAL')) throw new Error('Unsupported paper BUY mode');
      const proposal = buildOrderProposal(signal, contract, lots, stoploss, automated ? 'SIGNAL' : input.mode || 'SIGNAL');
      proposal.order.producttype=input.producttype || s.defaultProductType;
      const decision = automated ? decideEntry(signal.parsedSignal, { price: q.price, at: new Date(q.at).toISOString() }, s, proposal) : {order:proposal.order};
      if (decision.skip) throw new Error(decision.reason);
      if (s.cancelPreviousAutoOrders && automated) {
        const previous = this.engine.state.orders.filter(o => active(o) && o.source === 'TELEGRAM_AUTO' && o.signalId !== id);
        if (previous.some(o => o.filled > 0)) throw new Error('Previous automated entry has partial fills');
        previous.forEach(o => this.engine.cancel(o.orderid));
      }
      fresh();
      const order = this.engine.execution.place({ ...decision.order, execution_mode: 'PAPER', contract,
        producttype:input.producttype || s.defaultProductType, lots: proposal.lots, clientOrderId: `paper-signal-${id}`, source: automated ? 'TELEGRAM_AUTO' : 'TELEGRAM_APPROVED', signalId: id });
      this.engine.transaction(() => { signal = this.engine.state.signals[id]; signal.orderid = order.orderid; signal.status = 'SUBMITTED'; delete signal.error; this.engine.log('SIGNAL_EXECUTED', { signalId: id, orderid: order.orderid }); });
      return order;
    } finally { this.busySignals.delete(id); }
  }
  async processSignals() {
    if (this.closed || this.engine.fault) return;
    for (const signal of Object.values(this.engine.state.signals).filter(s=>!s.orderid&&!s.invalidated&&!['EXPIRED','REJECTED'].includes(s.status))) {
      try { await this.prepareSignal(signal.id); }
      catch(error) { if(this.closed)return; if(error.code==='PAPER_PROPOSAL_CHANGED')continue; const current=this.engine.state.signals[signal.id]; if(current && !current.invalidated && !current.orderid && !['EXPIRED','REJECTED'].includes(current.status) && current.error!==error.message)this.engine.transaction(()=>{current.status='NEEDS_REVIEW';current.error=error.message;}); }
    }
    if (!this.engine.state.settings.enabled || !this.engine.state.settings.autoTradingEnabled) return;
    for (const signal of Object.values(this.engine.state.signals).filter(s => !s.orderid && !s.invalidated && !['EXPIRED','REJECTED'].includes(s.status))) {
      try { await this.executeSignal(signal.id,true); }
      catch (error) {
        if (this.closed) return;
        const current = this.engine.state.signals[signal.id];
        if (current && current.error !== error.message) this.engine.transaction(() => {
          current.error = error.message;
          if (Date.now() - Date.parse(current.receivedAt) > this.engine.state.settings.maxSignalAgeSeconds * 1000) current.status = 'EXPIRED';
          this.engine.log('SIGNAL_BLOCKED', { signalId: signal.id, reason: error.message });
        });
      }
    }
  }
  close() { if (this.closed) return; this.closed = true; clearInterval(this.timer); this.feed.feedEmitter.off('tick',this.onTick); this.feed.feedEmitter.off('feedStatus',this.onStatus); this.engine.storage.close?.(); }
}
function getRuntime() {
  if (!singleton) {
    const { loadScripMaster } = require('../common/controllers/searchController');
    const { InstrumentResolver } = require('../common/telegram/instrumentResolver');
    singleton = new PaperRuntime({ feed: require('../common/services/angelFeed'), loadMaster: loadScripMaster,
      resolver: new InstrumentResolver(), storage: new PaperStorage(path.join(__dirname,'../../var/paperTrading/state.json')) });
    process.once('exit', () => singleton?.close());
  }
  return singleton;
}
module.exports = { PaperRuntime, getRuntime };
