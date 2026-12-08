const { channelIds, expiryKey } = require('../../common/telegram/sources');
const { automationSettings } = require('../../common/automation/settings');
const { decideEntry } = require('../../common/automation/entryDecision');
const { brokerRows, statusOf, filledQuantity, verifyOwnedEntry } = require('./brokerState');
const { buildOrderProposal, sameContract } = require('../../common/telegram/orderProposal');

class AutomatedTrading {
  constructor({ manager, getApi, quote, submit, health, adopt = async () => {}, afterRecovery = async () => {}, now = Date.now }) {
    Object.assign(this, { manager, store: manager.store, getApi, quote, submit, health, adopt, afterRecovery, now });
    this.queue = Promise.resolve(); this.reconciled = false; this.closed = false;
    this.recovery = null; this.nextRecoveryAt = 0;
  }
  status() {
    try {
      const settings = automationSettings(this.store.settings()), health = this.health();
      const receiving = settings.enabled && !this.manager.listenerFaulted && this.manager.connection === 'Connected';
      return { enabled: settings.autoTradingEnabled === true,
        ready: !this.closed && !this.manager.closed && this.reconciled && health.ready && receiving,
        blockReason: this.closed || this.manager.closed ? 'Automation stopped' : !health.ready ? health.reason : !receiving ? 'Telegram receiving is disabled or disconnected' : !this.reconciled ? 'Reconciling automated execution records' : null };
    } catch (_) { return { enabled: false, ready: false, blockReason: 'Automated trading settings unavailable' }; }
  }
  assertEnabled(snapshot) {
    const settings = automationSettings(this.store.settings()), status = this.status();
    if (!status.enabled) throw new Error('Skipped — automated trading disabled');
    if (!settings.enabled || this.manager.listenerFaulted || this.manager.connection !== 'Connected') throw new Error('Skipped — Telegram disconnected');
    if (!status.ready) throw new Error(`Skipped — broker unavailable: ${status.blockReason}`);
    if (snapshot && JSON.stringify(settings) !== JSON.stringify(snapshot)) throw new Error('Skipped — settings changed during processing');
    this.manager.assertOwnership?.();
    return settings;
  }
  record(id, patch) {
    const current = this.store.get(id);
    if (!current) return;
    const automation = { ...current.automation, ...patch, at: new Date(this.now()).toISOString() };
    return this.manager.change(id, [current.status], current.status, { automation });
  }
  enqueue(id) {
    // Claim synchronously, before any asynchronous work. The same SQLite CAS is
    // used by manual approval, so only one path can move PENDING_APPROVAL.
    try {
      const settings = automationSettings(this.store.settings());
      if (!settings.autoTradingEnabled) { this.record(id, { decision: 'DISABLED', reason: 'Skipped — automated trading disabled' }); return this.queue; }
      const signal = this.store.get(id);
      if (signal?.status !== 'PENDING_APPROVAL') return this.queue;
      this.manager.change(id, ['PENDING_APPROVAL'], 'APPROVED', {
        executionSource: 'TELEGRAM_AUTO', executionTag: `TA${id.replace(/-/g, '').slice(0, 18)}`,
        automation: { decision: 'QUEUED', reason: 'Queued for automated validation', at: new Date(this.now()).toISOString() },
      });
      const task = this.queue.then(() => this.execute(id));
      this.queue = task.catch(error => {
        // Errors belong to this proposal, never the Telegram worker or live manager.
        try {
          const current = this.store.get(id);
          if (current?.status === 'ORDER_SUBMITTING') this.manager.change(id, ['ORDER_SUBMITTING'], 'EXECUTION_UNKNOWN', {
            executionError: 'Order submission status unknown; reconcile before another entry',
            automation: { ...current.automation, decision: 'EXECUTION_UNKNOWN', reason: 'Order submission status unknown' },
          });
          else this.skip(id, error.message);
        } catch (_) {}
      });
      return this.queue;
    } catch (_) { return this.queue; }
  }
  skip(id, reason, decision = 'SKIPPED') {
    const current = this.store.get(id);
    if (!current) return;
    if (current.status === 'APPROVED') this.manager.change(id, ['APPROVED'], 'NEEDS_REVIEW', {
      automation: { ...current.automation, decision, reason, at: new Date(this.now()).toISOString() },
      validationErrors: [reason],
    });
    else this.record(id, { decision, reason });
  }
  valid(signal, settings) {
    if (!channelIds(settings).includes(String(signal.telegramChatId))) throw new Error('Skipped — Telegram source no longer configured');
    if (settings[expiryKey(signal.parsedSignal?.underlying)] !== signal.expirySnapshot) throw new Error('Skipped — configured expiry changed');
    const received = Date.parse(signal.receivedAt), age = this.now() - received;
    const limit = Math.min(settings.autoMaxSignalAgeSeconds, settings.maxSignalAgeSeconds) * 1000;
    if (!Number.isFinite(age) || age < -1000 || age > limit) throw new Error('Skipped — signal expired');
    if (signal.invalidated || signal.status !== 'APPROVED') throw new Error('Skipped — proposal changed or withdrawn');
  }
  async cancelPrevious(id, settings) {
    const previous = this.store.active().filter(s => s.id !== id && s.executionSource === 'TELEGRAM_AUTO');
    if (previous.some(s => ['EXECUTION_UNKNOWN', 'ORDER_SUBMITTING'].includes(s.status))) throw new Error('Skipped — previous submission status unknown; reconcile broker state');
    if (!settings.cancelPreviousAutoOrders) return;
    for (const signal of previous.filter(s => ['ORDER_SUBMITTED', 'PARTIALLY_FILLED'].includes(s.status))) {
      this.assertEnabled(settings); this.valid(this.store.get(id),settings);
      let row = brokerRows(await this.getApi().getOrderBook()).find(r => String(r.orderid) === String(signal.brokerOrderId));
      if (!verifyOwnedEntry(signal, row)) throw new Error('Skipped — cannot verify ownership of previous automated entry');
      const filled = filledQuantity(row), status = statusOf(row);
      if (!Number.isFinite(filled)) throw new Error('Skipped — previous entry fill quantity unknown');
      if (filled > 0 || status === 'complete') throw new Error('Skipped — previous entry has fills; review existing exposure');
      if (['cancelled', 'rejected'].includes(status)) continue;
      this.assertEnabled(settings); this.valid(this.store.get(id),settings);
      await this.getApi().cancelOrder({ orderid: signal.brokerOrderId, variety: row.variety || signal.orderProposal.order.variety });
      row = brokerRows(await this.getApi().getOrderBook()).find(r => String(r.orderid) === String(signal.brokerOrderId));
      if (!verifyOwnedEntry(signal, row) || statusOf(row) !== 'cancelled' || filledQuantity(row) !== 0) {
        throw new Error('Skipped — entry cancellation not confirmed or entry partially filled');
      }
      this.manager.change(signal.id, [signal.status], 'CANCELLED', { automation: {
        ...signal.automation, decision: 'CANCELLED_BY_NEW_SIGNAL', reason: 'Unfilled automated entry cancellation verified', at: new Date(this.now()).toISOString(),
      } });
    }
  }
  async execute(id) {
    const settings = this.assertEnabled(), signal = this.store.get(id);
    this.valid(signal, settings);
    const instrument = await this.manager.resolver.resolve(signal.parsedSignal, signal.expirySnapshot);
    if (!sameContract(instrument, signal.resolvedInstrument)) throw new Error('Skipped — contract changed');
    const lots = settings.instrumentLots[signal.parsedSignal.underlying];
    const proposal = buildOrderProposal(signal, instrument, lots, settings.defaultStopLossAmount);
    await this.cancelPrevious(id, settings);
    this.assertEnabled(settings); this.valid(this.store.get(id), settings);
    // Exactly one fresh quote per attempt, after cancellation/network preparation.
    const ltp = await this.quote({ ...signal, orderProposal: proposal });
    const decision = decideEntry(signal.parsedSignal, ltp, settings, proposal, this.now());
    if (decision.skip) return this.skip(id, decision.reason, decision.skip);
    const context = { source: 'TELEGRAM_AUTO', signalId: id, brokerTag: signal.executionTag,
      beforeSubmit: () => {
        this.assertEnabled(settings); this.valid(this.store.get(id), settings);
        if (this.now() - Date.parse(ltp.at) > 2000) throw new Error('Skipped — stale market data');
        // Durable commit precedes the network call. Never retry an uncertain commit.
        this.manager.change(id, ['APPROVED'], 'ORDER_SUBMITTING', { orderProposal: { ...proposal, order: decision.order },
          lots: proposal.lots, quantity: decision.order.quantity, stopLossAmount: decision.order.stoploss,
          submissionStartedAt: new Date(this.now()).toISOString(), automation: { decision: decision.decision, reason: decision.reason, ltp: ltp.price, quoteAt: ltp.at, at: new Date(this.now()).toISOString() } });
      } };
    const result = await this.submit(decision.order, context);
    const current = this.store.get(id);
    if (current.status !== 'ORDER_SUBMITTING') throw new Error(result.error || result.payload?.error || 'Submission prevented before broker call');
    const { brokerOrderId } = require('../telegram/signalManager');
    const orderid = brokerOrderId(result.payload);
    const rejected = result.code >= 400 && result.code < 500;
    const status = orderid ? 'ORDER_SUBMITTED' : rejected ? 'REJECTED' : 'EXECUTION_UNKNOWN';
    this.manager.change(id, ['ORDER_SUBMITTING'], status, { brokerOrderId: orderid,
      automation: { ...current.automation, ...(status==='EXECUTION_UNKNOWN'?{decision:'EXECUTION_UNKNOWN',reason:'Order submission status unknown'}:rejected?{decision:'BROKER_REJECTED',reason:'Order rejected by broker'}:{}) },
      executionError: status === 'EXECUTION_UNKNOWN' ? 'Order submission status unknown; reconcile before another entry' : rejected ? result.payload?.error || result.payload?.message : null });
    this.store.audit(id, 'AUTO_EXECUTION', { telegramMessageId: signal.telegramMessageId, originalMessage: signal.rawMessage,
      parsedSignal: signal.parsedSignal, receivedAt: signal.receivedAt, processingTimeMs: this.now() - Date.parse(signal.auditCreatedAt),
      proposal: decision.order, ltp, decision: decision.decision, submittedAt: this.store.get(id).submissionStartedAt,
      brokerResponse: result.payload, status });
  }
  async reconcile() {
    if (this.recovery) return this.recovery;
    this.recovery = (async () => {
      const active = this.store.active().filter(s => s.executionSource === 'TELEGRAM_AUTO' &&
        ['ORDER_SUBMITTING', 'ORDER_SUBMITTED', 'EXECUTION_UNKNOWN', 'PARTIALLY_FILLED'].includes(s.status));
      if (!active.length) { if (!this.health().ready) await this.afterRecovery(); this.reconciled = true; return; }
      const rows = brokerRows(await this.getApi().getOrderBook());
      let unresolved = false, needsLiveRecovery = !this.health().ready;
      for (const signal of active) {
        const matches = rows.filter(row => signal.brokerOrderId ? String(row.orderid) === String(signal.brokerOrderId) : row.ordertag === signal.executionTag);
        if (matches.length !== 1) { unresolved = true; continue; }
        const row = matches[0];
        const expected = signal.orderProposal?.order;
        if (!expected || row.ordertag !== signal.executionTag || String(row.transactiontype).toUpperCase() !== 'BUY' ||
          String(row.symboltoken) !== String(expected.symboltoken) || row.exchange !== expected.exchange) { unresolved = true; continue; }
        const status = statusOf(row), filled = filledQuantity(row);
        const requested = Number(expected.quantity);
        if (!Number.isSafeInteger(filled) || filled < 0 || !Number.isSafeInteger(requested) || requested <= 0 || filled > requested || (status === 'complete' && filled !== requested)) {
          unresolved = true; continue;
        }
        needsLiveRecovery = Boolean(await this.adopt(signal, row)) || needsLiveRecovery;
        const next = filled > 0 ? status === 'complete' ? 'FILLED' : 'PARTIALLY_FILLED' :
          status === 'rejected' ? 'REJECTED' : status === 'cancelled' ? 'CANCELLED' : 'ORDER_SUBMITTED';
        if (signal.status === 'ORDER_SUBMITTING') this.manager.change(signal.id, [signal.status], 'EXECUTION_UNKNOWN');
        const current = this.store.get(signal.id);
        if (current.status !== next || current.brokerOrderId !== String(row.orderid)) this.manager.change(signal.id, [current.status], next, {
          automation: { ...signal.automation, ...(next==='FILLED'?{decision:'AUTOMATICALLY_EXECUTED',reason:'Automatically executed'}:next==='PARTIALLY_FILLED'?{decision:'PARTIALLY_FILLED',reason:'Partially filled — live inventory managed'}:next==='REJECTED'?{decision:'BROKER_REJECTED',reason:'Order rejected by broker'}:{}) },
          brokerOrderId: String(row.orderid), executedPrice: Number(row.averageprice) || null, executedQuantity: Number.isFinite(filled) ? filled : null,
          slippage: filled > 0 ? Number(row.averageprice) - Number(signal.automation?.ltp) : null,
        });
      }
      if (needsLiveRecovery) await this.afterRecovery();
      this.reconciled = !unresolved;
    })().finally(() => { this.recovery = null; });
    return this.recovery;
  }
  async tick() {
    if (this.closed || !(this.health().brokerReady ?? this.health().ready) || this.now() < this.nextRecoveryAt) return;
    this.nextRecoveryAt = this.now() + 10000;
    try { await this.reconcile(); }
    catch (_) { this.reconciled = false; }
    try { this.manager.emit('telegram:automationStatus', this.status()); } catch (_) {}
  }
  close() { this.closed = true; return this.queue; }
}
module.exports = { AutomatedTrading };
