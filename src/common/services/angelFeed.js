// src/services/angelFeed.js
const { createReconnectingSocket } = require("../realtime/reconnectingSocket");
const { parseMarketTick } = require("../realtime/marketProtocol");
const WebSocket = require("ws");
const EventEmitter = require("events");
const dotenv = require("dotenv");
const feedEmitter = new EventEmitter();
dotenv.config();

let marketWS = null;
let orderWS = null;
let isConnected = false;
let isFeedConnected = false;
let isOrderFeedConnected = false;
let isSessionActive = false;
let credentials = null;
let refreshInFlight = null;
let lastRefreshAt = -Infinity;
const pendingMarketSubscriptions = new Map();
const desiredMarketSubscriptions = new Map();

const exchangeMap = {
  NSE: 1,
  NFO: 2,
  BSE: 3,
  BFO: 4,
  MCX: 5,
  NCO: 7,
  NCX: 7,
  CDS: 13,
  CDE: 13,
};
const orderStatusMap = {
  AB01: "open",
  AB02: "cancelled",
  AB03: "rejected",
  AB04: "modified",
  AB05: "complete",
  AB09: "pending",
  AB10: "trigger pending",
};

function normalizeExchangeType(exchangeType = "NFO") {
  if (typeof exchangeType === "number") return exchangeType;
  if (typeof exchangeType !== "string") return exchangeMap.NFO;
  return exchangeMap[exchangeType.toUpperCase()] || exchangeMap.NFO;
}

function normalizeTokens(tokens) {
  return (Array.isArray(tokens) ? tokens : [tokens])
    .map((token) => token?.toString().trim())
    .filter(Boolean);
}

function getSubscriptionKey(exchangeType, mode) {
  return `${normalizeExchangeType(exchangeType)}:${mode}`;
}

function queuePendingSubscription(tokens, exchangeType, mode) {
  const normalizedTokens = normalizeTokens(tokens);
  if (!normalizedTokens.length) return;

  const key = getSubscriptionKey(exchangeType, mode);
  if (!pendingMarketSubscriptions.has(key)) {
    pendingMarketSubscriptions.set(key, {
      exchangeType,
      mode,
      tokens: new Set(),
    });
  }

  const pending = pendingMarketSubscriptions.get(key);
  normalizedTokens.forEach((token) => pending.tokens.add(token));
}

/** Start independent channels: a market outage must not block order recovery. */
async function initAngelFeed({ jwtToken, feedToken, refreshSession, force = false }) {
  if (!jwtToken || !feedToken) throw new Error("Missing jwtToken or feedToken for feed initialization");
  if (!force && credentials?.jwtToken === jwtToken && credentials?.feedToken === feedToken) {
    await Promise.all([marketWS.connect(), orderWS.connect()]);
    return;
  }
  marketWS?.stop(); orderWS?.stop();
  credentials = { jwtToken, feedToken, refreshSession };
  isConnected = isFeedConnected = isOrderFeedConnected = false;
  emitFeedStatus();
  const configuration = credentials;
  const refresh = async () => {
    if (credentials !== configuration) return;
    isSessionActive = false; emitFeedStatus();
    if (refreshInFlight) return refreshInFlight;
    if (!refreshSession || Date.now() - lastRefreshAt < 30000) return;
    lastRefreshAt = Date.now();
    refreshInFlight = Promise.resolve().then(refreshSession).then(result => {
      if (credentials !== configuration) return;
      const tokens = result?.data || result;
      return initAngelFeed({ jwtToken: tokens.jwtToken, feedToken: tokens.feedToken, refreshSession, force: true });
    }).finally(() => { refreshInFlight = null; });
    return refreshInFlight;
  };
  marketWS = createReconnectingSocket({
    WebSocket, url: "wss://smartapisocket.angelone.in/smart-stream",
    options: { headers: { Authorization: jwtToken, "x-api-key": process.env.ANGEL_ONE_API_KEY,
      "x-client-code": process.env.ANGEL_ONE_USERNAME, "x-feed-token": feedToken } },
    onOpen() {
      isConnected = isFeedConnected = isSessionActive = true;
      // Broker subscriptions belong to a connection. Replay only current desires.
      pendingMarketSubscriptions.clear();
      for (const { tokens, exchangeType, mode } of desiredMarketSubscriptions.values()) {
        subscribeTokens([...tokens], exchangeType, mode);
      }
      emitFeedStatus();
    },
    onMessage(message) {
      // Authentication failures can also arrive as JSON after a successful handshake.
      if (message.toString('utf8', 0, 1) === "{") {
        const response = JSON.parse(message.toString());
        if ([401, 403].includes(Number(response["status-code"] || response.statusCode))) {
          marketWS.reconnect();
          void refresh().catch(error => console.warn("Feed session refresh failed:", error.message));
        }
        return;
      }
      const tick = parseMarketTick(message);
      // Dedicated QUOTE subscriptions must never drive trading listeners.
      if (tick) feedEmitter.emit(tick.subscription_mode === "2" ? "analysisTick" : "tick", tick);
    },
    onDown() { isConnected = isFeedConnected = false; emitFeedStatus(); },
    onUnauthorized: refresh,
  });
  orderWS = createReconnectingSocket({
    WebSocket, url: process.env.ORDER_FEED_URL || "wss://tns.angelone.in/smart-order-update",
    options: { headers: { Authorization: `Bearer ${jwtToken}`,
      "x-api-key": process.env.ANGEL_ONE_API_KEY, "x-client-code": process.env.ANGEL_ONE_USERNAME,
      "x-feed-token": feedToken } },
    onOpen() {
      isOrderFeedConnected = true;
      emitFeedStatus();
      // Fetch broker state immediately: reconnect alone cannot replay missed fills.
      feedEmitter.emit("orderFeedConnected");
    },
    onMessage(message) {
      const data = JSON.parse(message.toString());
      if ([401, 403].includes(Number(data["status-code"]))) {
        orderWS.reconnect();
        void refresh().catch(error => console.warn("Feed session refresh failed:", error.message));
        return;
      }
      if (String(data["status-code"]) !== "200" || !data.orderData) return;
      const order = data.orderData;
      order.status = orderStatusMap[data["order-status"]] || order.orderstatus || order.status || "unknown";
      feedEmitter.emit("orderUpdate", order);
    },
    onDown() { isOrderFeedConnected = false; emitFeedStatus(); },
    onUnauthorized: refresh,
  });
  await Promise.all([marketWS.connect(), orderWS.connect()]);
}

function stopAngelFeed() {
  marketWS?.stop(); orderWS?.stop();
  marketWS = orderWS = credentials = null;
  isConnected = isFeedConnected = isOrderFeedConnected = false;
  emitFeedStatus();
}

/**
 * Subscribe dynamically to instruments
 */
function subscribeTokens(tokens, exchangeType = "NFO", mode = 1) {
  const normalizedTokens = normalizeTokens(tokens);
  if (!normalizedTokens.length) return false;

  const key = getSubscriptionKey(exchangeType, mode);
  if (!desiredMarketSubscriptions.has(key)) {
    desiredMarketSubscriptions.set(key, { exchangeType, mode, tokens: new Set() });
  }
  normalizedTokens.forEach(token => desiredMarketSubscriptions.get(key).tokens.add(token));

  if (!marketWS || !isConnected) {
    queuePendingSubscription(normalizedTokens, exchangeType, mode);
    console.warn(
      `⚠️ Market feed not ready yet. Queued subscription for ${normalizedTokens.join(", ")} [${exchangeType || "NFO"}]`
    );
    return false;
  }

  const subReq = {
    correlationID: `s${Date.now().toString(36).slice(-9)}`,
    action: 1,
    mode,
    exchangeType: normalizeExchangeType(exchangeType),
    tokens: normalizedTokens,
  };

  try {
    marketWS.send(JSON.stringify({ correlationID: subReq.correlationID, action: 1,
      params: { mode, tokenList: [{ exchangeType: subReq.exchangeType, tokens: normalizedTokens }] } }));
    console.log(`✅ Subscribed to ${subReq.tokens.join(", ")} [${exchangeType}]`);
    return true;
  } catch (err) {
    console.error("⚠️ Subscription failed:", err.message);
    queuePendingSubscription(normalizedTokens, exchangeType, mode);
    return false;
  }
}

function unsubscribeTokens(tokens, exchangeType = "NFO", mode = 1) {
  const normalizedTokens = normalizeTokens(tokens);
  if (!normalizedTokens.length) return;
  const key = getSubscriptionKey(exchangeType, mode);
  for (const subscriptions of [desiredMarketSubscriptions, pendingMarketSubscriptions]) {
    const entry = subscriptions.get(key);
    if (!entry) continue;
    normalizedTokens.forEach(token => entry.tokens.delete(token));
    if (!entry.tokens.size) subscriptions.delete(key);
  }
  if (!marketWS || !isConnected) return;

  const unsubReq = {
    correlationID: `u${Date.now().toString(36).slice(-9)}`,
    action: 0, // 0 = Unsubscribe
    mode,
    exchangeType: normalizeExchangeType(exchangeType),
    tokens: normalizedTokens,
  };

  try {
    marketWS.send(JSON.stringify({ correlationID: unsubReq.correlationID, action: 0,
      params: { mode, tokenList: [{ exchangeType: unsubReq.exchangeType, tokens: normalizedTokens }] } }));
    console.log(`🛑 Unsubscribed from ${unsubReq.tokens.join(", ")} [${exchangeType}]`);
  } catch (err) {
    console.error("⚠️ Unsubscription failed:", err.message || err);
  }
}

/**
 * Feed status emitters
 */
function emitFeedStatus() {
  feedEmitter.emit("feedStatus", { isFeedConnected, isSessionActive, isOrderFeedConnected });
}
function getFeedStatus() {
  return { isFeedConnected, isSessionActive, isOrderFeedConnected };
}
function setSessionStatus(status) {
  isSessionActive = Boolean(status);
  emitFeedStatus();
}

module.exports = {
  initAngelFeed,
  stopAngelFeed,
  subscribeTokens,
  unsubscribeTokens,
  setSessionStatus,
  feedEmitter,
  getFeedStatus,
};
