const { TelegramWorkerClient } = require("./telegramWorkerClient");
class TelegramListener {
  constructor({ Worker = TelegramWorkerClient } = {}) { this.Worker = Worker; this.worker = null; }
  async start(channelId, onMessage, onInvalidation, onStatus) {
    if (this.worker && !this.worker.closed) return;
    const worker = new this.Worker("listener", undefined, {
      onEvent: (event, data) => {
        if (this.worker !== worker) return;
        if (event === "message") return onMessage(data);
        if (event === "invalidation") return onInvalidation(data.chat, data.ids, data.reason);
        if (event === "status") return onStatus(data);
      },
      onFailure: () => { if (this.worker === worker) onStatus("Error"); },
    });
    this.worker = worker;
    try { await worker.invoke("start", [channelId]); }
    catch (error) { if (this.worker === worker) this.worker = null; await worker.close(); throw error; }
  }
  async stop() { const worker = this.worker; this.worker = null; if (worker) await worker.close(); }
}
module.exports = { TelegramListener };
