const { fork } = require("child_process");
const path = require("path");
class TelegramWorkerClient {
  constructor(kind, credentials, { spawn = fork, onEvent = () => {}, onFailure = () => {}, timeoutMs = 30000 } = {}) {
    Object.assign(this, { onEvent, onFailure, timeoutMs });
    this.pending = new Map(); this.sequence = 0; this.closed = false; this.stopping = false;
    const env = {};
    for (const key of ["PATH", "HOME", "TMPDIR", "TEMP", "TMP", "SYSTEMROOT", "TELEGRAM_API_ID", "TELEGRAM_API_HASH", "TELEGRAM_SESSION_FILE"]) {
      if (process.env[key] !== undefined) env[key] = process.env[key];
    }
    this.child = spawn(path.join(__dirname, "telegramWorker.cjs"), [], { env, execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"] });
    this.child.on("message", message => {
      if (this.closed || !message) return;
      if (message.event) {
        Promise.resolve().then(() => this.onEvent(message.event, message.data)).catch(() => { this.fail(); this.child.kill(); }); return;
      }
      const pending = this.pending.get(message.id); if (!pending) return;
      this.pending.delete(message.id); clearTimeout(pending.timer);
      if (message.error) pending.reject(Object.assign(new Error("Telegram worker operation failed"), message.error));
      else pending.resolve(message.result);
    });
    this.child.on("error", () => this.fail());
    this.child.on("exit", () => this.fail());
    this.child.on("disconnect", () => { this.fail(); if (!this.stopping) this.child.kill(); });
    this.ready = this.call("initialize", [kind, credentials]);
    // Observe initialization rejection immediately, even before the caller awaits it.
    this.ready.catch(() => {});
  }
  notifyFailure() { try { this.onFailure(); } catch (_) {} }
  fail() {
    if (this.closed) return;
    this.closed = true;
    for (const { reject, timer } of this.pending.values()) { clearTimeout(timer); reject(new Error("Telegram worker stopped; reconnect Telegram setup or listener")); }
    this.pending.clear();
    if (!this.stopping) this.notifyFailure();
  }
  call(method, args = []) {
    if (this.closed) return Promise.reject(new Error("Telegram worker is not available"));
    return new Promise((resolve, reject) => {
      const id = ++this.sequence;
      const timer = setTimeout(() => { this.pending.delete(id); reject(Object.assign(new Error("Telegram worker timed out"), { code: "ETIMEDOUT" })); this.fail(); this.child.kill(); }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.child.send({ id, method, args }, error => { if (error) this.fail(); });
      } catch (_) { this.fail(); }
    });
  }
  async invoke(method, args = []) { await this.ready; return this.call(method, args); }
  async close() {
    this.stopping = true;
    if (!this.closed) { this.fail(); this.child.kill(); }
  }
}
function createAuthClient(credentials, options) {
  const worker = new TelegramWorkerClient("auth", credentials, options);
  let session = null;
  const authorize = async (method, args) => {
    const result = await worker.invoke(method, args);
    if (result?.authenticated === true && typeof result.session === "string") session = result.session;
    return { authenticated: result?.authenticated === true };
  };
  return {
    connect: () => worker.invoke("connect"), sendCode: phone => worker.invoke("sendCode", [phone]),
    signIn: (phone, hash, code) => authorize("signIn", [phone, hash, code]),
    password: password => authorize("password", [password]), authorized: () => worker.invoke("authorized"),
    session: () => session, destroy: async () => { session = null; await worker.close(); },
  };
}
module.exports = { TelegramWorkerClient, createAuthClient };
