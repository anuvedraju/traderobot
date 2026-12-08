const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const defaults = require("./config");
const deletableStatuses = new Set(["PENDING_APPROVAL","NEEDS_REVIEW","PARSE_FAILED","EXPIRED","REJECTED","CANCELLED","FILLED"]);
const transitions = {
  RECEIVED: ["PARSED", "PARSE_FAILED", "EXPIRED"], PARSED: ["PENDING_APPROVAL", "NEEDS_REVIEW"],
  PENDING_APPROVAL: ["APPROVED", "NEEDS_REVIEW", "REJECTED", "EXPIRED"],
  NEEDS_REVIEW: ["PENDING_APPROVAL", "REJECTED", "EXPIRED"],
  APPROVED: ["ORDER_SUBMITTING", "WAITING_FOR_ENTRY", "CANCELLED", "EXPIRED", "NEEDS_REVIEW"],
  WAITING_FOR_ENTRY: ["ORDER_SUBMITTING", "CANCELLED", "EXPIRED", "NEEDS_REVIEW"],
  ORDER_SUBMITTING: ["ORDER_SUBMITTED", "EXECUTION_UNKNOWN", "REJECTED", "PARTIALLY_FILLED", "FILLED", "CANCELLED"],
  ORDER_SUBMITTED: ["PARTIALLY_FILLED", "FILLED", "REJECTED", "CANCELLED", "EXECUTION_UNKNOWN"],
  EXECUTION_UNKNOWN: ["ORDER_SUBMITTED", "PARTIALLY_FILLED", "FILLED", "REJECTED", "CANCELLED"],
  PARTIALLY_FILLED: ["FILLED", "CANCELLED", "EXECUTION_UNKNOWN"],
};
class SignalStore {
  constructor(filename = path.join(__dirname, "../../../var/telegram-signals.sqlite")) {
    const Database = require("better-sqlite3");
    if (filename !== ":memory:") fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    this.db = new Database(filename);
    if (filename !== ":memory:") fs.chmodSync(filename, 0o600);
    this.db.pragma("journal_mode = WAL"); this.db.pragma("synchronous = FULL"); this.db.pragma("busy_timeout = 5000");
    this.db.exec(`CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS signals (id TEXT PRIMARY KEY, chat TEXT NOT NULL, message TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL, UNIQUE(chat,message));
      CREATE TABLE IF NOT EXISTS audit (seq INTEGER PRIMARY KEY, signal TEXT, at TEXT NOT NULL, action TEXT NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS audit_signal_idx ON audit(signal);
      CREATE TABLE IF NOT EXISTS lease (id INTEGER PRIMARY KEY CHECK(id=1), owner TEXT, until INTEGER);
      CREATE TABLE IF NOT EXISTS deleted_signals (id TEXT PRIMARY KEY, chat TEXT NOT NULL, message TEXT NOT NULL, deleted_at TEXT NOT NULL, UNIQUE(chat,message));`);
    this.db.prepare("INSERT OR IGNORE INTO settings VALUES (1,?)").run(JSON.stringify(defaults));
  }
  settings() { return require("./signalValidator").cleanSettings({ ...defaults, ...JSON.parse(this.db.prepare("SELECT data FROM settings WHERE id=1").get().data) }); }
  saveSettings(settings) { this.db.transaction(() => {
    this.db.prepare("UPDATE settings SET data=? WHERE id=1").run(JSON.stringify(settings)); this.audit(null,"SETTINGS_UPDATED",settings);
  })(); }
  audit(id, action, data = {}) { this.db.prepare("INSERT INTO audit(signal,at,action,data) VALUES (?,?,?,?)").run(id, new Date().toISOString(), action, JSON.stringify(data)); }
  list() { return this.db.prepare("SELECT data FROM signals ORDER BY rowid DESC LIMIT 500").all().map(r => JSON.parse(r.data)); }
  visibleList() { return this.db.prepare("SELECT data FROM signals WHERE status NOT IN ('REJECTED','RECEIVED','PARSED','PARSE_FAILED') AND json_extract(data, '$.dismissedAt') IS NULL ORDER BY rowid DESC LIMIT 500").all().map(r => JSON.parse(r.data)).filter(s => require("../../common/telegram/signalParser").parseSignal(s.rawMessage).status === "PARSED"); }
  reviewable() { return this.db.prepare("SELECT data FROM signals WHERE status IN ('PENDING_APPROVAL','NEEDS_REVIEW')").all().map(r => JSON.parse(r.data)); }
  interrupted() { return this.db.prepare("SELECT data FROM signals WHERE status IN ('RECEIVED','PARSED')").all().map(r => JSON.parse(r.data)); }
  active() { return this.db.prepare("SELECT data FROM signals WHERE status IN ('APPROVED','WAITING_FOR_ENTRY','ORDER_SUBMITTING','ORDER_SUBMITTED','EXECUTION_UNKNOWN','PARTIALLY_FILLED')").all().map(r => JSON.parse(r.data)); }
  get(id) { const r = this.db.prepare("SELECT data FROM signals WHERE id=?").get(id); return r ? JSON.parse(r.data) : null; }
  find(chat, message) { const r = this.db.prepare("SELECT data FROM signals WHERE chat=? AND message=?").get(String(chat),String(message)); return r ? JSON.parse(r.data) : null; }
  create(data) { return this.db.transaction(() => {
    if (this.db.prepare("SELECT 1 FROM deleted_signals WHERE chat=? AND message=?").get(String(data.telegramChatId),String(data.telegramMessageId))) return null;
    const signal = { ...data, id: crypto.randomUUID(), status: "RECEIVED", revision: 0, auditCreatedAt: new Date().toISOString() };
    const r = this.db.prepare("INSERT OR IGNORE INTO signals VALUES (?,?,?,?,?)").run(signal.id,String(data.telegramChatId),String(data.telegramMessageId),signal.status,JSON.stringify(signal));
    if (!r.changes) return null;
    this.audit(signal.id,"RECEIVED"); return signal;
  })(); }
  transition(id, expected, status, patch = {}) { return this.db.transaction(() => {
    const signal = this.get(id);
    if (!signal || !expected.includes(signal.status)) throw new Error("Signal state changed; refresh before retrying");
    if (status !== signal.status && !transitions[signal.status]?.includes(status)) throw new Error(`Invalid transition ${signal.status} → ${status}`);
    const next = { ...signal, ...patch, status, revision: (signal.revision || 0) + 1, updatedAt: new Date().toISOString() };
    this.db.prepare("UPDATE signals SET status=?,data=? WHERE id=?").run(status,JSON.stringify(next),id);
    this.audit(id,status,patch); return next;
  })(); }
  deleteProposal(id) { return this.db.transaction(() => {
    const signal = this.get(id);
    if (!signal) {
      if (this.db.prepare("SELECT 1 FROM deleted_signals WHERE id=?").get(id)) return { id, deleted:true };
      throw new Error("Unknown proposal");
    }
    if (!deletableStatuses.has(signal.status)) throw new Error("Cannot delete a proposal while its order is active, submitting or execution is uncertain");
    this.db.prepare("INSERT OR IGNORE INTO deleted_signals(id,chat,message,deleted_at) VALUES(?,?,?,?)").run(id,String(signal.telegramChatId),String(signal.telegramMessageId),new Date().toISOString());
    this.db.prepare("DELETE FROM audit WHERE signal=?").run(id);
    this.db.prepare("DELETE FROM signals WHERE id=?").run(id);
    this.audit(id,"DELETED",{ previousStatus:signal.status });
    return { id, deleted:true };
  })(); }
  lease(owner) { return this.db.transaction(() => {
    const r = this.db.prepare("SELECT * FROM lease WHERE id=1").get();
    if (r && r.owner !== owner && r.until > Date.now()) {
      const error = new Error("Another Telegram plugin process owns this database"); error.code = "TELEGRAM_LEASE_BUSY"; throw error;
    }
    this.db.prepare("INSERT OR REPLACE INTO lease VALUES(1,?,?)").run(owner,Date.now()+30000);
  })(); }
  releaseLease(owner) { this.db.prepare("DELETE FROM lease WHERE owner=?").run(owner); }
  close(owner) { this.releaseLease(owner); this.db.close(); }
}
module.exports = { SignalStore, transitions, deletableStatuses };
