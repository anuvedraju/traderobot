module.exports = {
  ...require("../../modules/automation/settings").defaults,
  enabled: false, telegramChannelId: process.env.TELEGRAM_CHANNEL_ID || "",
  telegramChannelIds: (process.env.TELEGRAM_CHANNEL_IDS || "").split(",").map(s=>s.trim()).filter(Boolean),
  bankniftyExpiry: null, niftyExpiry: null, sensexExpiry: null, defaultLots: 1, defaultStopLossAmount: 2000,
  maxSignalAgeSeconds: 60, requireManualApproval: true, allowDuplicateSignals: false,
};
