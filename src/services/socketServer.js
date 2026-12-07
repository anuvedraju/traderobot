const { createTradeActionHandler } = require("../modules/trading/tradeActions");
// src/services/socketServer.js
const { Server } = require("socket.io");
const {
  feedEmitter,
  getFeedStatus,
  subscribeTokens,
  unsubscribeTokens,
} = require("../services/angelFeed");

const { getTrades, updateTrade, tradeEmitter } = require("../data/trades");
const { closeTrade } = require("../functions");

/**
 * Initializes the Socket.IO server and manages client subscriptions, feed updates,
 * and real-time trade synchronization.
 */
function initSocketServer(httpServer) {
  const io = new Server(httpServer, {
    cors: { origin: "*", methods: ["GET", "POST"] },
    pingInterval: 10000,
    pingTimeout: 10000,
  });

  const activeSubscriptions = new Map();

  const normalizeToken = (value) =>
    value
      ?.toString()
      .replace(/['"\s]+/g, "")
      .trim();

  const normalizeExchange = (exchange) =>
    exchange?.toString().trim().toUpperCase() || "NFO";

  const getTickToken = (tick = {}) =>
    normalizeToken(
      tick.symboltoken ||
        tick.token ||
        tick.Token ||
        tick.symbol ||
        tick.tradingsymbol
    );

  const shouldUnsubscribeToken = (tokenStr) => {
    const clientsInRoom = io.sockets.adapter.rooms.get(tokenStr);
    const isTradeExisting = getTrades().some(
      (t) => normalizeToken(t.symboltoken) === tokenStr &&
        !["closed", "cancelled", "canceled", "rejected"].includes(String(t.trade_status || t.status || t.orderstatus).toLowerCase())
    );

    return {
      shouldUnsubscribe: (!clientsInRoom || clientsInRoom.size === 0) && !isTradeExisting,
      isTradeExisting,
    };
  };

  io.on("connection", (socket) => {
    console.log(
      `⚡ Client connected → ${socket.id} (${io.engine.clientsCount} total)`
    );

    // Send current feed/session status
    sendFeedStatus(socket);
    // Restore statuses missed while the client was disconnected.
    getTrades().forEach((trade) => socket.emit("tradeUpdated", trade));

    // ==============================
    // 🔔 SUBSCRIBE / UNSUBSCRIBE LOGIC
    // ==============================

    // Track consumers on the shared connection so closing a Telegram proposal
    // cannot remove another panel's subscription to the same instrument.
    const subscriptionConsumers = new Map();
    const consumerKey = value => value == null ? "legacy" :
      typeof value === "string" && value.length > 0 && value.length <= 128 ? value : null;
    socket.on("subscribe", (token, exchange, consumerId) => {
      if (!token) return;
      const tokenStr = normalizeToken(token);
      if (!tokenStr) return;
      const exchangeName = normalizeExchange(exchange);
      const consumer = consumerKey(consumerId); if (!consumer) return;
      if (!subscriptionConsumers.has(tokenStr)) subscriptionConsumers.set(tokenStr,new Set());
      subscriptionConsumers.get(tokenStr).add(consumer);

      socket.join(tokenStr);
      console.log(`📩 ${socket.id} subscribed → ${tokenStr} [${exchangeName}]`);

      const activeExchange = activeSubscriptions.get(tokenStr);
      if (!activeExchange || activeExchange !== exchangeName) {
        if (activeExchange) {
          unsubscribeTokens(tokenStr, activeExchange);
        }
        subscribeTokens(tokenStr, exchangeName);
        activeSubscriptions.set(tokenStr, exchangeName);
        console.log(`📡 Angel feed subscribed for ${tokenStr} [${exchangeName}]`);
      }

      sendFeedStatus(socket);
    });

    socket.on("unsubscribe", (token, exchange, consumerId) => {
      if (!token) return;
      const tokenStr = normalizeToken(token);
      if (!tokenStr) return;
      const exchangeName = activeSubscriptions.get(tokenStr) || normalizeExchange(exchange);
      const consumer = consumerKey(consumerId); if (!consumer) return;
      const consumers = subscriptionConsumers.get(tokenStr);
      if (consumers) {
        consumers.delete(consumer);
        if (consumers.size) return;
        subscriptionConsumers.delete(tokenStr);
      } else if (consumerId != null) return;

      socket.leave(tokenStr);
      console.log(`📤 ${socket.id} unsubscribed → ${tokenStr} [${exchangeName}]`);

      const { shouldUnsubscribe, isTradeExisting } =
        shouldUnsubscribeToken(tokenStr);

      if (shouldUnsubscribe) {
        unsubscribeTokens(tokenStr, exchangeName);
        activeSubscriptions.delete(tokenStr);
        console.log(`🛑 Angel feed unsubscribed for ${tokenStr} [${exchangeName}]`);
      } else {
        console.log(
          isTradeExisting
            ? `⚠️ Skipping unsubscribe for ${tokenStr} — trade still exists.`
            : `⚠️ Skipping unsubscribe for ${tokenStr} — other clients still subscribed.`
        );
      }
    });

    // ==============================
    // ✏️ TRADE UPDATE HANDLER (from frontend)
    // ==============================
    socket.on("updateTrade", createTradeActionHandler({
      socket, getTrades, updateTrade, closeTrade, logger: console,
    }));
    // ==============================
    // 🛰️ STATUS + CLEANUP
    // ==============================
    socket.on("getFeedStatus", () => sendFeedStatus(socket));

    socket.on("disconnect", (reason) => {
      subscriptionConsumers.clear();
      console.log(`❌ Disconnected → ${socket.id} (${reason})`);

      // Cleanup unsubscribed rooms
      for (const [tokenStr, exchangeName] of [...activeSubscriptions.entries()]) {
        const { shouldUnsubscribe, isTradeExisting } =
          shouldUnsubscribeToken(tokenStr);

        if (shouldUnsubscribe) {
          unsubscribeTokens(tokenStr, exchangeName);
          activeSubscriptions.delete(tokenStr);
          console.log(`🧹 Auto-cleaned subscription → ${tokenStr} [${exchangeName}]`);
        } else if (isTradeExisting) {
          console.log(`⚠️ Keeping ${tokenStr} subscribed — trade still exists.`);
        }
      }
    });

    socket.on("error", (err) => {
      console.error(`⚠️ Socket error (${socket.id}):`, err.message);
    });
  });

  // ==============================
  // 🌍 FEED → SOCKET EMITTERS
  // ==============================
  feedEmitter.on("tick", (tick) => {
    const tokenStr = getTickToken(tick);
    if (!tokenStr) return;

    io.to(tokenStr).emit("tick", {
      ...tick,
      symboltoken: tokenStr,
      token: tokenStr,
    });
  });

  feedEmitter.on("orderUpdate", (order) => {
    if (!order || order.execution_mode === "PAPER" || String(order.orderid || "").startsWith("PAPER-")) return;
    // New broker/app or automated orders can belong to symbols no client has
    // subscribed to yet. Account order discovery must not depend on quote rooms.
    io.emit("orderUpdate", { ...order, execution_mode: "LIVE" });
  });

  feedEmitter.on("feedStatus", (status) => {
    io.emit("feedStatus", status);
  });

  // ==============================
  // 💼 TRADE EMITTERS (backend updates)
  // ==============================
  const pendingTrades = new Map();
  const timers = new Map();
  tradeEmitter.on("tradeUpdated", (trade) => {
    if (!trade?.symboltoken || trade.execution_mode === "PAPER" || String(trade.orderid || "").startsWith("PAPER-")) return;
    const symboltoken = normalizeToken(trade.symboltoken);
    const exchange = activeSubscriptions.get(symboltoken) || normalizeExchange(trade.exchange);
    const { shouldUnsubscribe, isTradeExisting } = shouldUnsubscribeToken(symboltoken);
    if (shouldUnsubscribe) {
      // Trade subscriptions can originate in addTrade, outside this map.
      unsubscribeTokens(symboltoken, exchange);
      activeSubscriptions.delete(symboltoken);
    } else if (isTradeExisting && !activeSubscriptions.has(symboltoken)) {
      subscribeTokens(symboltoken, exchange);
      activeSubscriptions.set(symboltoken, exchange);
    }
    const token = String(trade.orderid || trade.id || trade.symboltoken);
    // Coalesce per entry: multiple trades can share the same symbol token.
    // Trailing coalescing preserves the final update, including cancellation.
    pendingTrades.set(token, { ...pendingTrades.get(token), ...trade });
    if (!timers.has(token)) timers.set(token, setTimeout(() => {
      timers.delete(token);
      const latest = pendingTrades.get(token);
      pendingTrades.delete(token);
      if (latest) io.emit("tradeUpdated", latest);
    }, 100));
  });

  tradeEmitter.on("tradeDeleted", ({ symboltoken }) => {
    if (!symboltoken) return;
    const token = String(symboltoken);
    for (const [key, trade] of pendingTrades) {
      if (String(trade.symboltoken) !== token || trade.trade_status !== "closed") continue;
      clearTimeout(timers.get(key));
      timers.delete(key);
      pendingTrades.delete(key);
    }
    io.emit("tradeDeleted", { symboltoken: token });
  });

  console.log("🔌 Socket.IO server ready and bound to feed/trade emitters ✅");
  return io;
}

// Helper to safely send feed status
function sendFeedStatus(socket) {
  try {
    socket.emit("feedStatus", getFeedStatus());
  } catch (err) {
    console.error("❌ sendFeedStatus error:", err.message);
  }
}

module.exports = { initSocketServer };
