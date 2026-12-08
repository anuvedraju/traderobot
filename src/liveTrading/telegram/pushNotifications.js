const axios = require('axios');
const {proposalQuote}=require('./proposalQuote');
const { fresh } = require('./signalValidator');
const validToken = token => typeof token === 'string' && /^(ExponentPushToken|ExpoPushToken)\[[A-Za-z0-9_-]+\]$/.test(token) && token.length < 250;
class ProposalPush {
  constructor(store, request = axios.post, quote = proposalQuote) {
    this.quote = quote; this.store = store; this.db = store.db; this.request = request;
    this.db.exec(`CREATE TABLE IF NOT EXISTS push_devices(token TEXT PRIMARY KEY, updated INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS proposal_push(signal TEXT NOT NULL, token TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', ticket TEXT, due INTEGER NOT NULL, expires INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(signal,token));`);
  }
  register(token) {
    if (!validToken(token)) throw new Error('Invalid Expo push token');
    this.db.prepare('INSERT OR REPLACE INTO push_devices VALUES (?,?)').run(token, Date.now());
    return { registered: true };
  }
  unregister(token) {
    if (!validToken(token)) throw new Error('Invalid Expo push token');
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM push_devices WHERE token=?').run(token);
      this.db.prepare('DELETE FROM proposal_push WHERE token=?').run(token);
    })();
    return { registered: false };
  }
  enqueue(signal) {
    if (!['PENDING_APPROVAL','NEEDS_REVIEW'].includes(signal.status) || signal.invalidated) return;
    const now = Date.now();
    this.db.prepare(`INSERT OR IGNORE INTO proposal_push(signal,token,due,expires) SELECT ?,token,?,? FROM push_devices WHERE updated>?`).run(signal.id,now,now+300000,now-90*86400000);
    void this.flush().catch(()=>console.warn('[Push] Queue unavailable'));
  }
  async flush() {
    if (this.busy || this.closed) return;
    this.busy = true;
    try {
      this.db.prepare('DELETE FROM proposal_push WHERE expires<?').run(Date.now());
      const rows = this.db.prepare('SELECT * FROM proposal_push WHERE due<=? LIMIT 50').all(Date.now());
      const quotes=new Map();
      for (const row of rows) {
        if (this.closed) break;
        const signal = this.store.get(row.signal);
        if (!signal || !fresh(signal,this.store.settings()) || !['PENDING_APPROVAL','NEEDS_REVIEW'].includes(signal.status) || signal.invalidated) {
          this.remove(row); continue;
        }
        try {
          const headers = process.env.EXPO_ACCESS_TOKEN ? {Authorization:`Bearer ${process.env.EXPO_ACCESS_TOKEN}`} : {};
          if (row.state === 'receipt') {
            const { data } = await this.request('https://exp.host/--/api/v2/push/getReceipts', {ids:[row.ticket]}, {headers,timeout:10000});
            const receipt = data.data?.[row.ticket];
            if (!receipt) { this.delay(row,15000); continue; }
            if (receipt.details?.error === 'DeviceNotRegistered') this.unregister(row.token);
            else { if (receipt.status === 'error') console.warn('[Push] Receipt failed:',receipt.details?.error || 'unknown'); this.remove(row); }
          } else {
            const p = signal.parsedSignal || {};
            if (!quotes.has(signal.id)) quotes.set(signal.id,await this.quote(signal));
            const quote=quotes.get(signal.id);
            // Quote lookup must never turn an expired/edited/consumed call into an actionable push.
            const current=this.store.get(signal.id);
            if (!current || current.status!==signal.status || current.orderProposal?.id!==signal.orderProposal?.id || current.invalidated || !fresh(current,this.store.settings())) {this.remove(row);continue;}
            const price=n=>`₹${Number(n).toFixed(2)}`;
            const entry=p.entryType==='ABOVE'?`above ${price(p.entryPrice)}`:`${price(p.entryMin)}–${price(p.entryMax)}`;
            const order=signal.orderProposal?.order;
            const actionable=signal.status==='PENDING_APPROVAL' && signal.orderProposal?.version===2;
            const body=[`${p.underlying || 'Trade'} ${p.strike || ''} ${p.optionType || ''}`,
              `Buy ${entry}${order?` · Order ${price(order.price)}`:''}`,
              quote?`LTP ${price(quote.price)} · ${new Date(quote.at).toLocaleTimeString('en-IN',{timeZone:'Asia/Kolkata',hour12:false})} IST snapshot`:'LTP unavailable',
              order?`${signal.orderProposal.lots} lot(s) · Qty ${order.quantity} · SL amount ${price(order.stoploss)}`:'Open app to resolve contract',
            ].join('\n');
            const { data } = await this.request('https://exp.host/--/api/v2/push/send', {
              to:row.token, title:'New trade proposal', body,
              sound:'default', priority:'high', channelId:'proposals', categoryId:actionable?'proposal-orders':undefined, ttl:Math.max(1,Math.floor((Math.min(row.expires,Date.parse(signal.receivedAt)+this.store.settings().maxSignalAgeSeconds*1000)-Date.now())/1000)),
              data:{type:'proposal',signalId:signal.id,proposalId:signal.orderProposal?.id,quotePrice:quote?.price,quoteAt:quote?.at},
            }, {headers,timeout:10000});
            const ticket = data.data;
            if (ticket?.status === 'ok' && ticket.id) this.db.prepare("UPDATE proposal_push SET state='receipt',ticket=?,due=? WHERE signal=? AND token=?").run(ticket.id,Date.now()+15000,row.signal,row.token);
            else if (ticket?.details?.error === 'DeviceNotRegistered') this.unregister(row.token);
            else if (ticket?.details?.error === 'MessageRateExceeded') this.delay(row,30000);
            else { console.warn('[Push] Ticket failed:',ticket?.details?.error || 'unknown'); this.remove(row); }
          }
        } catch (error) {
          const status=error.response?.status;
          if (!status || status===429 || status>=500) this.delay(row,Math.min(60000,2000*2**Math.min(row.attempts,5)));
          else { console.warn('[Push] Request failed:',status); this.remove(row); }
        }
      }
    } finally { this.busy=false; }
  }
  delay(row,ms) { this.db.prepare('UPDATE proposal_push SET due=?,attempts=attempts+1 WHERE signal=? AND token=?').run(Date.now()+ms,row.signal,row.token); }
  remove(row) { this.db.prepare('DELETE FROM proposal_push WHERE signal=? AND token=?').run(row.signal,row.token); }
  start() { this.timer=setInterval(()=>void this.flush().catch(()=>console.warn('[Push] Queue unavailable')),2000); this.timer.unref(); }
  close() { this.closed=true; clearInterval(this.timer); }
}
module.exports={ProposalPush,validToken};
