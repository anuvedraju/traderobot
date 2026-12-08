// Explicit mode dispatch: a failed adapter never falls through to another mode.
function executionInterface(mode, adapter) {
  if (!['LIVE', 'PAPER'].includes(mode)) throw new Error('Invalid execution mode');
  return Object.freeze(Object.fromEntries(['place', 'modify', 'cancel'].map(action => [action, input => {
    if (input?.execution_mode !== mode) throw new Error(`Expected ${mode} execution mode`);
    if (mode === 'LIVE' && [input.orderid, input.entry_orderid, input.token, input.symboltoken, input.positionId, input.id].some(id => String(id || '').startsWith('PAPER-'))) throw new Error('Paper identity forbidden in live execution');
    if (typeof adapter[action] !== 'function') throw new Error('Execution action unavailable');
    return adapter[action](input);
  }])));
}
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
module.exports = { executionInterface, liveRequestGuard };
