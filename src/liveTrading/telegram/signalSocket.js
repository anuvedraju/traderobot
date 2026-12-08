const crypto = require("crypto");
const ROOM = "telegram:authorized";
function authorized(socket) {
  const expected = process.env.FRONTEND_API_AUTH_KEY;
  const provided = socket.handshake.auth?.apiKey;
  if (!expected || typeof provided !== "string") return false;
  const a=Buffer.from(expected), b=Buffer.from(provided);
  return a.length === b.length && crypto.timingSafeEqual(a,b);
}
function bindSocket(io,manager) {
  const handlers = new Map();
  const remove = socket => {
    const registered = handlers.get(socket);
    if (!registered) return;
    socket.off("telegram:sync", registered.sync);
    socket.off("disconnect", registered.disconnect);
    socket.leave(ROOM); handlers.delete(socket);
  };
  const join = socket => {
    if (handlers.has(socket)) return;
    const sync = () => {
      try {
      if (!authorized(socket)) { socket.leave(ROOM); return; }
      socket.join(ROOM);
      socket.emit("telegram:status",manager.status());
      if(manager.automation)socket.emit("telegram:automationStatus",manager.automation.status());
      socket.emit("telegram:settingsUpdated",manager.store.settings());
      socket.emit("telegram:pendingSignals",manager.store.visibleList());
      } catch (_) {
        try { socket.emit("telegram:error", { error: "Telegram synchronization unavailable; retry shortly." }); } catch (_) {}
      }
    };
    const disconnect = () => remove(socket);
    handlers.set(socket, { sync, disconnect });
    socket.on("telegram:sync", sync); socket.on("disconnect", disconnect);
  };
  io.on("connection",join);
  // Clients may already be connected while the plugin waits for a restart lease.
  for (const socket of io.sockets.sockets.values()) join(socket);
  return { emit(event,data) {
    // Recheck access before sending; clients cannot join the room via user input.
    for (const socket of io.sockets.sockets.values()) if (socket.rooms.has(ROOM) && !authorized(socket)) socket.leave(ROOM);
    io.to(ROOM).emit(event,data);
  }, close() { io.off("connection",join); for (const socket of [...handlers.keys()]) remove(socket); } };
}
module.exports = { bindSocket };
