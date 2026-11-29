const assert = require('node:assert/strict');
const harness = require('./helpers/feedHarness.cjs');
const { parseMarketTick } = require('../src/modules/realtime/marketProtocol');
const tokens = { jwtToken: 'test', feedToken: 'test' };
async function started() {
  const h = harness();
  const connecting = h.feed.initAngelFeed(tokens);
  h.sockets.forEach(socket => socket.open()); await connecting;
  return h;
}
(async () => {
  // Protocol fixture uses real production decoding, including full-width prices.
  const packet = Buffer.alloc(51); packet[0] = 1; packet[1] = 2;
  packet.write('123', 2); packet.writeBigInt64LE(42n, 27);
  packet.writeBigInt64LE(1700000000000n, 35); packet.writeBigInt64LE(5000000000n, 43);
  assert.equal(parseMarketTick(packet).last_traded_price, '5000000000');
  assert.equal(parseMarketTick(packet).token, '123');
  assert.equal(parseMarketTick(Buffer.alloc(5)), null);

  let h = await started();
  let ticks = 0, orders = 0, reopened = 0;
  h.feed.feedEmitter.on('tick', () => ticks++);
  h.feed.feedEmitter.on('orderUpdate', () => orders++);
  h.feed.feedEmitter.on('orderFeedConnected', () => reopened++);
  h.sockets[0].emit('message', packet, true);
  h.sockets[1].emit('message', Buffer.from('{bad json'), false);
  h.sockets[1].emit('message', Buffer.from(JSON.stringify({ 'status-code': '200', 'order-status': 'AB05', orderData: { orderid: 'fill' } })), false);
  assert.equal(ticks, 1); assert.equal(orders, 1);
  h.sockets[1].emit('error', new Error('network down'));
  h.sockets[1].emit('error', new Error('duplicate error'));
  assert.equal(h.feed.getFeedStatus().isOrderFeedConnected, false);
  assert.equal(h.feed.getFeedStatus().isFeedConnected, true);
  h.advance(499); assert.equal(h.sockets.length, 2);
  h.advance(1); assert.equal(h.sockets.length, 3, 'one retry for an error/close storm');
  h.sockets[2].open(); assert.equal(reopened, 1, 'order reconnect requests reconciliation');
  h.sockets[1].emit('open'); h.sockets[1].emit('message', Buffer.from('{}'));
  assert.equal(reopened, 1, 'retired sockets cannot reattach');
  h.feed.stopAngelFeed(); h.advance(60000); assert.equal(h.sockets.length, 3);
  assert.equal(h.timers.size, 0, 'shutdown cancels every timer');

  // Quiet market + responsive heartbeat is healthy; no ticks are required.
  h = await started();
  for (let index = 0; index < 6; index++) {
    h.advance(10000); h.sockets.forEach(socket => index % 2 ? socket.emit('pong') : socket.emit('message', Buffer.from('pong')));
  }
  assert.equal(h.sockets.length, 2);
  assert.equal(h.sockets[0].pings, 6, 'native ping frames supplement textual heartbeats');
  // Half-open sockets never emit close. Heartbeat expiry must terminate/recover.
  h.advance(30000);
  assert.equal(h.feed.getFeedStatus().isFeedConnected, false);
  assert.equal(h.feed.getFeedStatus().isOrderFeedConnected, false);
  h.advance(500); assert.equal(h.sockets.length, 4);
  h.feed.stopAngelFeed();

  // Never-open handshakes time out; repeated init calls share one attempt.
  h = harness();
  const first = h.feed.initAngelFeed(tokens), second = h.feed.initAngelFeed(tokens);
  assert.equal(h.sockets.length, 2);
  h.advance(8000); await Promise.all([first, second]);
  assert.equal(h.sockets[0].terminated, true);
  h.advance(500); assert.equal(h.sockets.length, 4);
  h.feed.stopAngelFeed();

  // Failed subscription writes reconnect and replay retained desired state.
  h = await started(); h.sockets[0].failWrites = true;
  h.feed.subscribeTokens('456', 'BFO'); h.advance(500); h.sockets[2].open();
  assert.deepEqual(JSON.parse(h.sockets[2].sent[0]).params.tokenList[0].tokens, ['456']);
  h.sockets[0].emit('message', packet, true);
  h.feed.stopAngelFeed();

  // Both channels may reject credentials together. Refresh once, replace both.
  h = harness(); let refreshes = 0;
  const initial = h.feed.initAngelFeed({ ...tokens, refreshSession: async () => {
    refreshes++; return { data: { jwtToken: 'renewed', feedToken: 'renewed-feed' } };
  } });
  for (const socket of [...h.sockets]) socket.emit('unexpected-response', { abort() {} }, { statusCode: 401, resume() {} });
  await initial;
  for (let i = 0; i < 8; i++) await Promise.resolve();
  assert.equal(refreshes, 1);
  assert.equal(h.sockets.length, 4);
  assert.equal(h.sockets[2].options.headers.Authorization, 'renewed');
  h.sockets[2].open(); h.sockets[3].open();
  h.feed.stopAngelFeed();
  // Persistent failures back off to the cap without stopping future attempts.
  h = harness();
  const failingStart = h.feed.initAngelFeed(tokens);
  h.sockets.forEach(socket => socket.emit('error', new Error('offline')));
  await failingStart;
  for (const delay of [500, 1000, 2000, 4000, 5000, 5000]) {
    const previous = h.sockets.length;
    h.advance(delay - 1); assert.equal(h.sockets.length, previous);
    h.advance(1); assert.equal(h.sockets.length, previous + 2);
    h.sockets.slice(-2).forEach(socket => socket.emit('error', new Error('offline')));
  }
  h.feed.stopAngelFeed();

  // JSON session rejection refreshes too; shutdown must invalidate slow renewal.
  h = harness(); let completeRefresh;
  const jsonStart = h.feed.initAngelFeed({ ...tokens, refreshSession: () =>
    new Promise(resolve => { completeRefresh = resolve; }) });
  h.sockets.forEach(socket => socket.open()); await jsonStart;
  h.sockets[1].emit('message', Buffer.from('{"status-code":"401"}'));
  await Promise.resolve();
  assert.equal(h.feed.getFeedStatus().isOrderFeedConnected, false);
  h.feed.stopAngelFeed();
  completeRefresh({ data: { jwtToken: 'late', feedToken: 'late' } });
  for (let i = 0; i < 8; i++) await Promise.resolve();
  assert.equal(h.sockets.length, 2, 'late auth renewal cannot restart a stopped feed');
  assert.equal(h.timers.size, 0);
  console.log('PASS: packet decoding, independent channels, fast single retries, heartbeat expiry, handshake timeout, shutdown, subscription replay and single-flight credential renewal');
})().catch(error => { console.error(error); process.exitCode = 1; });
