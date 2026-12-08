/** Own one transport, one retry, and one heartbeat per feed. No SDK hidden retries. */
function createReconnectingSocket({ WebSocket, url, options, onOpen, onMessage, onDown, onUnauthorized,
  logger = console, retryMin = 500, retryMax = 5000, heartbeatMs = 10000, staleMs = 25000 }) {
  let socket, retry, heartbeat, deadline, opening, finishOpening;
  let stopped = false, failures = 0, lastMessage = 0;
  const clearTimers = () => {
    clearTimeout(deadline); clearInterval(heartbeat);
    deadline = heartbeat = undefined;
  };
  const schedule = () => {
    if (stopped || retry) return;
    // Keep the first recovery quick; bound repeated failures to avoid a tight loop.
    const delay = Math.min(retryMax, retryMin * 2 ** Math.min(failures++, 6));
    retry = setTimeout(() => { retry = undefined; void connect(); }, delay);
    retry.unref?.();
  };
  function connect() {
    if (stopped) return Promise.resolve();
    if (opening) return opening;
    if (socket?.readyState === WebSocket.OPEN) return Promise.resolve();
    opening = new Promise(resolve => { finishOpening = resolve; });
    const attempt = opening;
    let current;
    const settle = () => { const done = finishOpening; opening = finishOpening = undefined; done?.(); };
    const fail = error => {
      if (socket !== current || stopped) return;
      socket = undefined;
      clearTimers();
      // Keep the error listener attached: terminate can emit a final async error.
      try { current?.terminate(); } catch (_) {}
      onDown?.();
      if (error) logger.warn('Feed transport interrupted:', error.message || 'connection closed');
      settle();
      schedule();
    };
    try {
      current = new WebSocket(url, { ...options, handshakeTimeout: 8000 });
      socket = current;
      deadline = setTimeout(() => fail(new Error('Connection handshake timed out')), 8000);
      deadline.unref?.();
      current.on('open', () => {
        if (socket !== current || stopped) return;
        clearTimeout(deadline); deadline = undefined;
        failures = 0; lastMessage = Date.now();
        heartbeat = setInterval(() => {
          if (socket !== current) return;
          if (Date.now() - lastMessage > staleMs) return fail(new Error('Heartbeat response timed out'));
          try {
            current.send('ping', error => { if (error) fail(error); });
            // Protocol ping/pong also detects liveness if an upstream endpoint
            // uses control frames rather than textual heartbeat replies.
            current.ping?.('ping', error => { if (error) fail(error); });
          }
          catch (error) { fail(error); }
        }, heartbeatMs);
        heartbeat.unref?.();
        try { onOpen?.(); } catch (error) { fail(error); }
        settle();
      });
      current.on('pong', () => { if (socket === current) lastMessage = Date.now(); });
      current.on('message', (message, isBinary) => {
        if (socket !== current || stopped) return;
        lastMessage = Date.now();
        if (message.toString().trim() === 'pong') return;
        try { onMessage?.(message, isBinary); }
        catch (error) { logger.warn('Ignored invalid feed message:', error.message); }
      });
      current.on('close', () => fail());
      current.on('error', fail);
      current.on('unexpected-response', (request, response) => {
        // ws leaves this response to the listener; drain/abort it before retrying.
        if (socket !== current || stopped) return;
        response.resume?.(); request.abort?.();
        fail(new Error(`Feed handshake rejected (${response.statusCode})`));
        if ([401, 403].includes(response.statusCode)) {
          Promise.resolve().then(() => onUnauthorized?.()).catch(error =>
            logger.warn('Feed session refresh failed:', error.message));
        }
      });
    } catch (error) { fail(error); }
    return attempt;
  }
  return {
    connect,
    reconnect() {
      if (socket) socket.emit('error', new Error('Feed session rejected'));
      else schedule();
    },
    send(message) {
      if (!socket || socket.readyState !== WebSocket.OPEN) throw new Error('Feed is disconnected');
      const current = socket;
      try {
        current.send(message, error => {
          // A failed write must drive the same close/error recovery path.
          if (error && socket === current) current.emit('error', error);
        });
      } catch (error) {
        current.emit('error', error);
        throw error;
      }
    },
    stop() {
      stopped = true;
      clearTimeout(retry); retry = undefined; clearTimers();
      const current = socket; socket = undefined;
      try { current?.terminate(); } catch (_) {}
      const done = finishOpening; opening = finishOpening = undefined; done?.();
    },
  };
}
module.exports = { createReconnectingSocket };
