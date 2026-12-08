const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

// Production manager, store, sell validation, close execution and socket handler.
// Every external surface is mocked; an unlisted dependency fails immediately.
module.exports = function managementHarness(exchange = 'BFO') {
  function load(file, mocks) {
    const module = { exports: {} };
    vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
      module, exports: module.exports, __dirname: path.dirname(path.resolve(file)),
      require(name) {
        if (require('./refactorModules.cjs').resolve(name)) return require('./refactorModules.cjs').resolve(name);
        if (Object.hasOwn(mocks, name)) return mocks[name];
        assert.ok(['path', 'events'].includes(name), `Unmocked dependency: ${name}`);
        return require(name);
      },
      console: { log() {}, warn() {}, error() {} },
      setTimeout() { return 1; }, clearTimeout() {},
    });
    return module.exports;
  }
  const feedEmitter = new EventEmitter(), submissions = [], cancellations = [], book = [];
  const feed = { feedEmitter, getFeedStatus: () => ({ isFeedConnected: true }), subscribeTokens() {}, unsubscribeTokens() {} };
  const store = load('src/liveTrading/data/trades.js', { '../../common/services/angelFeed': feed, fs: { writeFileSync() {}, renameSync() {} } });
  const api = {
    async getPosition() { return { status: true, data: [{ symboltoken: '123', exchange, producttype: 'INTRADAY', netqty: '100' }] }; },
    async getOrderBook() { return { status: true, data: book }; },
    async placeOrder(params) {
      submissions.push({ ...params });
      const order = { ...params, orderid: `exit-${submissions.length}`, status: 'open', unfilledshares: params.quantity };
      book.push(order);
      return { status: true, data: { orderid: order.orderid } };
    },
    async cancelOrder(params) {
      cancellations.push(params);
      const order = book.find(row => row.orderid === params.orderid);
      if (order) order.status = 'cancelled';
      return { status: true };
    },
  };
  const execution = load('src/liveTrading/functions.js', {
    './services/sellQuantity': require('../../src/liveTrading/services/sellQuantity'),
    '../common/controllers/authorizationController': { getSmartApi: () => api },
    './data/trades': store, '../common/services/angelFeed': feed,
  });
  load('src/liveTrading/tradeManager.js', {
    '../common/services/angelFeed': feed, './data/trades': store, './functions': execution,
    './services/searchCooldown': { startSearchCooldown() {} },
  }).initTradeManager();
  let io;
  class Server extends EventEmitter {
    constructor() { super(); io = this; }
    engine = { clientsCount: 1 };
    sockets = { adapter: { rooms: new Map() } };
    to() { return { emit() {} }; }
  }
  load('src/liveTrading/services/socketServer.js', {
    '../../common/services/socketTransport': { createSocketTransport:()=>new Server() }, '../../common/services/angelFeed': feed, '../data/trades': store, '../functions': execution,
  }).initSocketServer({});
  const handlers = {};
  const socket = { id: 'offline-test', on(name, fn) { handlers[name] = fn; }, emit() {}, join() {}, leave() {} };
  io.emit('connection', socket);
  return {
    store, api, feedEmitter, submissions, cancellations, book,
    tick(price) { feedEmitter.emit('tick', { token: '123', ltp: price * 100 }); },
    order(order) { feedEmitter.emit('orderUpdate', { symboltoken: '123', exchange, ...order }); },
    action(data) { return handlers.updateTrade({ token: '123', ...data }); },
    add(fields = {}) { return store.addTrade({ orderid: 'entry', symboltoken: '123', tradingsymbol: 'TEST',
      exchange, transactiontype: 'BUY', buy_price: 200, quantity: 10,
      producttype: 'INTRADAY', stop_loss: 800, trade_status: 'running', ...fields }); },
  };
};
