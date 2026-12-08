const crypto = require("crypto");
const { SignalStore } = require("../liveTrading/telegram/signalStore");
const { InstrumentResolver } = require("../common/telegram/instrumentResolver");
const { TelegramListener } = require("../common/telegram/telegramClient");
const { SignalManager } = require("../liveTrading/telegram/signalManager");
const { createRoutes } = require("../liveTrading/telegram/signalRoutes");
const { TelegramSetup } = require("../common/telegram/telegramSetup");
const { createSetupRoutes } = require("../common/telegram/telegramSetupRoutes");
const { bindSocket } = require("../liveTrading/telegram/signalSocket");
const { acquireLease } = require("../common/telegram/pluginLease");
const { markUnavailable } = require("../liveTrading/telegram/pluginGateway");
const { ProposalPush } = require("../liveTrading/telegram/pushNotifications");
let instance;
let initializing;
async function boot({ app, io, instrumentService, database } = {}) {
  app.locals.telegramSignals = { ready: false };
  let store, owner, manager, setup, socket, heartbeat, heartbeatError, push;
  try {
    store = database || new SignalStore(process.env.TELEGRAM_DATABASE_FILE || undefined);
    owner = crypto.randomUUID();
    await acquireLease(store, owner);
    manager = new SignalManager({ store, resolver: instrumentService || new InstrumentResolver(), listener: new TelegramListener() });
    manager.assertOwnership = () => store.lease(owner);
    try { manager.automation = require("../liveTrading/automation/runtime").createAutomation(manager); }
    catch (_) { console.error('Automated entries unavailable; Telegram manual approval remains active'); }
    setup = new TelegramSetup({ manager });
    heartbeat = setInterval(() => {
      try { store.lease(owner); }
      catch (error) {
        heartbeatError = error; push?.close(); clearInterval(heartbeat); markUnavailable(app, error);
        manager.disable().catch(() => {}); setup.shutdown().catch(() => {}); return;
      }
      manager.tick().catch(() => {});
      manager.automation?.tick().catch(() => {});
    }, 1000); heartbeat.unref();
    await manager.initialize();
    if (heartbeatError) throw heartbeatError;
    manager.assertOwnership();
    socket = bindSocket(io, manager);
    push = new ProposalPush(store); push.start(); manager.push = push;
    manager.emit = (event, data) => {
      if(event==='telegram:sourceInvalidated'){
        try{require('../paperTrading/runtime').getRuntime().invalidate(data.id);}catch(error){console.error('Paper source invalidation:',error.message);}
        return;
      }
      if(['telegram:status','telegram:settingsUpdated'].includes(event)){
        try{require('../paperTrading/runtime').getRuntime().setTelegramReady(manager.connection==='Connected'&&!manager.listenerFaulted&&!manager.closed&&manager.store.settings().enabled);}catch(error){console.error('Paper Telegram readiness:',error.message);}
      }
      socket.emit(event, data);
      if (event === "telegram:newSignal" || event === "telegram:signalUpdated") {
        try { const paper = require("../paperTrading/runtime").getRuntime(); if (event === "telegram:newSignal" || data.invalidated) paper.observe(data); }
        catch (error) { console.error("Paper signal intake:", error.message); }
      }
      if (event === 'telegram:newSignal') {
        try { push.enqueue(data); } catch (_) { console.warn('[Push] Could not queue proposal'); }
      }
    };
    try{require('../paperTrading/runtime').getRuntime().setTelegramReady(manager.connection==='Connected'&&!manager.listenerFaulted&&manager.store.settings().enabled);}catch(_){}
    app.use("/api/plugins/telegram/setup", createSetupRoutes(setup));
    app.use("/api/plugins/telegram", createRoutes(manager));
    instance = {
      async enable() { return manager.updateSettings({ enabled: true }); },
      async disable() { return manager.updateSettings({ enabled: false }); },
      getStatus: () => manager.status(),
      async shutdown() {
        app.locals.telegramSignals = { ready: false, error: "Telegram Signals has shut down." };
        manager.closed = true;
        try{require('../paperTrading/runtime').getRuntime().setTelegramReady(false);}catch(_){}
        await manager.automation?.close(); push?.close(); clearInterval(heartbeat); await setup.shutdown(); await manager.queue; await manager.disable();
        while (manager.busy) await new Promise(resolve => setTimeout(resolve, 25));
        socket.close(); store.releaseLease(owner);
        // Process-final: keep the store open for requests already in progress.
      },
      manager,
    };
    app.locals.telegramSignals = { ready: true };
    return instance;
  } catch (error) {
    clearInterval(heartbeat); push?.close();
    if (manager) { manager.closed = true; await manager.automation?.close(); await manager.disable().catch(() => {}); }
    if (setup) await setup.shutdown().catch(() => {});
    socket?.close();
    if (store) { try { store.releaseLease(owner); store.db.close(); } catch (_) { /* Do not log runtime data. */ } }
    markUnavailable(app, error); throw error;
  }
}
function initialize(options) {
  if (instance) return Promise.resolve(instance);
  if (initializing) return initializing;
  initializing = boot(options).finally(() => { initializing = null; });
  return initializing;
}
module.exports = { initialize, enable: () => instance.enable(), disable: () => instance.disable(),
  getManager: () => instance?.manager, getStatus: () => instance?.getStatus(), shutdown: () => instance?.shutdown() };
