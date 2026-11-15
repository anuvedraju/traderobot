function channelIds(settings) {
  return [...new Set(Array.isArray(settings.telegramChannelIds) && settings.telegramChannelIds.length
    ? settings.telegramChannelIds : settings.telegramChannelId ? [settings.telegramChannelId] : [])];
}
const expiryKey = name => ({NIFTY:'niftyExpiry',BANKNIFTY:'bankniftyExpiry',SENSEX:'sensexExpiry'})[name];
module.exports = {channelIds,expiryKey};
