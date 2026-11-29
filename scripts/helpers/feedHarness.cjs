const fs = require('node:fs');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const path = require('node:path');

// Deterministic clock and WebSockets. No credentials, network, or real timers.
module.exports = function feedHarness() {
  let now = 0, nextId = 0;
  const timers = new Map(), sockets = [];
  function timer(fn, delay, repeat = false) {
    const id = { value: ++nextId, unref() {} };
    timers.set(id, { fn, due: now + delay, delay, repeat });
    return id;
  }
  const clock = {
    setTimeout: (fn, delay) => timer(fn, delay), clearTimeout: id => timers.delete(id),
    setInterval: (fn, delay) => timer(fn, delay, true), clearInterval: id => timers.delete(id),
    Date: { now: () => now },
  };
  function advance(ms) {
    const end = now + ms;
    while (true) {
      const next = [...timers].filter(([, value]) => value.due <= end).sort((a, b) => a[1].due - b[1].due)[0];
      if (!next) break;
      const [id, value] = next; now = value.due;
      if (value.repeat) value.due += value.delay;
      else timers.delete(id);
      value.fn();
    }
    now = end;
  }
  class Socket extends EventEmitter {
    static OPEN = 1;
    readyState = 0;
    sent = [];
    constructor(url, options) { super(); this.url = url; this.options = options; sockets.push(this); }
    open() { this.readyState = 1; this.emit('open'); }
    send(message, callback) {
      if (this.failWrites) return callback?.(new Error('write failed'));
      this.sent.push(message); callback?.();
    }
    ping(message, callback) { this.pings = (this.pings || 0) + 1; callback?.(); }
    terminate() { this.readyState = 3; this.terminated = true; this.emit('close'); }
  }
  function load(file, mocks = {}) {
    const module = { exports: {} };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../..', file), 'utf8'), {
      module, exports: module.exports, Buffer, process: { env: {} }, ...clock,
      console: { log() {}, warn() {}, error() {} },
      require(name) {
        if (Object.hasOwn(mocks, name)) return mocks[name];
        if (name === 'events') return require('node:events');
        throw new Error(`Unmocked feed dependency: ${name}`);
      },
    });
    return module.exports;
  }
  const transport = load('src/modules/realtime/reconnectingSocket.js');
  const feed = load('src/services/angelFeed.js', {
    '../modules/realtime/reconnectingSocket': transport,
    '../modules/realtime/marketProtocol': require('../../src/modules/realtime/marketProtocol'),
    ws: Socket, dotenv: { config() {} },
  });
  return { feed, sockets, advance, timers, Socket, transport, load };
};
