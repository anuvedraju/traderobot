module.exports = {
  enabled: false, telegramChannelId: process.env.TELEGRAM_CHANNEL_ID || "",
  niftyExpiry: null, sensexExpiry: null, defaultLots: 1, defaultStopLossAmount: 2000,
  maxSignalAgeSeconds: 60, requireManualApproval: true, allowDuplicateSignals: false,
};
