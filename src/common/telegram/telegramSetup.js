const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

class SetupError extends Error {
  constructor(message, status = 409) { super(message); this.status = status; }
}
function failure(message, status = 409) { return new SetupError(message, status); }
function defaultClient(credentials) {
  return require("./telegramWorkerClient").createAuthClient(credentials);
}

class TelegramSetup {
  constructor({ manager, env = process.env, clientFactory = defaultClient, now = Date.now, ttlMs = 300000, timeoutMs = 20000 }) {
    Object.assign(this, { manager, env, clientFactory, now, ttlMs, timeoutMs });
    this.flow = null; this.completed = null; this.busy = false; this.closed = false; this.starts = []; this.cooldownUntil = 0;
  }
  configuration() {
    const apiId = Number(this.env.TELEGRAM_API_ID), apiHash = this.env.TELEGRAM_API_HASH?.trim();
    if (!Number.isInteger(apiId) || apiId <= 0 || !apiHash || !this.env.TELEGRAM_SESSION_FILE) throw failure("Configure TELEGRAM_API_ID, TELEGRAM_API_HASH and TELEGRAM_SESSION_FILE on the backend", 503);
    return { apiId, apiHash };
  }
  status() {
    let configured = true;
    try { this.configuration(); } catch (_) { configured = false; }
    return { configured, sessionSaved: Boolean(this.env.TELEGRAM_SESSION_FILE && fs.existsSync(this.env.TELEGRAM_SESSION_FILE)),
      listenerEnabled: this.manager.store.settings().enabled };
  }
  guard() {
    if (this.closed || this.manager.closed) throw failure("Telegram setup is shutting down");
    if (this.manager.store.settings().enabled) throw failure("Disable Receive Telegram Signals and save settings before authenticating");
    this.manager.assertOwnership?.();
  }
  async discard(flow = this.flow) {
    if (this.flow === flow) this.flow = null;
    if (!flow) return;
    clearTimeout(flow.timer);
    // Drop references even if the Telegram transport takes time to disconnect.
    flow.phone = null; flow.hash = null;
    try { await Promise.race([flow.client.destroy(), new Promise(resolve => { const t = setTimeout(resolve, 1000); t.unref(); })]); } catch (_) { /* Do not log authentication errors or payloads. */ }
  }
  async operation(fn) {
    if (this.busy) throw failure("Another Telegram setup request is in progress");
    this.busy = true;
    let timer;
    try {
      this.guard();
      return await Promise.race([fn(), new Promise((_, reject) => {
        timer = setTimeout(() => reject(failure("Telegram setup request timed out; start again", 504)), this.timeoutMs);
      })]);
    } catch (error) {
      if (error.status === 504) await this.discard();
      throw this.safeError(error);
    } finally { clearTimeout(timer); this.busy = false; }
  }
  async start({ phoneNumber, replaceSession = false }) {
    return this.operation(async () => {
      if (typeof phoneNumber !== "string" || !/^\+[1-9]\d{6,14}$/.test(phoneNumber)) throw failure("Enter your phone number with country code, for example +919876543210", 400);
      if (typeof replaceSession !== "boolean") throw failure("Invalid session replacement choice", 400);
      if (this.now() < this.cooldownUntil) throw failure("Telegram requires a wait before another login attempt", 429);
      this.starts = this.starts.filter(at => this.now() - at < 600000);
      if (this.starts.length >= 3) throw failure("Too many login starts; wait ten minutes before trying again", 429);
      const credentials = this.configuration(), file = this.env.TELEGRAM_SESSION_FILE;
      if (fs.existsSync(file) && !replaceSession) throw failure("A session already exists. Select Replace saved session to authenticate again");
      await this.discard(); this.guard(); this.completed = null; this.starts.push(this.now());
      const flow = { id: crypto.randomUUID(), phone: phoneNumber, hash: null, step: "STARTING", attempts: 0,
        expiresAt: this.now() + this.ttlMs, client: this.clientFactory(credentials), file, replaceSession };
      this.flow = flow;
      flow.stage = "CONNECTING";
      flow.timer = setTimeout(() => { if (this.flow === flow) this.discard().catch(() => {}); }, this.ttlMs); flow.timer.unref();
      try {
        await flow.client.connect(); this.ensure(flow);
        flow.stage = "SENDING_CODE";
        const sent = await flow.client.sendCode(phoneNumber); this.ensure(flow);
        if (!sent?.phoneCodeHash) throw failure("Telegram did not return a login challenge; start again");
        flow.hash = sent.phoneCodeHash; flow.step = "CODE_REQUIRED";
        return { flowId: flow.id, step: flow.step, expiresAt: flow.expiresAt, delivery: sent.isCodeViaApp ? "TELEGRAM_APP" : "TELEGRAM" };
      } catch (error) { await this.discard(flow); throw this.safeError(error, flow.stage); }
    });
  }
  ensure(flow) {
    this.guard();
    if (this.flow !== flow || this.now() >= flow.expiresAt) throw failure("Login attempt expired or was cancelled; start again", 410);
  }
  async verify({ flowId, code, password }, step) {
    return this.operation(async () => {
      if (this.completed && this.completed.id === flowId && this.now() < this.completed.expiresAt) return { step: "AUTHENTICATED", sessionSaved: true };
      const flow = this.flow;
      if (!flow || typeof flowId !== "string" || flow.id !== flowId) throw failure("Login attempt expired or was cancelled; start again", 410);
      this.ensure(flow);
      if (flow.step !== step) throw failure("Login step changed; use the current authentication step");
      if (step === "CODE_REQUIRED" && (typeof code !== "string" || !/^\d{4,8}$/.test(code))) throw failure("Enter the numeric Telegram login code", 400);
      if (step === "PASSWORD_REQUIRED" && (typeof password !== "string" || !password.length || password.length > 1024)) throw failure("Enter your Telegram 2FA password", 400);
      try {
        flow.stage = step === "PASSWORD_REQUIRED" ? "VERIFYING_PASSWORD" : "VERIFYING_CODE";
        const result = step === "CODE_REQUIRED" ? await flow.client.signIn(flow.phone, flow.hash, code) : await flow.client.password(password);
        this.ensure(flow);
        // auth.Authorization is already Telegram's confirmation. A second GetState
        // request can fail after login and must not discard a valid new session.
        // Legacy injected adapters may explicitly supply their own authorization check.
        const authenticated = result?.authenticated === true ||
          (result?.authenticated === undefined && this.flow === flow && await flow.client.authorized?.());
        if (!authenticated) throw failure("This login did not authenticate an existing Telegram account");
        return this.complete(flow);
      } catch (error) {
        if (error.errorMessage === "SESSION_PASSWORD_NEEDED" && step === "CODE_REQUIRED") {
          this.ensure(flow); flow.step = "PASSWORD_REQUIRED";
          return { flowId: flow.id, step: flow.step, expiresAt: flow.expiresAt };
        }
        const safe = this.safeError(error, flow.stage);
        flow.attempts++;
        if (flow.attempts >= 5 || !["PHONE_CODE_INVALID", "PASSWORD_HASH_INVALID"].includes(error.errorMessage)) await this.discard(flow);
        throw safe;
      }
    });
  }
  complete(flow) {
    this.ensure(flow);
    flow.stage = "SAVING_SESSION";
    this.save(flow);
    // Record completion before cleanup. A lost HTTP response can be retried with
    // the same challenge without repeating signIn/2FA or creating another session.
    this.completed = { id: flow.id, expiresAt: this.now() + this.ttlMs };
    this.discard(flow).catch(() => {});
    return { step: "AUTHENTICATED", sessionSaved: true };
  }
  save(flow) {
    this.ensure(flow);
    const session = flow.client.session();
    if (typeof session !== "string" || !session.length) throw failure("Telegram session could not be saved");
    const directory = path.dirname(flow.file), temporary = `${flow.file}.${crypto.randomUUID()}.tmp`;
    let fd;
    try {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      fd = fs.openSync(temporary, "wx", 0o600);
      fs.writeFileSync(fd, session); fs.fsyncSync(fd); fs.closeSync(fd); fd = null;
      if (flow.replaceSession) fs.renameSync(temporary, flow.file);
      else { fs.linkSync(temporary, flow.file); fs.unlinkSync(temporary); }
    } catch (_) { throw failure("Telegram accepted the login, but the backend could not save the session file. Check TELEGRAM_SESSION_FILE and the service user's directory permissions"); }
    finally {
      // Cleanup must not turn a successfully saved session into a reported login failure.
      try { if (fd != null) fs.closeSync(fd); if (fs.existsSync(temporary)) fs.unlinkSync(temporary); } catch (_) { /* No credential logging. */ }
    }
  }
  safeError(error, stage) {
    if (error instanceof SetupError) return error;
    const type = error.errorMessage || "";
    if (/^FLOOD_WAIT/.test(type) || Number.isFinite(error.seconds)) {
      this.cooldownUntil = this.now() + Math.max(60, Math.min(Number(error.seconds) || 600, 86400)) * 1000;
      return failure("Telegram requires a wait before another login attempt", 429);
    }
    // Only known codes map to diagnostics. Never echo an RPC message, stack or request payload.
    const messages = {
      PHONE_CODE_INVALID: "Incorrect Telegram login code",
      PHONE_CODE_EXPIRED: "Telegram login code expired; start again",
      PHONE_CODE_HASH_EMPTY: "Telegram login challenge is missing; start again",
      PHONE_CODE_HASH_INVALID: "Telegram login challenge is invalid; start again",
      PHONE_NUMBER_INVALID: "Telegram rejected this phone number; include the country code",
      PHONE_NUMBER_BANNED: "Telegram has restricted this phone number (PHONE_NUMBER_BANNED)",
      PHONE_NUMBER_UNOCCUPIED: "This phone number does not have an existing Telegram account",
      PHONE_NUMBER_APP_SIGNUP_FORBIDDEN: "Telegram does not allow account signup through this app; use an existing account",
      PASSWORD_HASH_INVALID: "Incorrect Telegram 2FA password",
      API_ID_INVALID: "Telegram rejected TELEGRAM_API_ID / TELEGRAM_API_HASH (API_ID_INVALID). Check the matching credentials from my.telegram.org/apps and restart the backend",
      API_ID_PUBLISHED_FLOOD: "Telegram has blocked this application's API credentials (API_ID_PUBLISHED_FLOOD)",
      API_ID_FLOOD: "Telegram has rate limited this application's API credentials (API_ID_FLOOD)",
      AUTH_RESTART: "Telegram requested a fresh authentication attempt; start again",
      UPDATE_APP_TO_LOGIN: "Telegram requires a newer client library to log in (UPDATE_APP_TO_LOGIN)",
      SMS_CODE_CREATE_FAILED: "Telegram could not deliver a login code (SMS_CODE_CREATE_FAILED); try again later",
      PHONE_NUMBER_FLOOD: "Telegram has limited login-code requests for this phone number; wait before trying again",
      PHONE_PASSWORD_FLOOD: "Telegram has limited authentication attempts; wait before trying again",
    };
    if (["PHONE_NUMBER_FLOOD", "PHONE_PASSWORD_FLOOD", "API_ID_FLOOD"].includes(type)) {
      this.cooldownUntil = this.now() + 600000;
      return failure(messages[type], 429);
    }
    if (messages[type]) return failure(messages[type]);
    if (["ECONNREFUSED", "ECONNRESET", "ENETUNREACH", "EHOSTUNREACH", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT"].includes(error.code)) {
      return failure("Could not connect to Telegram; check the backend network, VPN/proxy and firewall", 503);
    }
    if (/^Request was unsuccessful \d+ time\(s\)$/.test(error.message || "")) {
      return failure("Telegram request attempts were exhausted during connection or data-center redirection; start again", 503);
    }
    const action = stage === "CONNECTING" ? " while connecting" : stage === "SENDING_CODE" ? " while requesting the login code" : stage === "VERIFYING_PASSWORD" ? " while verifying the 2FA password" : stage === "VERIFYING_CODE" ? " while verifying the login code" : "";
    return failure(`Telegram authentication failed${action}; check account details or try again later`);
  }
  result({ flowId }) {
    if (typeof flowId !== "string") throw failure("Invalid login attempt", 400);
    if (this.completed && this.completed.id === flowId && this.now() < this.completed.expiresAt) return { step: "AUTHENTICATED", sessionSaved: true };
    return { step: "UNKNOWN" };
  }
  async cancel({ flowId }) {
    return this.operation(async () => {
      if (this.flow && this.flow.id !== flowId) throw failure("Login attempt changed; refresh setup", 410);
      await this.discard(); return { step: "CANCELLED" };
    });
  }
  async shutdown() { this.closed = true; await this.discard(); }
}
module.exports = { TelegramSetup, defaultClient, SetupError };
