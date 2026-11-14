const retired = ['killSwitch','maxLots','maxRiskPerTrade','maxSpreadPercent','slippageBufferPercent','transactionCostBuffer'];
function cleanSettings(settings) { const next={...settings};for(const key of retired)delete next[key];return next; }
function validateSettings(input, previous) {
  const next=cleanSettings(previous);
  const allowed=['enabled','telegramChannelId','niftyExpiry','sensexExpiry','defaultLots','defaultStopLossAmount','maxSignalAgeSeconds'];
  if(!input || typeof input!=='object' || Array.isArray(input) || Object.keys(input).some(k=>!allowed.includes(k)))throw new Error('Invalid settings fields');
  for(const [key,value]of Object.entries(input)){
    if(key==='enabled'){if(typeof value!=='boolean')throw new Error('Invalid enabled setting');}
    else if(key==='telegramChannelId'){if(typeof value!=='string'||!/^\-100\d+$/.test(value))throw new Error('Use a numeric Telegram channel/supergroup ID starting -100');}
    else if(key.endsWith('Expiry')){if(value!==null&&(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value)))throw new Error('Invalid expiry');}
    else if(!Number.isFinite(value)||value<(key==='defaultStopLossAmount'?0:1)||value>10000000||(['defaultLots','maxSignalAgeSeconds'].includes(key)&&!Number.isSafeInteger(value)))throw new Error(`Invalid ${key}`);
    next[key]=value;
  }
  if(next.maxSignalAgeSeconds>3600)throw new Error('Signal freshness must be at most 3600 seconds');
  return next;
}
function fresh(signal,settings){const age=Date.now()-Date.parse(signal.receivedAt);return Number.isFinite(age)&&age>=-5000&&age<=settings.maxSignalAgeSeconds*1000;}
module.exports={validateSettings,cleanSettings,fresh};
