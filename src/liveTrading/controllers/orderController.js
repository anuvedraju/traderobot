const { prepareSell } = require("../services/sellQuantity");
const { addTrade, getTrades } = require("../data/trades");
const { getSmartApi } = require("../../common/controllers/authorizationController");

function sendSuccess(res, data = {}, statusCode = 200) {
  return res.status(statusCode).json({ success: true, ...data });
}

function sendError(res, err, fallbackMessage, statusCode = 500) {
  const error = err?.message || err || fallbackMessage;
  console.error(fallbackMessage, error);
  return res.status(statusCode).json({ success: false, error });
}

function requireFields(res, body, fields) {
  const missing = fields.filter((field) => !body[field]);
  if (!missing.length) return false;

  res.status(400).json({
    success: false,
    error: `${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} required`,
  });
  return true;
}

function toOrderQuantity(quantity) {
  return Number(quantity) || quantity;
}

function getAngelOrderResponse(response = {}) {
  return response?.data && typeof response.data === "object" ? response.data : response;
}

function getAngelOrderId(response = {}) {
  const data = getAngelOrderResponse(response);
  return data?.data?.orderid || data?.orderid || response?.data?.orderid;
}

function isAngelOrderRejected(response = {}) {
  const data = getAngelOrderResponse(response);
  return data?.success === false || data?.status === false;
}

function sendAngelOrderFailure(res, response, fallbackMessage = "Order failed") {
  const data = getAngelOrderResponse(response);
  return res.status(400).json({
    success: false,
    message: data?.message || data?.error || fallbackMessage,
    error: data?.message || data?.error || fallbackMessage,
    errorCode: data?.errorCode,
    data,
  });
}

exports.placeOrder = async (req, res) => {
  const {
    tradingsymbol,
    symboltoken,
    transactiontype,
    exchange,
    ordertype,
    producttype,
    price,
    triggerprice,
    quantity,
    variety,
    duration,
    stoploss,
    take_profit,
  } = req.body;

  try {
    if (
      requireFields(res, req.body, [
        "tradingsymbol",
        "symboltoken",
        "transactiontype",
        "exchange",
        "ordertype",
        "quantity",
      ])
    ) {
      return;
    }

    if (String(transactiontype).toUpperCase() === "SELL" && req.body.entry_orderid != null) {
      const entry = getTrades().find(trade => String(trade.orderid) === String(req.body.entry_orderid) &&
        String(trade.symboltoken) === String(symboltoken) && trade.exchange === exchange &&
        ["running", "closing"].includes(trade.trade_status));
      if (entry?.reconciliation_required) return sendError(res, "Broker reconciliation required before changing this position", "Sell validation:", 409);
      if (!entry) return sendError(res, "Selected entry is not an active matching position", "Sell validation:", 400);
    }
    const smartApi = getSmartApi();

    let orderParams = {
      tradingsymbol,
      symboltoken,
      ordertag: req.executionContext?.brokerTag || "Traderobot",
      transactiontype, // "BUY" or "SELL"
      exchange,
      ordertype,
      producttype,
      triggerprice,
      variety,
      duration,
      price,
      quantity: toOrderQuantity(quantity),
    };

    if (String(transactiontype).toUpperCase() === "SELL") {
      orderParams = await prepareSell(smartApi, orderParams);
    }
    // Trusted server context only: no HTTP body/header can supply this guard.
    // No await is allowed between the final kill-switch check and broker call.
    req.executionContext?.beforeSubmit?.();
    const response = await smartApi.placeOrder(orderParams);
    if (isAngelOrderRejected(response)) {
      return sendAngelOrderFailure(res, response);
    }

    addTrade({
      tradingsymbol: orderParams.tradingsymbol,
      symboltoken: orderParams.symboltoken,
      exchange: orderParams.exchange,
      transactiontype: orderParams.transactiontype,
      orderid: getAngelOrderId(response),
      entry_orderid: req.body.entry_orderid,
      ordertag: "Traderobot",
      order_source: "Traderobot",
      execution_source: req.executionContext?.source || "MANUAL",
      telegram_signal_id: req.executionContext?.signalId || null,
      execution_tag: req.executionContext?.brokerTag || null,
      producttype: orderParams.producttype,
      variety: orderParams.variety,
      duration: orderParams.duration,
      buy_price: orderParams.price,
      quantity: orderParams.quantity,
      stop_loss: stoploss === 0 || stoploss === "0" ? 0 : Number(stoploss) || 800,
      take_profit,
      trail: "50%",
      trade_status: "pending",
    });

    return sendSuccess(res, { data: response });
  } catch (err) {
    return sendError(res, err, "Order error:");
  }
};

// 🔹 Modify Existing Order
exports.modifyOrder = async (req, res) => {
  const {
    orderid, // Required
    tradingsymbol, // Optional, for safety
    symboltoken, // Optional
    exchange, // e.g., "NFO"
    ordertype, // e.g., "LIMIT", "MARKET"
    producttype, // e.g., "CNC", "MIS"
    duration, // e.g., "DAY"
    price, // New price if LIMIT
    quantity, // New quantity
    triggerprice, // Optional for SL orders
    variety, // e.g., "NORMAL", "STOPLOSS"
  } = req.body;

  try {
    const smartApi = getSmartApi();

    if (!orderid) {
      return sendError(
        res,
        "orderid is required to modify an order.",
        "Modify order validation error:",
        400
      );
    }

    const modifyParams = {
      orderid,
      tradingsymbol,
      symboltoken,
      exchange,
      ordertype,
      producttype,
      duration,
      price,
      quantity,
      triggerprice,
      variety,
    };

    console.log("🔄 Modifying order:", modifyParams);

    const response = await smartApi.modifyOrder(modifyParams);

    return sendSuccess(res, {
      message: "Order modified successfully",
      data: response,
    });
  } catch (err) {
    return sendError(res, err, "Modify order error:");
  }
};

// 🔹 Cancel Existing Order
exports.cancelOrder = async (req, res) => {
  const { orderid, variety } = req.body; // variety is optional (NORMAL/STOPLOSS)

  try {
    const smartApi = getSmartApi();

    if (!orderid) {
      return sendError(
        res,
        "orderid is required to cancel an order.",
        "Cancel order validation error:",
        400
      );
    }

    const cancelParams = {
      orderid,
      variety: variety || "NORMAL", // default variety
    };

    console.log("🛑 Cancelling order:", cancelParams);

    const response = await smartApi.cancelOrder(cancelParams);

    return sendSuccess(res, {
      message: "Order cancelled successfully",
      data: response,
    });
  } catch (err) {
    return sendError(res, err, "Cancel order error:");
  }
};

// 🔹 Sell at Market Price (Instant)
exports.sellMarket = async (req, res) => {
  const {
    tradingsymbol,
    symboltoken,
    exchange,
    producttype,
    quantity,
    variety,
    duration,
  } = req.body;

  try {
    const smartApi = getSmartApi();

    if (
      requireFields(res, req.body, [
        "tradingsymbol",
        "symboltoken",
        "exchange",
        "quantity",
      ])
    ) {
      return;
    }

    let sellParams = {
      tradingsymbol,
      symboltoken,
      ordertag: "Traderobot",
      transactiontype: "SELL", // 🔹 Always SELL
      exchange,
      ordertype: "MARKET", // 🔹 Market Order
      producttype,
      variety: variety || "NORMAL",
      duration: duration || "DAY",
      price: 0, // Market order ignores price
      quantity,
    };

    console.log("🔻 Selling at market:", sellParams);

    sellParams = await prepareSell(smartApi, sellParams);
    const response = await smartApi.placeOrder(sellParams);
    if (isAngelOrderRejected(response)) {
      return sendAngelOrderFailure(res, response, "Sell market order failed");
    }

    return sendSuccess(res, {
      message: "Sell market order placed successfully",
      data: response,
    });
  } catch (err) {
    return sendError(res, err, "Sell market error:");
  }
};

// 🔹 Get All Orders
exports.getAllOrders = async (req, res) => {
  try {
    const smartApi = getSmartApi();

    console.log("📦 Fetching all orders...");

    const response = await smartApi.getOrderBook();

    const localOrders = getTrades().flatMap(trade => [trade, ...(Array.isArray(trade.currentOrder) ? trade.currentOrder : [])]);
    // Build attribution once rather than scanning all local entries for every
    // broker order. Preserve string ID matching, including numeric broker IDs.
    const traderobotOrderIds = new Set(localOrders
      .filter(local => local.order_source === "Traderobot")
      .map(local => String(local.orderid)));
    const orders = (response?.data || []).map(order => ({
      ...order,
      execution_mode: "LIVE",
      order_source: order.ordertag === "Traderobot" || traderobotOrderIds.has(String(order.orderid))
        ? "Traderobot" : "angelone",
    }));
    return sendSuccess(res, { count: orders.length, data: orders });
  } catch (err) {
    return sendError(res, err, "Failed to fetch orders:");
  }
};

// Preserve legacy callers while enforcing mode at every mutation boundary.
for (const name of ['placeOrder','modifyOrder','cancelOrder','sellMarket']) {
  const handler = exports[name];
  exports[name] = (req,res) => {
    const input = req.body || {};
    if ((input.execution_mode != null && input.execution_mode !== 'LIVE') ||
        [input.orderid,input.entry_orderid,input.token,input.symboltoken,input.positionId,input.id].some(id => String(id || '').startsWith('PAPER-')))
      return res.status(400).json({success:false,error:'Live routes accept LIVE execution only'});
    return handler(req,res);
  };
}
