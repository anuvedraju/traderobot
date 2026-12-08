const fs = require("fs");
class TelegramListener {
  constructor() { this.client = null; this.handlers = []; }
  async start(channelId, onMessage, onInvalidation, onStatus) {
    if (this.client) return;
    const channels = [...new Set(Array.isArray(channelId) ? channelId : [channelId])];
    if (!channels.length || channels.some(id=>typeof id!=='string'||!/^\-100\d+$/.test(id))) throw new Error('Configure Telegram group IDs');
    const { TelegramClient, utils } = require("telegram");
    const { StringSession } = require("telegram/sessions");
    const { NewMessage } = require("telegram/events");
    const { EditedMessage } = require("telegram/events/EditedMessage");
    const { DeletedMessage } = require("telegram/events/DeletedMessage");
    const file = process.env.TELEGRAM_SESSION_FILE;
    if (!file || (fs.statSync(file).mode & 0o077)) throw new Error("Telegram session file must be private (chmod 600)");
    const apiId = Number(process.env.TELEGRAM_API_ID);
    if (!Number.isInteger(apiId) || !process.env.TELEGRAM_API_HASH) throw new Error("Telegram API credentials missing");
    const client = new TelegramClient(new StringSession(fs.readFileSync(file,"utf8").trim()), apiId,
      process.env.TELEGRAM_API_HASH, { connectionRetries: 5, autoReconnect: true });
    // GramJS logs can include connection details; suppress library output.
    client.setLogLevel("none"); this.client = client;
    try {
      onStatus("Connecting"); await client.connect();
      if (!await client.isUserAuthorized()) throw new Error("Backend Telegram authentication required");
      const dialogs = await client.getDialogs({ limit: 500 });
      for (const id of channels) {
        const entity = dialogs.find(d => d.entity && utils.getPeerId(d.entity).toString() === id)?.entity;
        if (!entity) throw new Error("Configured Telegram source could not be verified");
      }
      const safe = handler => event => Promise.resolve().then(() => handler(event)).catch(() => onStatus("Error"));
      // Include self-sent posts as well as incoming analyst posts in the verified source.
      const handlers = [
        [safe(event => { if (!channels.includes(event.chatId?.toString())) return;
          return onMessage({ telegramChatId: event.chatId.toString(), telegramMessageId: String(event.message.id),
            rawMessage: event.message.message, receivedAt: new Date(event.message.date * 1000).toISOString() }); }), new NewMessage({ chats: channels })],
        [safe(event => { if (channels.includes(event.chatId?.toString())) return onInvalidation(event.chatId.toString(), [String(event.message.id)], "Telegram message edited"); }), new EditedMessage({ chats: channels })],
        [safe(event => { if (channels.includes(event.chatId?.toString())) return onInvalidation(event.chatId.toString(), event.deletedIds.map(String), "Telegram message withdrawn"); }), new DeletedMessage({})],
      ];
      // GramJS stringifies chat filters. Passing a Channel object becomes
      // "[object Object]", which fails outside its callback error handler.
      // Resolve numeric-ID filters here so errors stay inside startup cleanup.
      for (const [,builder] of handlers) await builder.resolve(client);
      this.handlers = handlers;
      for (const [handler,builder] of handlers) client.addEventHandler(handler,builder);
      onStatus("Connected");
      this.timer = setInterval(() => onStatus(client.connected ? "Connected" : "Disconnected"), 3000); this.timer.unref();
    } catch (err) { await this.stop(); throw err; }
  }
  async stop() {
    clearInterval(this.timer);
    const client = this.client; this.client = null;
    if (client) {
      for (const [handler,builder] of this.handlers) client.removeEventHandler(handler,builder);
      this.handlers = []; await client.destroy();
    }
  }
}
module.exports = { TelegramListener };
