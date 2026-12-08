const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

let now = 0, nextId = 0, failRename = false;
const timers = new Map(), files = new Map(), errors = [];
const target = path.resolve('src/data/trades.json');
files.set(target, 'previous valid snapshot');
const moduleUnderTest = { exports: {} };
const mocks = {
  '../../common/services/angelFeed': { subscribeTokens() {} },
  fs: {
    writeFileSync(file, contents) { files.set(file, contents); },
    renameSync(from, to) {
      if (failRename) throw new Error('simulated disk failure');
      assert.ok(files.has(from)); files.set(to, files.get(from)); files.delete(from);
    },
  },
};
vm.runInNewContext(fs.readFileSync('src/liveTrading/data/trades.js', 'utf8'), {
  module: moduleUnderTest, exports: moduleUnderTest.exports, __dirname: path.resolve('src/liveTrading/data'),
  require: name => mocks[name] || require(name),
  console: { log() {}, warn() {}, error(...args) { errors.push(args); } },
  setTimeout(callback, delay) { const id = ++nextId; timers.set(id, { callback, at: now + delay }); return id; },
  clearTimeout(id) { timers.delete(id); },
});
function advance(ms) {
  now += ms;
  for (const [id, timer] of timers) if (timer.at <= now) {
    timers.delete(id); timer.callback();
  }
}
const store = moduleUnderTest.exports;
store.addTrade({ symboltoken: '1', tradingsymbol: 'TEST', transactiontype: 'BUY', orderid: 'entry', trade_status: 'running', buy_price: 100 });
for (let tick = 0; tick < 20; tick++) { advance(100); store.updatePnL('1', 101 + tick); }
assert.notEqual(files.get(target), 'previous valid snapshot', 'continuous ticks must not starve persistence');
assert.equal(JSON.parse(files.get(target))[0].last_traded_price, 119);
const lastGood = files.get(target);
failRename = true;
advance(1000);
assert.equal(files.get(target), lastGood, 'failed replacement must retain previous valid snapshot');
assert.equal(errors.length, 1);
failRename = false;
store.updatePnL('1', 200); advance(1000);
assert.equal(JSON.parse(files.get(target))[0].last_traded_price, 200, 'saving must recover after disk error');
store.updatePnL('1', 201);
store.clearTrades();
assert.equal(timers.size, 0, 'immediate save must cancel pending write');
assert.deepEqual(JSON.parse(files.get(target)), []);
console.log('PASS: bounded saves under continuous ticks, atomic replacement, disk error recovery, and immediate-save timer cleanup');
