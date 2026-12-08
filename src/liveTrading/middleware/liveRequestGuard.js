function liveRequestGuard(req, res, next) {
  const input = req.body || {};
  const header = req.get?.('x-execution-mode');
  const mode = input.execution_mode ?? header;
  if (mode !== 'LIVE' || (header != null && header !== 'LIVE') ||
      [input.orderid, input.entry_orderid, input.token, input.symboltoken, input.positionId, input.id].some(id => String(id || '').startsWith('PAPER-'))) {
    return res.status(400).json({ success: false, error: 'Live routes accept LIVE execution only' });
  }
  next();
}
module.exports={liveRequestGuard};
