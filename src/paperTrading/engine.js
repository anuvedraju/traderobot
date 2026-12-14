// No broker client, live store or live event emitter may be imported here.
const crypto = require('node:crypto');
const { session, intraday, cutoff } = require('./session');
const { createPositionStrategy } = require('../common/trading/positionStrategy');
const { executionInterface } = require('../common/execution/interface');
const round = n => Math.round(n * 100) / 100;
const active = o => ['pending', 'partial'].includes(o.status);
const defaults = {
  defaultProductType: 'INTRADAY', enabled: false, autoTradingEnabled: false, capital: 100000, defaultLots: 1, stopLoss: 800,
  exactLtpSimulation: true, latencyMs: 250, slippageBps: 5, spreadBps: 10, maxAgeMs: 2000, fallbackLotsPerTick: 1,
  flatChargePerOrder: 38,
  niftyMaxLateEntryPoints: 2, bankniftyMaxLateEntryPoints: 2, sensexMaxLateEntryPoints: 2, autoMaxSignalAgeSeconds: 60,
  brokerage: 20, brokerageBps: 0, exchangeBps: 3.55299, bfoExchangeBps: 3.25, ipftBps: 0.00001, sebiBps: 0.01, gstPercent: 18, sttSellBps: 15, stampBuyBps: 0.3,
  maxLateEntryPoints: 2, maxSignalAgeSeconds: 60, cancelPreviousAutoOrders: false,
  autoPriceProtection: false, niftyExpiry: '', bankniftyExpiry: '', sensexExpiry: '',
};
function settings(input, previous = defaults) {
  const next = { ...previous };
  for (const [key, value] of Object.entries(input)) {
    if (!Object.hasOwn(defaults, key)) throw new Error(`Unknown paper setting: ${key}`);
    if (typeof defaults[key] === 'boolean') { if (typeof value !== 'boolean') throw new Error(`Invalid ${key}`); }
    else if (key === 'defaultProductType') { if (!['INTRADAY','CARRYFORWARD'].includes(value)) throw new Error('Invalid paper product'); }
    else if (typeof defaults[key] === 'string') { if (typeof value !== 'string' || (value && !/^\d{4}-\d{2}-\d{2}$/.test(value))) throw new Error(`Invalid ${key}`); }
    else if (!Number.isFinite(value) || value < 0 || value > 1e9) throw new Error(`Invalid ${key}`);
    next[key] = value;
  }
  for (const key of ['defaultLots','fallbackLotsPerTick','maxAgeMs','maxSignalAgeSeconds','autoMaxSignalAgeSeconds']) if (!Number.isSafeInteger(next[key]) || next[key] < 1) throw new Error(`Invalid ${key}`);
  if (next.capital <= 0 || next.maxAgeMs > 10000 || next.latencyMs > 60000 || next.slippageBps > 1000 || next.spreadBps > 1000 || next.gstPercent > 100) throw new Error('Paper settings out of range');
  return next;
}
class PaperEngine {
  constructor({ storage, now = Date.now, onChange = () => {} }) {
    Object.assign(this, { storage, now, onChange }); this.quotes = new Map(); this.connected = false; this.fault = null;
    this.state = storage.read() || { version: 1, trailingDefaultsVersion: 1, execution_mode: 'PAPER', revision: 0, settings: { ...defaults }, cash: defaults.capital, orders: [], positions: [], keys: {}, signals: {}, logs: [], cooldownUntil: 0 };
    this.validate();
    // Legacy snapshots may contain a live-style stop-loss cooldown. Paper has none.
    this.state.cooldownUntil = 0;
    this.migrateTrailingDefaults();
    this.execution = executionInterface('PAPER', { place: input => this.place(input), modify: input => this.modify(input.orderid, input), cancel: input => this.cancel(input.orderid) });
    this.strategy = createPositionStrategy({
      automaticRiskAdjustments: trade => trade.first_peak_autoclose !== false,
      updateTrade: (id, patch) => { const p = this.position(id); if (patch.execution_mode || patch.orderid) throw new Error('Immutable paper identity'); Object.assign(p, patch); },
      closeTrade: id => this.closeInternal(id), startSearchCooldown: () => {},
      logger: { log: message => this.log('STRATEGY', { message }) },
    });
    this.startSession();
  }
  startSession() {
    const today=session(this.now()).date;
    const timestamps=[...this.state.orders.map(o=>o.createdAt),...this.state.logs.map(l=>l.at)].filter(Number.isFinite);
    const previous=this.state.historyDate || (timestamps.length ? session(Math.max(...timestamps)).date : today);
    if(this.state.historyDate===today){this.enforceSession();return;}
    this.transaction(()=>{
      if(previous<today){
        // Keep inventory and its backing entry/exit records; never erase an open liability.
        const running=this.state.positions.filter(p=>p.trade_status!=='closed'||(p.closedAt&&session(p.closedAt).date>=today));
        const ids=new Set(running.map(p=>p.orderid)),entries=new Set(running.map(p=>p.entryOrderId));
        const retained=this.state.orders.filter(o=>session(o.createdAt).date>=today||entries.has(o.orderid)||ids.has(o.positionId));
        this.state.archivedCharges=(this.state.archivedCharges||0)+this.state.orders.filter(o=>!retained.includes(o)).reduce((sum,o)=>sum+o.fills.reduce((n,f)=>n+f.charges,0),0);
        this.state.orders=retained;this.state.positions=running;this.state.logs=this.state.logs.filter(l=>session(l.at).date>=today);
        // Preserve replay tombstones without displaying yesterday's proposal cards.
        for(const signal of Object.values(this.state.signals))if(Date.parse(signal.receivedAt)<Date.parse(today+'T00:00:00+05:30'))signal.archived=true;
        this.log('SESSION_HISTORY_CLEARED',{previous,today});
      }
      this.state.historyDate=today;
    });
    this.enforceSession();
  }
  enforceSession() {
    if(this.fault)return;
    const current=session(this.now());
    const due=row=>intraday(row)&&(session(row.createdAt).date<current.date||current.minute>=cutoff);
    const entries=this.state.orders.filter(o=>active(o)&&o.transactiontype==='BUY'&&(session(o.createdAt).date<current.date||due(o)));
    const positions=this.state.positions.filter(p=>p.trade_status==='running'&&due(p));
    if(!entries.length&&!positions.length)return;
    this.transaction(()=>{
      for(const o of entries){o.status='cancelled';o.reserved=0;}
      for(const p of positions){const exit=this.closeInternal(p.orderid);exit.exitReason='INTRADAY_1525';}
      this.log('INTRADAY_SQUARE_OFF',{positions:positions.length,cancelledEntries:entries.length});
    });
  }
  migrateTrailingDefaults() {
    if (this.state.trailingDefaultsVersion === 1) return;
    // Old paper orders silently enabled 50% trailing. Retain explicit entry
    // targets and subsequent operator selections; never rewrite closed history.
    const explicitEntries = new Set(Object.values(this.state.keys).filter(key => {
      try { return JSON.parse(key.fingerprint)[7] != null; } catch { return false; }
    }).map(key=>key.orderid));
    const manualPositions = new Set(this.state.logs.filter(log=>log.event==='RISK_CHANGED' && Object.hasOwn(log.patch || {},'target')).map(log=>log.positionId));
    for (const order of this.state.orders) {
      if (active(order) && order.target===50 && !explicitEntries.has(order.orderid)) order.target=null;
    }
    for (const position of this.state.positions) {
      if (position.trade_status!=='closed' && position.target===50 && !explicitEntries.has(position.entryOrderId) && !manualPositions.has(position.orderid)) position.target=null;
    }
    this.state.trailingDefaultsVersion=1;
    this.state.revision++;
    this.log('TRAILING_DEFAULT_MIGRATED',{reason:'Percentage trailing requires an explicit selection, matching live trading'});
    this.storage.write(this.state);
  }
  validate() {
    const s = this.state;
    if (s.version !== 1 || s.execution_mode !== 'PAPER' || !Array.isArray(s.orders) || !Array.isArray(s.positions) || !s.keys || !s.signals || !Array.isArray(s.logs) || !Number.isFinite(s.cash) || s.cash < 0) throw new Error('Invalid paper snapshot');
    s.settings = settings(s.settings);
    const ids = new Set();
    for (const row of [...s.orders, ...s.positions]) {
      const id = row.orderid;
      if (row.execution_mode !== 'PAPER' || !String(id).startsWith('PAPER-') || ids.has(id) || !Number.isSafeInteger(row.quantity) || row.quantity < 0) throw new Error('Invalid paper identity or quantity');
      ids.add(id);
    }
    for (const o of s.orders) {
      if (!['BUY','SELL'].includes(o.transactiontype) || !['pending','partial','complete','cancelled','rejected'].includes(o.status) ||
          !['NSE','BSE','NFO','BFO'].includes(o.exchange) || !o.symboltoken || !o.tradingsymbol || !Number.isSafeInteger(o.lotSize) || o.lotSize <= 0 || !(o.tickSize > 0) ||
          !Number.isSafeInteger(o.filled) || o.filled < 0 || o.filled > o.quantity || !Array.isArray(o.fills) ||
          o.fills.some(f => !Number.isSafeInteger(f.quantity) || f.quantity <= 0 || !(f.price > 0) || !Number.isFinite(f.charges) || f.charges < 0) ||
          o.fills.reduce((sum,f) => sum+f.quantity,0) !== o.filled || !Number.isFinite(o.reserved) || o.reserved < 0) throw new Error('Invalid paper order ledger');
    }
    for (const p of s.positions) {
      if (!['running','closing','closed'].includes(p.trade_status) || !(p.buy_price > 0) || !Number.isFinite(p.charges) ||
          !s.orders.some(o => o.orderid === p.entryOrderId && o.transactiontype === 'BUY') ||
          (p.trade_status === 'closed' ? p.quantity !== 0 : p.quantity <= 0)) throw new Error('Invalid paper position ledger');
    }
  }
  log(event, details = {}) { this.state.logs.push({ at: this.now(), event, ...details }); }
  transaction(fn) {
    if (this.fault) throw new Error(`Paper engine halted: ${this.fault}`);
    const before = structuredClone(this.state);
    try {
      const result = fn(); this.state.revision++;
      try { this.storage.write(this.state); } catch (error) { this.fault = error.message; throw error; }
      try { this.onChange(); } catch (_) { /* Delivery is recoverable from snapshot. */ }
      return structuredClone(result ?? null);
    } catch (error) {
      this.state = before;
      // Storage errors halt further execution; validation errors remain retryable.
      if (error.code) this.fault = error.message;
      throw error;
    }
  }
  position(id) { const p = this.state.positions.find(row => row.orderid === id); if (!p) throw new Error('Paper position not found'); return p; }
  quoteKey(c) { return `${c.exchange}:${c.symboltoken}`; }
  quote(c) {
    const q = this.quotes.get(this.quoteKey(c));
    if (!q || q.at > this.now() + 1000 || (!this.state.settings.exactLtpSimulation && (!this.connected || this.now() - q.at > this.state.settings.maxAgeMs))) throw new Error('Fresh connected market data required');
    return q;
  }
  setConnected(connected) { this.connected = Boolean(connected); if (!connected && !this.state.settings.exactLtpSimulation) this.quotes.clear(); }
  charges(side, value, venue = "NFO") {
    const flat = value > 0 ? this.state.settings.flatChargePerOrder : 0;
    return { flat, total: flat };
  }

  reserve(o, q = this.quote(o)) {
    const s = this.state.settings;
    const base = ['LIMIT','STOPLOSS_LIMIT'].includes(o.ordertype) ? o.price : s.exactLtpSimulation ? q.price : q.ask * (1 + s.slippageBps / 10000);
    const value = (o.quantity - o.filled) * base;
    return value + (o.filled > 0 ? 0 : (o.chargePerOrder ?? this.state.settings.flatChargePerOrder));
  }
  reserved(exclude) { return this.state.orders.filter(o => active(o) && o.transactiontype === 'BUY' && o.orderid !== exclude).reduce((sum,o) => sum + o.reserved, 0); }
  place(input) {
    if (input.execution_mode !== 'PAPER') throw new Error('PAPER mode required');
    const key = input.clientOrderId;
    if (typeof key !== 'string' || key.length < 8 || key.length > 160) throw new Error('Unique clientOrderId required');
    const fingerprint = JSON.stringify([input.contract, input.ordertype, input.lots, input.price, input.triggerprice, input.stoploss, input.take_profit, input.target, input.transactiontype, input.positionId, input.producttype || this.state.settings.defaultProductType]);
    if (this.state.keys[key]) {
      const prior = this.state.keys[key]; if (prior.fingerprint !== fingerprint) throw new Error('Idempotency key reused with different input');
      const existing = this.state.orders.find(o => o.orderid === prior.orderid);
      if (!existing) throw new Error("Order key belongs to reset history; submit a new intent");
      return structuredClone(existing);
    }
    const placed = this.transaction(() => {
      if (input.transactiontype === 'SELL') { const order = this.closeInternal(input.positionId); if (order) this.state.keys[key] = { orderid: order.orderid, fingerprint }; return order; }
      if (input.transactiontype && input.transactiontype !== 'BUY') throw new Error('Only long option entries supported');
      if (!this.state.settings.enabled) throw new Error('Paper entries disabled');
      const producttype=input.producttype || this.state.settings.defaultProductType;
      if(!['INTRADAY','CARRYFORWARD'].includes(producttype))throw new Error('Invalid paper product');
      if(producttype==='INTRADAY' && session(this.now()).minute>=cutoff)throw new Error('Intraday entries close at 3:25 PM IST; choose carry-forward');
      const c = input.contract;
      if (!c || !['NSE','BSE','NFO','BFO'].includes(c.exchange) || !c.symboltoken || !c.tradingsymbol || !Number.isSafeInteger(c.lotSize) || c.lotSize <= 0 || !(c.tickSize > 0)) throw new Error('Verified paper instrument required');
      const lots = input.lots ?? this.state.settings.defaultLots;
      if (!Number.isSafeInteger(lots) || lots < 1 || lots > 1000 || !Number.isSafeInteger(lots * c.lotSize)) throw new Error('Invalid lots');
      const type = input.ordertype || 'MARKET';
      if (!['MARKET','LIMIT','STOPLOSS_LIMIT','STOPLOSS_MARKET'].includes(type)) throw new Error('Unsupported paper order type');
      const price = Number(input.price || 0), triggerprice = Number(input.triggerprice || 0);
      if ((type.includes('LIMIT') && !(price > 0)) || (type.startsWith('STOPLOSS') && !(triggerprice > 0)) || !Number.isFinite(price) || !Number.isFinite(triggerprice)) throw new Error('Invalid price or trigger');
      for (const v of [price, triggerprice]) if (v && Math.abs(v / c.tickSize - Math.round(v / c.tickSize)) > 1e-6) throw new Error('Price must match contract tick size');
      const stop = input.stoploss ?? this.state.settings.stopLoss;
      if (!Number.isFinite(stop) || stop < 0 || (input.take_profit != null && !Number.isFinite(input.take_profit)) || (input.target != null && (!Number.isFinite(input.target) || input.target <= 0 || input.target > 100))) throw new Error('Invalid risk settings');
      const q = this.quote(c);
      const order = { ...c, execution_mode: 'PAPER', orderid: `PAPER-O-${crypto.randomUUID()}`, producttype, transactiontype: 'BUY', chargePerOrder:this.state.settings.flatChargePerOrder, ordertype: type, lots, quantity: lots * c.lotSize, price, triggerprice,
        stop_loss: stop, take_profit: input.take_profit ?? null, target: input.target ?? null, first_peak_autoclose: true,
        filled: 0, status: 'pending', triggered: false, createdAt: this.now(), eligibleAt: this.now() + this.state.settings.latencyMs, source: input.source || 'MANUAL', signalId: input.signalId || null, fills: [], reserved: 0 };
      order.reserved = this.reserve(order, q);
      if (order.reserved > this.state.cash - this.reserved()) throw new Error('Insufficient paper capital');
      this.state.orders.push(order); this.state.keys[key] = { orderid: order.orderid, fingerprint };
      this.log('ORDER_PLACED', { orderid: order.orderid, source: order.source, contract: c, ordertype: type, quantity: order.quantity, price, triggerprice, stopLoss: stop }); return order;
    });
    return this.settleAtLtp(placed);
  }
  modify(id, input) {
    return this.transaction(() => {
      if (input.execution_mode !== 'PAPER') throw new Error('PAPER mode required');
      if (Object.keys(input).some(k => !['execution_mode','orderid','price','triggerprice'].includes(k))) throw new Error('Only pending order prices may be modified');
      const o = this.state.orders.find(row => row.orderid === id);
      if (!o || !active(o) || o.transactiontype !== 'BUY') throw new Error('Pending paper entry required');
      this.quote(o);
      for (const key of ['price','triggerprice']) if (input[key] !== undefined) {
        const v = input[key]; if (!Number.isFinite(v) || v <= 0 || Math.abs(v / o.tickSize - Math.round(v / o.tickSize)) > 1e-6) throw new Error('Invalid tick price'); o[key] = v;
      }
      o.eligibleAt = this.now() + this.state.settings.latencyMs;
      o.reserved = this.reserve(o); if (o.reserved > this.state.cash - this.reserved(id)) throw new Error('Insufficient paper capital');
      this.log('ORDER_MODIFIED', { orderid: id, price: o.price, triggerprice: o.triggerprice, eligibleAt: o.eligibleAt }); return o;
    });
  }
  cancel(id) { return this.transaction(() => { const o = this.state.orders.find(row => row.orderid === id); if (!o || !active(o) || o.transactiontype !== 'BUY') throw new Error('Only pending paper entries can be cancelled'); o.status = 'cancelled'; o.reserved = 0; this.log('ORDER_CANCELLED', { orderid: id }); return o; }); }
  positionSell(id, input = {}) {
    const result = this.transaction(() => {
      const p = this.position(id);
      if (p.trade_status !== 'running') throw new Error('Running paper position required');
      const existing = this.state.orders.find(o => o.positionId === id && o.transactiontype === 'SELL' && active(o));
      if (existing?.filled) throw new Error('Partially filled exit cannot be changed; use market close');
      if (input.action === 'cancel') {
        if (!existing) throw new Error('No active paper sell order');
        existing.status = 'cancelled'; this.log('EXIT_CANCELLED', { orderid:existing.orderid, positionId:id }); return existing;
      }
      if (!['place','modify'].includes(input.action)) throw new Error('Unsupported paper sell action');
      if ((input.action === 'modify') !== Boolean(existing)) throw new Error(existing ? 'Active paper sell order already exists' : 'No active paper sell order');
      const price = Number(input.price), q = this.quote(p);
      if (!(price > 0) || !Number.isFinite(price) || Math.abs(price / p.tickSize - Math.round(price / p.tickSize)) > 1e-6) throw new Error('Sell price must be positive and match contract tick size');
      const target = price > q.price;
      const limit = target ? price : Number((price - p.tickSize).toFixed(8));
      if (!(limit > 0)) throw new Error('Sell stop price must exceed one tick');
      // Reuse the isolated exit ledger and freeze any unfinished entry remainder.
      const o = existing || this.closeInternal(id);
      Object.assign(o, { ordertype:target?'LIMIT':'STOPLOSS_LIMIT', price:limit, triggerprice:target?0:price, triggered:false, eligibleAt:this.now()+this.state.settings.latencyMs });
      p.trade_status = 'running';
      this.log(existing?'EXIT_MODIFIED':'EXIT_PLACED', { orderid:o.orderid, positionId:id, price:o.price, triggerprice:o.triggerprice, ordertype:o.ordertype });
      return o;
    });
    return input.action === 'cancel' ? result : this.settleAtLtp(result);
  }
  closeInternal(id) {
    const p = this.position(id);
    if (p.trade_status === 'closed') return null;
    const existing = this.state.orders.find(o => o.positionId === id && o.transactiontype === 'SELL' && active(o)); if (existing) {
      if (existing.ordertype === 'MARKET') return existing;
      existing.status = 'cancelled';
      this.log('EXIT_REPLACED_BY_MARKET', { orderid:existing.orderid, positionId:id });
    }
    // Freeze/cancel any remainder so a partial entry cannot add new exposure.
    const entry = this.state.orders.find(o => o.orderid === p.entryOrderId);
    if (entry && active(entry)) { entry.status = 'cancelled'; entry.reserved = 0; }
    const o = { execution_mode: 'PAPER', orderid: `PAPER-O-${crypto.randomUUID()}`, positionId: id, ...Object.fromEntries(['symboltoken','tradingsymbol','exchange','lotSize','tickSize','instrumenttype','assetClass','underlying','expiry','producttype'].map(k => [k,p[k]])), transactiontype: 'SELL', chargePerOrder:this.state.settings.flatChargePerOrder, ordertype: 'MARKET', quantity: p.quantity, filled: 0, status: 'pending', createdAt: this.now(), eligibleAt: this.now() + this.state.settings.latencyMs, fills: [], reserved: 0 };
    this.state.orders.push(o); p.trade_status = 'closing';
    this.log('EXIT_REQUESTED', { orderid: o.orderid, positionId: id }); return o;
  }
  settleAtLtp(order) {
    if (!order || !this.state.settings.exactLtpSimulation) return order;
    const q = this.quotes.get(this.quoteKey(order));
    if (q && q.at <= this.now() + 1000) this.onTick(q, order.orderid);
    return structuredClone(this.state.orders.find(o => o.orderid === order.orderid));
  }
  close(id) { return this.settleAtLtp(this.transaction(() => this.closeInternal(id))); }
  clearAutomaticProfitFloor(p) {
    const entry = this.state.orders.find(o => o.orderid === p.entryOrderId);
    if (p.first_peak_autoclose === false && p.take_profit === 950 && !p.take_profit_manual && entry?.take_profit !== 950 && !this.state.logs.some(l => l.event === 'RISK_CHANGED' && l.positionId === p.orderid && l.patch?.take_profit === 950)) {
      p.take_profit = entry?.take_profit ?? null;
    }
  }
  risk(id, patch) { return this.transaction(() => {
    const p = this.position(id); if (p.trade_status !== 'running') throw new Error('Running paper position required');
    for (const [key, value] of Object.entries(patch)) {
      if (key === 'first_peak_autoclose') { if (typeof value !== 'boolean') throw new Error('Boolean required'); }
      else if (!['stop_loss','take_profit','target'].includes(key) || (value !== null && (!Number.isFinite(value) || value < 0 || (key === 'target' && (value <= 0 || value > 100))))) throw new Error('Invalid risk setting');
      if (key === 'stop_loss' && value === null) throw new Error('Stop-loss required');
      p[key] = value; if (key === 'take_profit') p.take_profit_manual = true; if (key === 'stop_loss') p.stop_loss_manual = true;
    }
    this.clearAutomaticProfitFloor(p);
    this.log('RISK_CHANGED', { positionId: id, patch }); return p;
  }); }
  onTick(q, simulatedOrderId = null) {
    this.enforceSession();
    const simulation = simulatedOrderId != null && this.state.settings.exactLtpSimulation;
    if ((!simulation && !this.connected) || !Number.isFinite(q.price) || q.price <= 0 || !Number.isFinite(q.at) || (!simulation && this.now() - q.at > this.state.settings.maxAgeMs) || q.at > this.now() + 1000) return;
    const key = this.quoteKey(q), old = this.quotes.get(key);
    if (!simulation && old && (q.at < old.at || (q.at === old.at && Number(q.sequence) <= Number(old.sequence)))) return;
    const spread = q.price * this.state.settings.spreadBps / 20000;
    const quote = { ...q, bid: q.bid > 0 ? q.bid : Math.max(q.tickSize || 0.05, q.price - spread), ask: q.ask > 0 ? q.ask : q.price + spread };
    if (quote.ask < quote.bid) return;
    if (!simulation) this.quotes.set(key, quote);
    if (!this.state.orders.some(o => active(o) && this.quoteKey(o) === key) && !this.state.positions.some(p => p.trade_status !== 'closed' && this.quoteKey(p) === key)) return;
    return this.transaction(() => {
      // Shared visible liquidity budget across all virtual orders on this tick.
      const available = { BUY: Number.isFinite(q.askQty) ? Math.max(0,q.askQty) : null, SELL: Number.isFinite(q.bidQty) ? Math.max(0,q.bidQty) : null };
      for (const o of this.state.orders.filter(o => active(o) && this.quoteKey(o) === key && (!simulation || o.orderid === simulatedOrderId))) {
        if (!this.state.settings.exactLtpSimulation && (this.now() < o.eligibleAt || quote.at < o.eligibleAt)) continue;
        if (o.transactiontype === 'BUY' && !this.state.settings.enabled) continue;
        if (o.ordertype.startsWith('STOPLOSS') && !o.triggered) {
          if (o.transactiontype === 'SELL' ? quote.price > o.triggerprice : quote.price < o.triggerprice) continue;
          o.triggered = true; this.log('TRIGGERED', { orderid: o.orderid });
        }
        const side = o.transactiontype;
        let price = this.state.settings.exactLtpSimulation ? quote.price : (side === 'BUY' ? quote.ask : quote.bid) * (1 + (side === 'BUY' ? 1 : -1) * this.state.settings.slippageBps / 10000);
        if (!this.state.settings.exactLtpSimulation) price = Number(((side === 'BUY' ? Math.ceil : Math.floor)(price / o.tickSize - (side === 'BUY' ? 1e-8 : -1e-8)) * o.tickSize).toFixed(8));
        if (!(price > 0) || (o.ordertype.includes('LIMIT') && (side === 'SELL' ? price < o.price : price > o.price))) continue;
        let qty = this.state.settings.exactLtpSimulation ? o.quantity - o.filled : Math.min(o.quantity - o.filled, available[side] ?? o.lotSize * this.state.settings.fallbackLotsPerTick);
        // Derivatives fills remain whole lots, even with shallow displayed depth.
        qty = Math.floor(qty / o.lotSize) * o.lotSize; if (qty <= 0) continue;
        if (side === 'BUY') {
          while (qty > 0 && price * qty + (o.filled > 0 ? 0 : (o.chargePerOrder ?? this.state.settings.flatChargePerOrder)) > this.state.cash - this.reserved(o.orderid)) qty -= o.lotSize;
          if (!qty) { o.status = 'rejected'; o.reserved = 0; o.error = 'Insufficient capital at fill price'; this.log('FILL_REJECTED', { orderid: o.orderid }); continue; }
        }
        if (available[side] != null) available[side] -= qty;
        // Charge once on the first fill, including orders filled over multiple ticks.
        const fee = o.filled === 0 ? (o.chargePerOrder ?? this.state.settings.flatChargePerOrder) : 0;
        const cachedQuote = !this.connected || this.now() - quote.at > this.state.settings.maxAgeMs;
        o.fills.push({ quoteAt:quote.at, priceSource:cachedQuote?'CACHED_LTP':this.state.settings.exactLtpSimulation?'LTP':'SIMULATED_DEPTH', at: this.now(), price, quantity: qty, charges: fee, estimated: !(q.bid > 0 && q.ask > 0), chargeBreakdown: { flat: fee, total: fee } });
        o.filled += qty; o.status = o.filled === o.quantity ? 'complete' : 'partial';
        if (side === 'BUY') {
          this.state.cash -= price * qty + fee;
          let p = this.state.positions.find(p => p.entryOrderId === o.orderid);
          if (!p) { p = { ...Object.fromEntries(['symboltoken','tradingsymbol','exchange','lotSize','tickSize','instrumenttype','assetClass','underlying','expiry','producttype','stop_loss','take_profit','target','first_peak_autoclose'].map(k => [k,o[k]])), execution_mode: 'PAPER', orderid: `PAPER-P-${crypto.randomUUID()}`, entryOrderId: o.orderid, quantity: 0, buy_price: 0, highest_profit: 0, profit_loss: 0, realized_profit_loss: 0, charges: 0, entryCharges: 0, trade_status: 'running', createdAt: this.now() }; this.state.positions.push(p); }
          p.buy_price = (p.buy_price * p.quantity + price * qty) / (p.quantity + qty); p.quantity += qty; p.charges += fee; p.entryCharges += fee;
          o.reserved = active(o) ? this.reserve(o,quote) : 0;
        } else {
          const p = this.position(o.positionId); p.trade_status = 'closing'; this.state.cash += price * qty - fee;
          p.realized_profit_loss += (price - p.buy_price) * qty; p.charges += fee; p.quantity -= qty;
          if (p.quantity === 0) { p.trade_status = 'closed'; p.closedAt = this.now(); p.profit_loss = round(p.realized_profit_loss); }
        }
        this.log('FILL', { quoteAt:quote.at, priceSource:cachedQuote?'CACHED_LTP':this.state.settings.exactLtpSimulation?'LTP':'SIMULATED_DEPTH', orderid: o.orderid, side, price, quantity: qty, charges: fee, estimatedPrice: !(q.bid > 0 && q.ask > 0), estimatedLiquidity: available[side] == null });
      }
      for (const p of this.state.positions.filter(p => p.trade_status !== 'closed' && this.quoteKey(p) === key)) {
        p.last_traded_price = quote.price; p.profit_loss = round(p.realized_profit_loss + (quote.price - p.buy_price) * p.quantity);
        p.highest_profit = Math.max(p.highest_profit, p.profit_loss);
        if (!simulation && p.trade_status === 'running') { this.clearAutomaticProfitFloor(p); this.strategy.manageRunningTrade(p, p.symboltoken); }
      }
    });
  }
  configure(patch) { return this.transaction(() => {
    if (Object.hasOwn(patch,'capital') && patch.capital !== this.state.settings.capital) throw new Error('Use confirmed reset to change capital');
    this.state.settings = settings(patch,this.state.settings);
    if (patch.enabled === false) for (const o of this.state.orders.filter(o => active(o) && o.transactiontype === 'BUY')) { o.status = 'cancelled'; o.reserved = 0; }
    this.log('SETTINGS_CHANGED', { patch }); return this.state.settings;
  }); }
  clearHistory() {
    return this.transaction(()=>{
      const positions=this.state.positions.filter(p=>p.trade_status!=='closed');
      const positionIds=new Set(positions.map(p=>p.orderid)),entryIds=new Set(positions.map(p=>p.entryOrderId));
      const orders=this.state.orders.filter(o=>active(o)||entryIds.has(o.orderid)||positionIds.has(o.positionId));
      const kept=new Set(orders.map(o=>o.orderid));
      const removed=this.state.orders.filter(o=>!kept.has(o.orderid));
      this.state.archivedCharges=(this.state.archivedCharges||0)+removed.reduce((sum,o)=>sum+o.fills.reduce((n,f)=>n+f.charges,0),0);
      this.state.positions=positions;this.state.orders=orders;
      for(const signal of Object.values(this.state.signals))if(signal.orderid&&!kept.has(signal.orderid))signal.archived=true;
      this.state.logs=[];this.log('HISTORY_CLEARED',{removedOrders:removed.length});
      return {removedOrders:removed.length};
    });
  }
  reset(capital, confirmation) {
    if (confirmation !== 'RESET PAPER TRADING') throw new Error('Type RESET PAPER TRADING to confirm');
    if (this.state.positions.some(p => p.trade_status !== 'closed') || this.state.orders.some(active)) throw new Error('Close positions and cancel pending orders before resetting');
    if (!Number.isFinite(capital) || capital <= 0 || capital > 1e9) throw new Error('Invalid virtual capital');
    return this.transaction(() => {
      this.state.archivedCharges=0; this.state.settings.capital = capital; this.state.cash = capital; this.state.orders = []; this.state.positions = []; this.state.cooldownUntil = 0;
      this.state.signals = Object.fromEntries(Object.values(this.state.signals).map(signal => [signal.id, {
        id: signal.id, execution_mode: 'PAPER', orderid: signal.orderid || null, invalidated: true, archived: true,
      }]));
      // Retain idempotency keys and signal tombstones across resets: replay must
      // never re-execute an already processed Telegram call.
      this.log('CONFIRMED_RESET', { capital });
    });
  }
  snapshot() {
    const s = structuredClone(this.state);
    const marketValue = s.positions.filter(p => p.trade_status !== 'closed').reduce((sum,p) => sum + p.quantity * (p.last_traded_price || p.buy_price),0);
    const equity = s.cash + marketValue;
    return { execution_mode: 'PAPER', revision: s.revision, settings: s.settings, orders: s.orders, positions: s.positions,
      quotes: [...this.quotes.values()].map(q=>({...q,stale:!this.connected||this.now()-q.at>s.settings.maxAgeMs})), signals: Object.values(s.signals).filter(signal => !signal.archived && !signal.deleted).map(signal => {
        const order = s.orders.find(o => o.orderid === signal.orderid);
        return { ...signal, status: signal.invalidated ? 'INVALIDATED' : order ? ({complete:'FILLED',partial:'PARTIALLY_FILLED',cancelled:'CANCELLED',rejected:'REJECTED',pending:'SUBMITTED'}[order.status] || signal.status) : signal.status };
      }), logs: s.logs.slice(-200), health: { connected: this.connected, fault: this.fault },
      account: { capital: s.settings.capital, cash: round(s.cash), reserved: round(this.reserved()), available: round(s.cash-this.reserved()), equity: round(equity), pnl: round(equity-s.settings.capital), charges: round((s.archivedCharges||0)+s.orders.reduce((sum,o) => sum + o.fills.reduce((v,f) => v+f.charges,0),0)) } };
  }
}
module.exports = { PaperEngine, defaults, settings, active };
