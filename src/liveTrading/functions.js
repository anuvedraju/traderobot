const { prepareSell } = require("./services/sellQuantity");
const { getSmartApi } = require("../common/controllers/authorizationController");
const { getTrades, updateTrade, flushTradeSnapshot } = require("./data/trades");
const { feedEmitter } = require("../common/services/angelFeed");

const { createCloseExecutor } = require("./trading/closeExecution");

// Preserve the legacy public entry point and one executor per process.
module.exports = createCloseExecutor({ prepareSell, getSmartApi, getTrades, updateTrade, flushTradeSnapshot, feedEmitter, logger: console });
