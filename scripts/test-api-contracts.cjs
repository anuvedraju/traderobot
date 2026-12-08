const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
function load(file, mocks, globals = {}) {
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    module, exports: module.exports, require(name) {
      if(name.endsWith("/middleware/liveRequestGuard"))return require("../src/liveTrading/middleware/liveRequestGuard");
      if(name.endsWith("/execution/interface"))return require("../src/common/execution/interface");
      assert.ok(Object.hasOwn(mocks, name), `Unmocked dependency: ${name}`); return mocks[name];
    }, console: { log() {}, error() {} }, ...globals,
  });
  return module.exports;
}
function response() {
  return { code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
}
(async () => {
  const local = [
    { orderid: 'entry', order_source: 'Traderobot', currentOrder: [{ orderid: 42, order_source: 'Traderobot' }] },
    { orderid: 'external', order_source: 'angelone' },
  ];
  const broker = [
    { orderid: 'entry', status: 'pending', price: '12.35' },
    { orderid: '42', status: 'complete', filledshares: '2' },
    { orderid: 'external', status: 'cancelled' },
    { orderid: 'tagged', ordertag: 'Traderobot', status: 'rejected' },
    { orderid: 'unknown', status: 'open' },
  ];
  const submissions = [], added = [];
  let brokerResponse = { status: true, data: { orderid: 'new' } };
  const api = {
    async getOrderBook() { return { data: broker }; },
    async placeOrder(params) { submissions.push(params); return brokerResponse; },
  };
  const controller = load('src/liveTrading/controllers/orderController.js', {
    '../services/sellQuantity': { async prepareSell(_, params) { return { ...params, quantity: 2 }; } },
    '../data/trades': { getTrades: () => local, addTrade: trade => added.push(trade) },
    '../../common/controllers/authorizationController': { getSmartApi: () => api },
  });
  let res = response(); await controller.getAllOrders({}, res);
  assert.equal(res.code, 200); assert.equal(res.body.count, 5);
  assert.deepEqual(Array.from(res.body.data, order => order.order_source), ['Traderobot', 'Traderobot', 'angelone', 'Traderobot', 'angelone']);
  assert.equal(res.body.data[0].price, '12.35', 'broker precision and types must pass through');
  assert.equal(res.body.data[1].filledshares, '2');
  const payload = { tradingsymbol: 'TEST', symboltoken: '1', transactiontype: 'BUY', exchange: 'NFO', ordertype: 'LIMIT', quantity: '10', price: 12.35, stoploss: 450, take_profit: 950 };
  res = response(); await controller.placeOrder({ body: payload }, res);
  assert.equal(res.body.success, true); assert.equal(submissions[0].quantity, 10);
  assert.equal(submissions[0].ordertag, 'Traderobot'); assert.equal(submissions[0].price, 12.35);
  assert.equal(added[0].trade_status, 'pending'); assert.equal(added[0].orderid, 'new');
  assert.equal(added[0].stop_loss, 450); assert.equal(added[0].take_profit, 950);
  res = response(); await controller.placeOrder({ body: {} }, res);
  assert.equal(res.code, 400); assert.equal(submissions.length, 1);
  brokerResponse = { status: false, message: 'mock rejection' };
  res = response(); await controller.placeOrder({ body: payload }, res);
  assert.equal(res.code, 400); assert.equal(res.body.success, false); assert.equal(added.length, 1);
  local.push({ orderid: 'parent', symboltoken: '1', exchange: 'NFO', trade_status: 'running' });
  brokerResponse = { status: true, data: { orderid: 'selected-exit' } };
  res = response(); await controller.placeOrder({ body: { ...payload, transactiontype: 'SELL', entry_orderid: 'parent' } }, res);
  assert.equal(res.body.success, true);
  assert.equal(added.at(-1).entry_orderid, 'parent');
  assert.equal(submissions.at(-1).entry_orderid, undefined, 'local parent identity is not a broker request field');
  res = response(); const count = submissions.length;
  await controller.placeOrder({ body: { ...payload, transactiontype: 'SELL', entry_orderid: 'missing' } }, res);
  assert.equal(res.code, 400); assert.equal(submissions.length, count);
  res = response(); await controller.placeOrder({ body: { ...payload, stoploss: '0' } }, res);
  assert.equal(added.at(-1).stop_loss, 0, 'explicit zero SL must survive request parsing');
  api.placeOrder = async () => { submissions.push('ambiguous'); throw new Error('mock timeout'); };
  res = response(); await controller.placeOrder({ body: payload }, res);
  assert.equal(res.code, 500); assert.equal(submissions.filter(value => value === 'ambiguous').length, 1, 'controller must not retry');

  // Paper mode and IDs cannot reach broker mutations through ANY live controller.
  const beforePaperAttempts = submissions.length;
  for (const name of ['placeOrder','modifyOrder','cancelOrder','sellMarket']) {
    const blocked = response();
    await controller[name]({body:{...payload,execution_mode:'PAPER'}},blocked);
    assert.equal(blocked.code,400);
    const wrongId = response();
    await controller[name]({body:{...payload,execution_mode:'LIVE',orderid:'PAPER-O-foreign'}},wrongId);
    assert.equal(wrongId.code,400);
  }
  assert.equal(submissions.length,beforePaperAttempts);

  // Route paths and methods used by both released clients remain unchanged.
  const routes = [];
  const router = Object.fromEntries(['get', 'post', 'delete'].map(method => [method, (path) => routes.push(`${method.toUpperCase()} ${path}`)]));
  router.use = () => {};
  load('src/liveTrading/routes/orderRoutes.js', { '../modules/execution/interface': require('../src/common/execution/interface'), express: { Router: () => router }, '../controllers/orderController': controller });
  assert.deepEqual(routes, ['POST /place', 'POST /modify', 'POST /cancel', 'POST /sellmarket', 'GET /book']);
  for (const [file, dependency, handlers] of [
    ['tradesRoutes', 'tradesController', { getTradeBookData() {}, deleteClosedTrades() {} }],
    ['positionRoutes', 'positionController', { getPositions() {} }],
    ['searchRoutes', 'searchController', { searchSymbol() {} }],
    ['authorizationRoutes', 'authorizationController', { getFrontendAuthConfig() {}, loginSmartAPI() {} }],
  ]) {
    load(`src/${file==='authorizationRoutes'?'common':'liveTrading'}/routes/${file}.js`, {
      express: { Router: () => router }, [`../controllers/${dependency}`]: handlers, [`../../common/controllers/${dependency}`]: handlers,
      '../middleware/requireFrontendApiKey': { requireFrontendApiKey() {} },
    });
  }
  assert.deepEqual(routes.slice(5), ['GET /gettrades', 'DELETE /closed/:symboltoken', 'GET /', 'GET /:query', 'GET /config', 'POST /login']);
  const env = {};
  const { requireFrontendApiKey } = load('src/common/middleware/requireFrontendApiKey.js', {}, { process: { env } });
  let permitted = 0;
  const check = headers => {
    const res = response();
    requireFrontendApiKey({ method: 'GET', get: name => headers[name] }, res, () => permitted++);
    return res;
  };
  assert.equal(check({}).code, 503, 'missing server configuration fails closed');
  env.FRONTEND_API_AUTH_KEY = 'test-only-key';
  assert.equal(check({}).code, 401);
  assert.equal(check({ 'x-api-key': 'wrong' }).code, 401);
  check({ 'x-api-key': 'test-only-key' }); check({ authorization: 'Bearer test-only-key' });
  assert.equal(permitted, 2, 'both existing authentication headers remain accepted');
  console.log('PASS: order API envelopes, attribution, broker precision, pending states, validation, rejection, ambiguous response without retry, and route methods');
})().catch(error => { console.error(error); process.exitCode = 1; });
