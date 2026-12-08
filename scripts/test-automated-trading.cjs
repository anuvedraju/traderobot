const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), vm = require('node:vm');
const { SignalStore } = require('../src/liveTrading/telegram/signalStore');
const { SignalManager } = require('../src/liveTrading/telegram/signalManager');
const { AutomatedTrading } = require('../src/liveTrading/automation/automatedTrading');
const { decideEntry } = require('../src/common/automation/entryDecision');
const { validateSettings } = require('../src/liveTrading/telegram/signalValidator');
const { parseSignal } = require('../src/common/telegram/signalParser');
const expiry = '2099-12-01';
function fixture(options = {}) {
  const store = new SignalStore(':memory:');
  store.saveSettings({ ...store.settings(), enabled: true, autoTradingEnabled: options.enabled ?? true,
    telegramChannelIds: ['-100123'], niftyExpiry: expiry, sensexExpiry: expiry, ...options.settings });
  let counter = 0, quoteCalls = 0, brokerCalls = 0, live = [], book = [], cancels = [], ltp = options.ltp ?? 150;
  const api = { getOrderBook: async () => ({ status: true, data: book }), cancelOrder: async ({ orderid }) => {
    cancels.push(orderid); book.find(row => row.orderid === orderid).status = 'cancelled'; return { status: true };
  }, placeOrder: async order => {
    brokerCalls++;
    if (options.timeout) throw new Error('timeout');
    if (options.reject) return { status: false, message: 'Broker rejected' };
    const row = { ...order, orderid: `broker-${brokerCalls}`, status: 'open', filledshares: '0' };
    book.push(row); return { status: true, data: { orderid: row.orderid } };
  } };
  const resolver = { resolve: async parsed => ({ tradingsymbol: `${parsed.underlying}${parsed.strike}${parsed.optionType}`,
    symboltoken: String(parsed.strike), exchange: parsed.underlying === 'SENSEX' ? 'BFO' : 'NFO', expiry, lotSize: 25, tickSize: 0.05 }),
    expiries: async () => ({ NIFTY: [expiry], BANKNIFTY: [expiry], SENSEX: [expiry] }) };
  const manager = new SignalManager({ store, resolver, listener: { start: async (_channels,_message,_invalidation,status) => status?.('Connected'), stop: async () => {} }, getTrades: () => live });
  manager.connection = 'Connected';
  const moduleStub = { exports: {} };
  const mocks = { '../services/sellQuantity': {}, '../data/trades': { getTrades: () => live, addTrade: row => live.push(row) },
    '../../common/controllers/authorizationController': { getSmartApi: () => api } };
  vm.runInNewContext(fs.readFileSync(require('node:path').join(__dirname, '../src/liveTrading/controllers/orderController.js'), 'utf8'), {
    module: moduleStub, exports: moduleStub.exports, require: name => mocks[name], console: { log() {}, error() {} },
  });
  let health = { ready: true }, quoted;
  const automation = new AutomatedTrading({ manager, getApi: () => api, health: () => health,
    quote: async signal => { quoteCalls++; quoted = signal; return options.quote ? options.quote(signal) : { price: ltp, at: new Date().toISOString() }; },
    submit: async (body, executionContext) => {
      let code = 200, payload;
      const response = { status(value) { code = value; return response; }, json(value) { payload = value; } };
      await moduleStub.exports.placeOrder({ body, executionContext }, response);
      return { code, payload };
    } });
  automation.reconciled = true; manager.automation = automation;
  return { store, manager, automation, api, resolver, live, book, cancels,
    calls: () => brokerCalls, quotes: () => quoteCalls, quoted: () => quoted,
    setPrice: value => { ltp = value; }, setHealth: value => { health = value; },
    receive: (extra = {}) => manager.receive({ telegramChatId: '-100123', telegramMessageId: String(++counter),
      rawMessage: `BUY NIFTY ${24500 + counter * 50} CE ABOVE 150`, receivedAt: new Date().toISOString(), ...extra }),
    close: () => store.close('') };
}
const response = () => ({ status() { return this; }, json() {} });
for (const [price, type] of [[145,'STOPLOSS_LIMIT'], [150,'STOPLOSS_LIMIT'], [151,'MARKET'], [152,'MARKET'], [153,null], [160,null]]) {
  test(`ABOVE entry 150, tolerance 2, LTP ${price}`, async () => {
    const f = fixture({ ltp: price }); try {
      const s = await f.receive(); await f.automation.queue;
      assert.equal(f.quotes(), 1); assert.equal(f.calls(), type ? 1 : 0);
      if (type) { assert.equal(f.book[0].ordertype, type); assert.equal(f.store.get(s.id).status, 'ORDER_SUBMITTED'); assert.equal(f.live[0].execution_source, 'TELEGRAM_AUTO'); }
      else assert.equal(f.store.get(s.id).automation.decision, 'PRICE_EXCEEDED');
    } finally { f.close(); }
  });
}
for (const [price, type] of [[395,'STOPLOSS_LIMIT'], [400,'MARKET'], [405,'MARKET'], [410,'MARKET'], [411,'LIMIT'], [420,'LIMIT']]) {
  test(`RANGE 400–410, LTP ${price}, no ABOVE tolerance`, async () => {
    const f = fixture({ ltp: price, settings: { maxLateEntryPoints: 0 } }); try {
      await f.receive({ rawMessage: 'BUY SENSEX 82300 PE BETWEEN 400–410' }); await f.automation.queue;
      assert.equal(f.calls(), 1); assert.equal(f.book[0].ordertype, type);
      if (type !== 'MARKET') assert.equal(f.book[0].price, 410);
      if (price === 395) assert.equal(f.book[0].triggerprice, 400);
    } finally { f.close(); }
  });
}
test('disabled default keeps manual approval and ordinary manual controller independent', async () => {
  const f = fixture({ enabled: false }); try {
    const s = await f.receive(); await f.automation.queue;
    assert.equal(s.status, 'PENDING_APPROVAL'); assert.equal(f.calls(), 0); assert.equal(f.quotes(), 0);
    const request = { body: s.orderProposal.order, get: key => key === 'x-telegram-signal-id' ? s.id : s.orderProposal.id };
    await f.manager.placeBuy(request, response(), async (req, res) => { assert.equal(req.executionContext.source, 'TELEGRAM_APPROVED'); res.status(200).json({ data: { orderid: 'manual-approved' } }); });
    assert.equal(f.store.get(s.id).status, 'ORDER_SUBMITTED');
    const freshStore = new SignalStore(':memory:'); assert.equal(freshStore.settings().autoTradingEnabled, false); freshStore.close('');
  } finally { f.close(); }
});
test('duplicate messages and competing manual approval share the durable claim', async () => {
  const f = fixture(); try {
    const s = await f.receive();
    assert.equal(await f.receive({ telegramMessageId: s.telegramMessageId }), null);
    const req = { body: s.orderProposal.order, get: key => key === 'x-telegram-signal-id' ? s.id : s.orderProposal.id };
    await assert.rejects(f.manager.placeBuy(req, response(), () => assert.fail('must not call broker')));
    await Promise.all([f.automation.enqueue(s.id), f.automation.enqueue(s.id)]);
    assert.equal(f.calls(), 1);
  } finally { f.close(); }
});
test('disable during quote prevents broker call; remains independent of submitted management', async () => {
  let resolve;
  const f = fixture({ quote: () => new Promise(done => { resolve = done; }) }); try {
    const s = await f.receive(); for(let i=0;i<30&&!resolve;i++) await Promise.resolve(); assert.ok(resolve, "quote must be reached");
    await f.manager.updateSettings({ autoTradingEnabled: false });
    resolve({ price: 150, at: new Date().toISOString() }); await f.automation.queue;
    assert.equal(f.calls(), 0); assert.equal(f.store.settings().autoTradingEnabled, false);
    assert.match(f.store.get(s.id).automation.reason, /disabled/);
    assert.equal(f.manager.connection, 'Connected');
  } finally { f.close(); }
});
test('configured lots, stop and original expiry are passed to existing trade management', async () => {
  const f = fixture({ settings: { instrumentLots: { NIFTY: 3, BANKNIFTY: 2, SENSEX: 4 }, defaultStopLossAmount: 450 } }); try {
    const signal = await f.receive(); await f.automation.queue;
    assert.equal(f.store.get(signal.id).quantity, 75);
    assert.equal(f.book[0].quantity, 75); assert.equal(f.live[0].stop_loss, 450); assert.equal(f.quoted().expirySnapshot, expiry);
  } finally { f.close(); }
});
for (const quote of [null, { price: NaN, at: new Date().toISOString() }, { price: 151, at: new Date(Date.now()-3000).toISOString() }]) {
  test(`invalid/stale quote ${JSON.stringify(quote)} blocks unattended entries`, async () => {
    const f = fixture({ quote: async () => quote }); try { await f.receive(); await f.automation.queue; assert.equal(f.calls(), 0); } finally { f.close(); }
  });
}
test('signal expiry during async preparation and disconnected broker/Telegram fail closed', async () => {
  for (const mode of ['expired', 'broker', 'telegram']) {
    const f = fixture(); try {
      if (mode === 'broker') f.setHealth({ ready: false, reason: 'disconnected' });
      if (mode === 'telegram') f.manager.connection = 'Disconnected';
      if (mode === 'expired') f.resolver.resolve = async parsed => {
        const record = f.store.list()[0]; f.manager.change(record.id, [record.status], record.status, { receivedAt: new Date(Date.now()-65000).toISOString() });
        return { tradingsymbol: `${parsed.underlying}${parsed.strike}${parsed.optionType}`, symboltoken: String(parsed.strike), exchange: 'NFO', expiry, lotSize: 25, tickSize: 0.05 };
      };
      await f.receive(); await f.automation.queue; assert.equal(f.calls(), 0);
    } finally { f.close(); }
  }
});
for (const mode of ['timeout', 'reject']) test(`broker ${mode} recorded with no retry`, async () => {
  const f = fixture({ [mode]: true }); try {
    const s = await f.receive(); await f.automation.queue;
    assert.equal(f.store.get(s.id).status, mode === 'timeout' ? 'EXECUTION_UNKNOWN' : 'REJECTED');
    await f.automation.enqueue(s.id); assert.equal(f.calls(), 1);
  } finally { f.close(); }
});
test('cancel only owned unfilled auto entries; manual and protective sells remain untouched', async () => {
  const f = fixture({ settings: { cancelPreviousAutoOrders: true } }); try {
    await f.receive(); await f.automation.queue;
    f.book.push({ orderid: 'manual', transactiontype: 'BUY', ordertag: 'Traderobot', status: 'open' },
      { orderid: 'protective', transactiontype: 'SELL', ordertag: 'Traderobot', status: 'open' });
    await f.receive(); await f.automation.queue;
    assert.deepEqual(f.cancels, ['broker-1']); assert.equal(f.calls(), 2);
  } finally { f.close(); }
});
for (const mode of ['timeout', 'unconfirmed', 'partial', 'missing-fill', 'wrong-source']) test(`cancellation ${mode} blocks replacement`, async () => {
  const f = fixture({ settings: { cancelPreviousAutoOrders: true } }); try {
    await f.receive(); await f.automation.queue;
    if (mode === 'timeout') f.api.cancelOrder = async () => { throw new Error('Cancellation timeout'); };
    if (mode === 'unconfirmed') f.api.cancelOrder = async () => ({ status: true });
    if (mode === 'partial') f.book[0].filledshares = '5';
    if (mode === 'missing-fill') delete f.book[0].filledshares;
    if (mode === 'wrong-source') f.book[0].ordertag = 'Traderobot';
    await f.receive(); await f.automation.queue;
    assert.equal(f.calls(), 1);
  } finally { f.close(); }
});
test('cancel setting off leaves pending auto orders alone', async () => {
  const f = fixture(); try { await f.receive(); await f.automation.queue; await f.receive(); await f.automation.queue; assert.equal(f.calls(), 2); assert.equal(f.cancels.length, 0); } finally { f.close(); }
});
test('optional protected immediate entries use a tick-aligned limit at the maximum allowed price', async () => {
  const f = fixture({ ltp: 151, settings: { autoPriceProtection: true } }); try {
    await f.receive(); await f.automation.queue; assert.equal(f.book[0].ordertype, 'LIMIT'); assert.equal(f.book[0].price, 152);
  } finally { f.close(); }
});
test('persisted execution unknown is reconciled by exact unique tag, never re-submitted', async () => {
  const f = fixture({ timeout: true }); try {
    const s = await f.receive(); await f.automation.queue;
    f.book.push({ ...f.store.get(s.id).orderProposal.order, orderid: 'found', ordertag: f.store.get(s.id).executionTag, status: 'complete', filledshares: '25', averageprice: '151' });
    await f.automation.reconcile(); assert.equal(f.store.get(s.id).status, 'FILLED'); assert.equal(f.calls(), 1);
    assert.equal(f.store.get(s.id).executedQuantity, 25);
  } finally { f.close(); }
});
test('settings validations reject malformed controls and do not silently enable automation', () => {
  const f = fixture({ enabled: false }); try {
    for (const patch of [{ autoTradingEnabled: 'true' }, { maxLateEntryPoints: -1 }, { autoMaxSignalAgeSeconds: 0 },
      { instrumentLots: { NIFTY: 0 } }, { instrumentLots: { NIFTY: 1.5, BANKNIFTY: 1, SENSEX: 1 } }]) assert.throws(() => validateSettings(patch, f.store.settings()));
    assert.equal(validateSettings({ maxLateEntryPoints: 0 }, f.store.settings()).autoTradingEnabled, false);
    assert.equal(parseSignal('BUY SENSEX 82300 PE BETWEEN 400–410').status, 'PARSED');
  } finally { f.close(); }
});
test('an options save waiting on expiry lookup cannot undo an immediate disable', async () => {
  const f = fixture(); let finish; try {
    f.resolver.expiries = () => new Promise(resolve => { finish = resolve; });
    const saving = f.manager.updateSettings({ defaultLots: 2 });
    for(let i=0;i<30&&!finish;i++) await Promise.resolve(); assert.ok(finish, "expiry lookup must be reached");
    await f.manager.updateSettings({ autoTradingEnabled: false });
    finish({ NIFTY: [expiry], SENSEX: [expiry] }); await saving;
    assert.equal(f.store.settings().autoTradingEnabled, false);
  } finally { f.close(); }
});

test('Telegram edit/withdrawal during quote invalidates the claimed proposal before submission', async () => {
  for (const reason of ['edited', 'withdrawn']) {
    let release;
    const f = fixture({ quote: () => new Promise(resolve => { release = resolve; }) }); try {
      const s = await f.receive(); for(let i=0;i<30&&!release;i++) await Promise.resolve(); assert.ok(release);
      f.manager.invalidate(s.telegramChatId, [s.telegramMessageId], reason);
      release({ price: 151, at: new Date().toISOString() }); await f.automation.queue;
      assert.equal(f.calls(), 0); assert.equal(f.store.get(s.id).invalidated, true);
    } finally { f.close(); }
  }
});
test('a missing/ambiguous broker row blocks automated recovery without resubmission', async () => {
  const f = fixture(); try {
    const s = await f.receive(); await f.automation.queue;
    f.book.splice(0); await f.automation.reconcile(); assert.equal(f.automation.status().ready, false);
    assert.equal(f.calls(), 1); assert.equal(f.store.get(s.id).status, 'ORDER_SUBMITTED');
  } finally { f.close(); }
});
test('turning off automation preserves already-submitted trade lifecycle', async () => {
  const f = fixture(); try {
    const s = await f.receive(); await f.automation.queue;
    await f.manager.updateSettings({ autoTradingEnabled: false });
    f.live[0].trade_status = 'running'; await f.manager.tick();
    assert.equal(f.store.get(s.id).status, 'FILLED'); assert.equal(f.calls(), 1);
  } finally { f.close(); }
});
test('new configurations, persisted auto status and source dedup survive database reopening', async () => {
  const os = require('node:os'), path = require('node:path');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-persistence-')); let store;
  try {
    const file = path.join(directory, 'auto.sqlite'); store = new SignalStore(file);
    assert.equal(store.settings().autoTradingEnabled, false);
    store.saveSettings({ ...store.settings(), autoTradingEnabled: true });
    const message = { telegramChatId: '-100123', telegramMessageId: 'restart', rawMessage: 'BUY NIFTY 24500 CE ABOVE 150', receivedAt: new Date().toISOString() };
    const signal = store.create(message); store.transition(signal.id, ['RECEIVED'], 'PARSED');
    store.transition(signal.id, ['PARSED'], 'PENDING_APPROVAL'); store.transition(signal.id, ['PENDING_APPROVAL'], 'APPROVED', { executionSource: 'TELEGRAM_AUTO' });
    store.transition(signal.id, ['APPROVED'], 'ORDER_SUBMITTING'); store.close(''); store = new SignalStore(file);
    assert.equal(store.settings().autoTradingEnabled, true); assert.equal(store.create(message), null);
    const manager = new SignalManager({ store, resolver: {}, listener: { start: async()=>{}, stop: async()=>{} } });
    await manager.initialize(); assert.equal(store.get(signal.id).status, 'EXECUTION_UNKNOWN');
  } finally { store?.close(''); fs.rmSync(directory, { recursive: true, force: true }); }
});
test('concurrent reconciliation ignores unsubmitted claimed proposals', async () => {
  let release;
  const f = fixture({ quote: () => new Promise(resolve => { release = resolve; }) }); try {
    await f.receive(); for(let i=0;i<30&&!release;i++) await Promise.resolve(); assert.ok(release);
    await f.automation.reconcile();
    assert.equal(f.automation.status().ready, true);
    release({ price: 151, at: new Date().toISOString() }); await f.automation.queue;
    assert.equal(f.calls(), 1);
  } finally { f.close(); }
});
test('queued intentions cannot use removed sources or outdated expiry settings', async () => {
  for (const mode of ['expiry', 'source']) {
    let release;
    const f = fixture({ quote: () => new Promise(resolve => { release = resolve; }) }); try {
      await f.receive(); for(let i=0;i<30&&!release;i++) await Promise.resolve(); assert.ok(release);
      await f.receive();
      if (mode === 'expiry') {
        f.resolver.expiries = async () => ({ NIFTY: [expiry,'2099-12-08'], SENSEX: [expiry] });
        await f.manager.updateSettings({ niftyExpiry: '2099-12-08' });
      } else await f.manager.updateSettings({ telegramChannelIds: ['-100999'] });
      release({ price: 151, at: new Date().toISOString() }); await f.automation.queue;
      assert.equal(f.calls(), 0);
      assert.match(f.store.list()[0].automation.reason, mode==='expiry'?/expiry/:/source/);
    } finally { f.close(); }
  }
});
test('healthy periodic proposal reconciliation does not restart live recovery or interrupt readiness', async () => {
  const f = fixture(); let recoveries=0; try {
    f.automation.afterRecovery=async()=>{recoveries++;};
    await f.receive(); await f.automation.queue; await f.automation.reconcile();
    assert.equal(recoveries,0); assert.equal(f.automation.status().ready,true);
    f.setHealth({ready:false,reason:'Recovery pending'}); await f.automation.reconcile();
    assert.equal(recoveries,1);
  } finally { f.close(); }
});

for (const mode of ['missing','invalid','overfill','incomplete-complete']) test(`recovery blocks ${mode} fill quantities before adopting inventory`,async()=>{
 const f=fixture({timeout:true});let adopted=0;try{
  const s=await f.receive();await f.automation.queue;
  const row={...f.store.get(s.id).orderProposal.order,orderid:'uncertain',ordertag:f.store.get(s.id).executionTag,status:'open',filledshares:'0'};
  if(mode==='missing')delete row.filledshares;
  if(mode==='invalid')row.filledshares='NaN';
  if(mode==='overfill')row.filledshares='50';
  if(mode==='incomplete-complete'){row.status='complete';row.filledshares='0';}
  f.book.push(row);f.automation.adopt=async()=>{adopted++;};
  await f.automation.reconcile();
  assert.equal(f.automation.status().ready,false);assert.equal(adopted,0);
  assert.equal(f.store.get(s.id).status,'EXECUTION_UNKNOWN');assert.equal(f.calls(),1);
  row.status='complete';row.filledshares=String(row.quantity);
  await f.automation.reconcile();assert.equal(f.automation.status().ready,true);
  assert.equal(f.store.get(s.id).status,'FILLED');assert.equal(f.calls(),1);
 }finally{f.close();}
});

for(const committed of [false,true]) test(`unexpected submit exception ${committed?'after':'before'} durable commit cannot retry`,async()=>{
 const f=fixture();try{
  let submissions=0;
  f.automation.submit=async(body,context)=>{submissions++;if(committed)context.beforeSubmit();throw new Error('Unexpected transport failure');};
  const s=await f.receive();await f.automation.queue;
  const current=f.store.get(s.id);
  assert.equal(current.status,committed?'EXECUTION_UNKNOWN':'NEEDS_REVIEW');
  if(committed)assert.equal(current.automation.decision,'EXECUTION_UNKNOWN');
  await f.automation.enqueue(s.id);assert.equal(submissions,1);assert.equal(f.calls(),0);
 }finally{f.close();}
});
