const express = require("express");
const crypto = require("crypto");
const { SetupError } = require("./telegramSetup");
const { requireFrontendApiKey } = require("../../middleware/requireFrontendApiKey");
function equalSecret(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}
function setupAccess(req, res, next) {
  res.set("Cache-Control", "no-store");
  const secret = process.env.TELEGRAM_SETUP_ADMIN_KEY;
  if (!secret || secret.length < 24) return res.status(503).json({ error: "Configure TELEGRAM_SETUP_ADMIN_KEY on the backend (at least 24 characters)" });
  const remote = req.socket.remoteAddress;
  const loopback = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(remote);
  let origin = req.get("origin");
  if (!origin) { try { origin = new URL(req.get("referer")).origin; } catch (_) { /* Missing origin is not allowed. */ } }
  let localOrigin = false;
  try { const url = new URL(origin); localOrigin = url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname); } catch (_) { /* Reject malformed origins. */ }
  const nativeClient = !origin && !req.get("referer") && req.get("x-telegram-client") === "mobile";
  const allowed = process.env.TELEGRAM_SETUP_ALLOWED_ORIGIN;
  if (!nativeClient && !(allowed && origin === allowed) && !(loopback && localOrigin && !allowed)) return res.status(403).json({ error: "Telegram setup origin is not allowed; configure TELEGRAM_SETUP_ALLOWED_ORIGIN" });
  const proxy = loopback || process.env.TELEGRAM_SETUP_TRUST_PROXY === "true";
  const secure = Boolean(req.socket.encrypted) || (proxy && req.get("x-forwarded-proto") === "https");
  if (!secure && !(loopback && (localOrigin || nativeClient))) return res.status(403).json({ error: "Telegram setup requires HTTPS" });
  if (!equalSecret(req.get("x-telegram-setup-key"), secret)) return res.status(401).json({ error: "Invalid Telegram setup password" });
  next();
}
function createSetupRoutes(setup) {
  const router = express.Router();
  router.use(requireFrontendApiKey);
  let windowStart = Date.now(), count = 0;
  // Fixed-size limiter also bounds attempts to guess the separate administrator secret.
  router.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (Date.now() - windowStart >= 60000) { windowStart = Date.now(); count = 0; }
    if (++count > 30) return res.status(429).json({ error: "Too many Telegram setup requests; wait one minute" });
    next();
  });
  router.use(setupAccess);
  const handle = fn => async (req, res) => {
    try { res.json(await fn(req)); }
    catch (error) { const known = error instanceof SetupError; res.status(known ? error.status : 500).json({ error: known ? error.message : "Telegram setup failed; check backend configuration" }); }
  };
  const body = (req, fields) => {
    const data = req.body;
    if (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).some(k => !fields.includes(k))) {
      throw new SetupError("Invalid Telegram setup fields", 400);
    }
    return data;
  };
  router.get("/status", handle(() => setup.status()));
  router.post("/start", handle(req => setup.start(body(req, ["phoneNumber", "replaceSession"]))));
  router.post("/code", handle(req => setup.verify(body(req, ["flowId", "code"]), "CODE_REQUIRED")));
  router.post("/password", handle(req => setup.verify(body(req, ["flowId", "password"]), "PASSWORD_REQUIRED")));
  router.post("/result", handle(req => setup.result(body(req, ["flowId"]))));
  router.post("/cancel", handle(req => setup.cancel(body(req, ["flowId"]))));
  return router;
}
module.exports = { createSetupRoutes, setupAccess, equalSecret };
