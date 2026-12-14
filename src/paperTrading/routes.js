const express = require('express');
const { getRuntime } = require('./runtime');
function routes() {
  const router = express.Router();
  router.use((req,res,next) => {
    const header = req.get?.('x-execution-mode');
    if ((req.body?.execution_mode ?? header) !== 'PAPER' || (header != null && header !== 'PAPER')) return res.status(400).json({ success:false,error:'PAPER execution mode required' });
    next();
  });
  const route = fn => async (req,res) => {
    let runtime;
    try { runtime = getRuntime(); res.json({ success:true,data:await fn(req,runtime) }); }
    catch (error) {
      if (runtime && !runtime.engine.fault) {
        try { runtime.engine.transaction(() => runtime.engine.log('API_REJECTED', { path: req.path, reason: error.message })); }
        catch (_) { /* A failed audit write also halts the engine. */ }
      }
      res.status(409).json({ success:false,error:error.message });
    }
  };
  router.get('/state', route((_,r) => r.engine.snapshot()));
  router.get('/contracts', route(async req => {
    const {loadScripMaster}=require('../common/services/instrumentMaster');
    return require('./contracts').searchPaperContracts(await loadScripMaster(),req.query.q);
  }));
  router.post('/watch', route(async (req,r) => { const c=await r.contract(req.body.exchange,req.body.symboltoken); r.watch(c); return c; }));
  router.post('/orders', route((req,r) => r.place(req.body)));
  router.post('/orders/:id/modify', route((req,r) => r.engine.execution.modify({ ...req.body, orderid:req.params.id })));
  router.post('/orders/:id/cancel', route((req,r) => r.engine.execution.cancel({ ...req.body, orderid:req.params.id })));
  router.post('/positions/:id/sell', route((req,r) => r.engine.positionSell(req.params.id,req.body)));
  router.post('/positions/:id/close', route((req,r) => r.engine.close(req.params.id)));
  router.post('/positions/:id/risk', route((req,r) => r.engine.risk(req.params.id,req.body.patch || {})));
  router.post('/settings', route((req,r) => r.engine.configure(req.body.settings || {})));
  router.post('/history/clear', route((req,r) => r.engine.clearHistory()));
  router.post('/reset', route((req,r) => r.engine.reset(req.body.capital,req.body.confirmation)));
  router.post('/signals/:id/execute', route((req,r) => r.executeSignal(req.params.id,false,req.body)));
  router.post('/signals/:id/prepare', route((req,r)=>r.prepareSignal(req.params.id,true)));
  router.post('/signals/:id/reject', route((req,r)=>r.signalAction(req.params.id,'reject')));
  router.post('/signals/:id/delete', route((req,r)=>r.signalAction(req.params.id,'delete')));
  return router;
}
module.exports = { routes };
