// server.js
const http = require("http");
const dotenv = require("dotenv");

const app = require("./src/app");
const { initTradeManager } = require("./src/liveTrading/tradeManager");
const {
  initAngelFeed,
  subscribeTokens,
  feedEmitter,
} = require("./src/common/services/angelFeed");
const { initSocketServer } = require("./src/liveTrading/services/socketServer");
const { autoLogin } = require("./src/common/controllers/authorizationController");
const { startOrderReconciliation } = require("./src/liveTrading/services/orderReconciliation");

dotenv.config();

const PORT = process.env.PORT || 5050;
const server = http.createServer(app);

async function startServer() {
  try {
    // 1️⃣ Start HTTP + Socket.IO
    server.listen(PORT, () =>
      console.log(`🚀 Traderobot running on port ${PORT}`)
    );
    
    const io = initSocketServer(server);
    try { require("./src/paperTrading/runtime").getRuntime().emit = (event, data) => io.emit(event, data); }
    catch (error) { console.error("Paper trading unavailable:", error.message); }

    server.on("error", (err) => {
      if (err.code === "EADDRINUSE") {
        console.error(`⚠️ Port ${PORT} is already in use.`);
        process.exit(1);
      } else {
        console.error("❌ Server error:", err);
        process.exit(1);
      }
    });

    // Telegram startup may wait for a crashed process's lease to expire.
    // It must not delay broker login or existing position management.
    const telegramUnavailable = error => {
      try { require("./src/liveTrading/telegram/pluginGateway").markUnavailable(app, error); } catch (_) {}
      console.error("Telegram Signals unavailable; existing trading remains active");
    };
    try {
      const telegramPlugin = require("./src/integrations/telegram.js");
      Promise.resolve(telegramPlugin.initialize({ app, io })).catch(telegramUnavailable);
    } catch (error) { telegramUnavailable(error); }

    // 2️⃣ Auto-login SmartAPI
    const loginData = await autoLogin();
    const { jwtToken, feedToken } = loginData?.data || {};
    if (!jwtToken || !feedToken) throw new Error("Missing SmartAPI tokens");

    console.log("✅ SmartAPI Login Successful");

    // 3️⃣ Initialize WebSockets (Tick + Order Feed)
    initTradeManager();
    await require("./src/liveTrading/services/tradingRecovery").recover();
    await initAngelFeed({ jwtToken, feedToken, refreshSession: autoLogin });
    console.log("✅ Angel One Feeds Active");

    // 4️⃣ Initialize Trade Manager (strategy brain)
    startOrderReconciliation();

    // 5️⃣ Subscribe to feed events
    feedEmitter.on("tick", (tick) => {
      // console.log("📈 Tick received:", tick);
      // Example: you can broadcast ticks to all sockets
      io.emit("tick", tick);
    });

    feedEmitter.on("feedStatus", (status) => {
      io.emit("feedStatus", status);
    });

    feedEmitter.on("orderUpdate", (order) => {
      console.log(`📦 Order Update: ${order.tradingsymbol} → ${order.status}`);
      io.emit("orderUpdate", order);
    });

    console.log("🧠 Traderobot backend fully initialized ✅");
  } catch (err) {
    console.error("❌ Server failed to start:", err.message || err);
    process.exit(1);
  }
}

startServer();
