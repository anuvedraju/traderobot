// Telegram runs here, never inside the broker/trade-management process.
let runtime;
let kind;
const send = message => { if (process.connected) { try { process.send(message, () => {}); } catch (_) {} } };
function safeError(error) {
  return { errorMessage: typeof error?.errorMessage === "string" ? error.errorMessage.slice(0, 100) : undefined,
    code: typeof error?.code === "string" ? error.code.slice(0, 60) : undefined,
    seconds: Number.isFinite(error?.seconds) ? error.seconds : undefined,
    message: /^Request was unsuccessful \d+ time\(s\)$/.test(error?.message || "") ? error.message : "Telegram worker operation failed" };
}
process.on("message", async message => {
  if (!message || !Number.isInteger(message.id)) return;
  const { id, method, args = [] } = message;
  try {
    let result;
    if (method === "initialize") {
      if (runtime) throw new Error("Already initialized");
      kind = args[0];
      runtime = kind === "listener" ? new (require("./telegramListenerRuntime").TelegramListener)() :
        kind === "auth" ? require("./telegramAuthRuntime").defaultClient(args[1]) : null;
      if (!runtime) throw new Error("Unknown Telegram worker kind");
    } else if (method === "shutdown") {
      if (runtime) await (kind === "listener" ? runtime.stop() : runtime.destroy());
      send({ id, result: null }); process.exit(0); return;
    } else if (kind === "listener" && method === "start") {
      await runtime.start(args[0], data => {
        if (typeof data.rawMessage === "string" && data.rawMessage.length <= 8000) send({ event: "message", data });
      }, (chat, ids, reason) => send({ event: "invalidation", data: { chat, ids, reason } }),
      status => send({ event: "status", data: status }));
    } else if (kind === "auth" && ["connect", "sendCode", "signIn", "password", "authorized"].includes(method)) {
      result = await runtime[method](...args);
      // Session material crosses backend-only IPC after confirmed authorization.
      if (["signIn", "password"].includes(method) && result?.authenticated === true) result = { ...result, session: runtime.session() };
    } else throw new Error("Unknown Telegram worker operation");
    send({ id, result });
  } catch (error) { send({ id, error: safeError(error) }); }
});
process.on("disconnect", () => process.exit(0));
// Intentionally no uncaughtException/unhandledRejection suppression. Fatal errors
// terminate this child; the parent observes exit and contains the failure.
