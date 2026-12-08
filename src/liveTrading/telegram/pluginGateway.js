const { requireFrontendApiKey } = require("../../common/middleware/requireFrontendApiKey");
function markUnavailable(app, error) {
  let errorMessage = "Telegram Signals could not start. Check backend configuration and restart the backend.";
  if (error?.code === "TELEGRAM_LEASE_BUSY") errorMessage = "Another backend process owns the Telegram listener. Stop the duplicate process before restarting.";
  else if (error?.code === "ERR_DLOPEN_FAILED" || error?.code === "MODULE_NOT_FOUND") errorMessage = "Telegram dependencies could not load. Install backend dependencies using the same Node version that runs the server.";
  else if (["EACCES", "EPERM", "SQLITE_CANTOPEN", "SQLITE_READONLY"].includes(error?.code)) errorMessage = "Telegram database is not writable. Check TELEGRAM_DATABASE_FILE and backend directory permissions.";
  app.locals.telegramSignals = { ready: false, error: errorMessage };
}
function gateway(app) {
  return (req, res, next) => requireFrontendApiKey(req, res, () => {
    const state = app.locals.telegramSignals;
    if (state?.ready) return next();
    res.set("Retry-After", "2");
    return res.status(503).json({ error: state?.error || "Telegram Signals is starting; retry shortly.", retryable: !state?.error });
  });
}
module.exports = { gateway, markUnavailable };
