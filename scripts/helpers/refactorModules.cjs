// Allowlisted pure modules: no broker, filesystem, network, or state imports.
const modules = {
  './trading/closeExecution': require('../../src/liveTrading/trading/closeExecution'),
  './trading/normalization': require('../../src/liveTrading/trading/normalization'),
  '../common/trading/positionStrategy': require('../../src/common/trading/positionStrategy'),
  './trading/orderLifecycle': require('../../src/liveTrading/trading/orderLifecycle'),
  '../trading/tradeActions': require('../../src/liveTrading/trading/tradeActions'),
};
const execution=require('../../src/common/execution/interface');
const guard=require('../../src/liveTrading/middleware/liveRequestGuard');
exports.resolve = name => name.endsWith('/execution/interface')?execution:name.endsWith('/middleware/liveRequestGuard')?guard:modules[name];
