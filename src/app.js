// src/app.js
const express = require("express");
const cors = require("cors");

const authRoutes = require("./common/routes/authorizationRoutes");
const orderRoutes = require("./liveTrading/routes/orderRoutes");
const searchRoutes = require("./liveTrading/routes/searchRoutes");
const positionRoutes = require("./liveTrading/routes/positionRoutes");
const tradesRoutes = require("./liveTrading/routes/tradesRoutes");
const {
  requireFrontendApiKey,
} = require("./common/middleware/requireFrontendApiKey");

const app = express();

app.use(cors());
app.use(express.json());

// Paper routes are independently authenticated; they never dispatch to live execution.
app.use("/api/paper", requireFrontendApiKey, require("./paperTrading/routes").routes());

// Authenticated, isolated read-only market data for the local KronosAI client.
app.use("/api/kronos", requireFrontendApiKey, require("./liveTrading/routes/kronosReadOnlyRoutes"));

// Register all routes
app.use("/api/auth", authRoutes);
app.use("/api/order", requireFrontendApiKey, orderRoutes);
app.use("/api/search", requireFrontendApiKey, searchRoutes);
app.use("/api/trades", requireFrontendApiKey, tradesRoutes);
app.use("/api/positions", requireFrontendApiKey, positionRoutes);

// Keep authenticated Telegram routes visible while its optional runtime starts or fails.
try {
  app.use("/api/plugins/telegram", require("./liveTrading/telegram/pluginGateway").gateway(app));
} catch (_) {
  app.use("/api/plugins/telegram", requireFrontendApiKey, (req, res) =>
    res.status(503).json({ error: "Telegram Signals unavailable; check plugin installation." }));
}

module.exports = app;
