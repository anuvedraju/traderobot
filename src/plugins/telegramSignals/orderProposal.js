const crypto=require('crypto');
// Exact /api/order/place body. No plugin risk, margin, quote or spread checks.
function buildOrderProposal(signal,instrument,lots,stopLossAmount,mode='SIGNAL'){
  if(!['SIGNAL','MARKET'].includes(mode))throw new Error('Unsupported BUY mode');
  const p=signal.parsedSignal||signal;
  if(!instrument?.tradingsymbol||!instrument.symboltoken||!['NFO','BFO'].includes(instrument.exchange)||!instrument.expiry||
    !Number.isInteger(instrument.lotSize)||instrument.lotSize<=0||!Number.isFinite(instrument.tickSize)||instrument.tickSize<=0)throw new Error('Exact broker contract details are required');
  const quantity=lots*instrument.lotSize;
  if(!Number.isSafeInteger(lots)||lots<1||!Number.isSafeInteger(quantity)||quantity<1)throw new Error('Lots must be a positive whole number');
  if(!Number.isFinite(stopLossAmount)||stopLossAmount<0)throw new Error('Stop-loss amount must be zero or positive');
  const tick=instrument.tickSize,above=p.entryType==='ABOVE';
  if(!above&&p.entryType!=='RANGE')throw new Error('Unsupported entry instruction');
  const triggerprice=above?Number((Math.ceil(p.entryPrice/tick-1e-8)*tick).toFixed(8)):0;
  const price=above?Number((triggerprice+tick).toFixed(8)):Number((Math.floor(p.entryMax/tick+1e-8)*tick).toFixed(8));
  if(!Number.isFinite(price)||price<=0||(!above&&price<p.entryMin))throw new Error('Entry has no valid broker tick price');
  return {id:crypto.randomUUID(),version:2,lots,lotSize:instrument.lotSize,tickSize:tick,expiry:instrument.expiry,
    entryCondition:{type:p.entryType,price:p.entryPrice,min:p.entryMin,max:p.entryMax},
    order:{tradingsymbol:instrument.tradingsymbol,symboltoken:instrument.symboltoken,exchange:instrument.exchange,
      transactiontype:'BUY',ordertype:mode==='MARKET'?'MARKET':above?'STOPLOSS_LIMIT':'LIMIT',producttype:'INTRADAY',
      variety:mode==='MARKET'?'NORMAL':above?'STOPLOSS':'NORMAL',duration:'DAY',quantity,price:mode==='MARKET'?0:price,triggerprice:mode==='MARKET'?0:triggerprice,stoploss:stopLossAmount},preparedAt:new Date().toISOString()};
}
function sameContract(a,b){return a&&b&&a.tradingsymbol===b.tradingsymbol&&a.symboltoken===b.symboltoken&&a.exchange===b.exchange&&a.expiry===b.expiry&&a.lotSize===b.lotSize&&a.tickSize===b.tickSize;}
module.exports={buildOrderProposal,sameContract};
