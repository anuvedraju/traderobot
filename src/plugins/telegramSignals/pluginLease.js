async function acquireLease(store, owner, { timeoutMs = 32000, intervalMs = 250, now = Date.now,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  const deadline = now() + timeoutMs;
  while (true) {
    try { store.lease(owner); return; }
    catch (error) {
      if (error.code !== "TELEGRAM_LEASE_BUSY" || now() >= deadline) throw error;
      await sleep(Math.min(intervalMs, deadline - now()));
    }
  }
}
module.exports = { acquireLease };
