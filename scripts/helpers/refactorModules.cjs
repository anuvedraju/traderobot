// Allowlisted pure modules: no broker, filesystem, network, or state imports.
const modules = {
  './modules/trading/closeExecution': require('../../src/modules/trading/closeExecution'),
  './modules/trading/normalization': require('../../src/modules/trading/normalization'),
  './modules/trading/positionStrategy': require('../../src/modules/trading/positionStrategy'),
  './modules/trading/orderLifecycle': require('../../src/modules/trading/orderLifecycle'),
  '../modules/trading/tradeActions': require('../../src/modules/trading/tradeActions'),
};
exports.resolve = name => modules[name];
