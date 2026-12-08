const AUTO_FIELDS = ['autoTradingEnabled', 'cancelPreviousAutoOrders', 'maxLateEntryPoints', 'niftyMaxLateEntryPoints', 'bankniftyMaxLateEntryPoints', 'sensexMaxLateEntryPoints',
  'autoMaxSignalAgeSeconds', 'instrumentLots', 'autoPriceProtection'];
const defaults = {
  autoTradingEnabled: false, cancelPreviousAutoOrders: false, maxLateEntryPoints: 2,
  autoMaxSignalAgeSeconds: 60, instrumentLots: { NIFTY: 1, BANKNIFTY: 1, SENSEX: 1 },
  autoPriceProtection: false,
};
function validateAutoField(key, value) {
  if (['autoTradingEnabled', 'cancelPreviousAutoOrders', 'autoPriceProtection'].includes(key)) {
    if (typeof value !== 'boolean') throw new Error(`Invalid ${key}`);
  } else if (key === 'instrumentLots') {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== 3 || Object.keys(value).some(name => !Object.hasOwn(defaults.instrumentLots, name)) ||
      Object.values(value).some(lots => !Number.isSafeInteger(lots) || lots < 1 || lots > 1000)) {
      throw new Error('Instrument lots must contain NIFTY, BANKNIFTY and SENSEX whole lots from 1 to 1000');
    }
  } else if (key === 'maxLateEntryPoints' || key.endsWith('MaxLateEntryPoints')) {
    if (!Number.isFinite(value) || value < 0 || value > 1000) throw new Error('Invalid maximum late entry points');
  } else if (!Number.isSafeInteger(value) || value < 1 || value > 3600) {
    throw new Error('Automated signal validity must be between 1 and 3600 seconds');
  }
}
function automationSettings(settings) {
  const next = { ...defaults, ...settings };
  for (const key of ['niftyMaxLateEntryPoints','bankniftyMaxLateEntryPoints','sensexMaxLateEntryPoints']) next[key] ??= next.maxLateEntryPoints;
  for (const key of AUTO_FIELDS) validateAutoField(key, next[key]);
  return next;
}
module.exports = { AUTO_FIELDS, defaults, validateAutoField, automationSettings };
