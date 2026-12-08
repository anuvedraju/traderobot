const express = require("express");
const { requireFrontendApiKey } = require("../../common/middleware/requireFrontendApiKey");
function createRoutes(manager) {
  const router = express.Router(); router.use(requireFrontendApiKey);
  router.use(require("../middleware/liveRequestGuard").liveRequestGuard);
  // Shared bounded rate window for this single-account trading API.
  let count = 0, started = Date.now();
  router.use((req,res,next) => {
    if (Date.now()-started>60000) { count=0; started=Date.now(); }
    if (++count>240) return res.status(429).json({ error:"Telegram API rate limit exceeded" }); next();
  });
  const handle = fn => async (req,res) => { try { res.json(await fn(req)); } catch (err) { res.status(409).json({ error:err.message }); } };
  router.post("/push-devices",handle(req => manager.push.register(req.body?.token)));
  router.delete("/push-devices",handle(req => manager.push.unregister(req.body?.token)));
  router.get("/settings",handle(() => manager.store.settings()));
  router.put("/settings",handle(req => manager.updateSettings(req.body)));
  router.get("/automation/status",handle(() => manager.automation?.status() || {enabled:false,ready:false,blockReason:"Automation unavailable"}));
  router.get("/automation/executions",handle(() => manager.store.list().filter(s=>s.executionSource==='TELEGRAM_AUTO'||s.automation)));
  router.get("/status",handle(() => manager.status()));
  router.get("/expiries",handle(() => manager.resolver.expiries()));
  router.get("/signals",handle(() => manager.store.visibleList()));
  router.get("/signals/:id",handle(req => { const s=manager.store.get(req.params.id); if (!s) throw new Error("Unknown signal"); return s; }));
  router.post("/signals/:id/prepare",handle(req => {
    if (!req.body || Object.keys(req.body).some(k=>!["lots","stopLossAmount"].includes(k))) throw new Error("Only lots and stop-loss amount may change");
    return manager.prepare(req.params.id,req.body);
  }));
  router.delete("/signals/:id",handle(req => manager.deleteProposal(req.params.id)));
  router.post("/signals/:id/reject",handle(req => manager.reject(req.params.id)));
  router.post("/signals/:id/revalidate",handle(req => manager.revalidate(req.params.id)));
  return router;
}
module.exports = { createRoutes };
