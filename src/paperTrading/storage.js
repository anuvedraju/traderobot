const fs = require('node:fs');
const path = require('node:path');
// Single-writer lock + atomic snapshot: ledger, fills and idempotency commit together.
class PaperStorage {
  constructor(file) {
    this.file = file; this.lock = `${file}.lock`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try { this.fd = fs.openSync(this.lock, 'wx'); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const pid = Number(fs.readFileSync(this.lock, 'utf8'));
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Invalid paper lock; operator review required');
      try { process.kill(pid, 0); throw new Error('Paper storage already owned by another process'); }
      catch (check) { if (check.code !== 'ESRCH') throw check; }
      fs.unlinkSync(this.lock); this.fd = fs.openSync(this.lock, 'wx');
    }
    fs.writeFileSync(this.fd, String(process.pid)); fs.fsyncSync(this.fd);
  }
  read() {
    try { return JSON.parse(fs.readFileSync(this.file, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  write(state) {
    const temp = `${this.file}.${process.pid}.tmp`;
    const fd = fs.openSync(temp, 'w', 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(state)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(temp, this.file);
    const directory = fs.openSync(path.dirname(this.file), 'r');
    try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
  }
  close() { if (this.fd != null) { fs.closeSync(this.fd); this.fd = null; fs.unlinkSync(this.lock); } }
}
module.exports = { PaperStorage };
