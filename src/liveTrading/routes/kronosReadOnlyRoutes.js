// Isolated market-data adapter for the standalone local KronosAI application.
// No execution imports, subscription changes, login calls, or write endpoints.
const express = require('express');
const { getSmartApi } = require('../../common/controllers/authorizationController');
const { feedEmitter } = require('../../common/services/angelFeed');
const quotes = new Map();
feedEmitter.on('tick', tick => {
  const token = String(tick.symboltoken || tick.token || '');
  const price = Number(tick.last_traded_price) / 100;
  if (!/^\d+$/.test(token) || !Number.isFinite(price) || price <= 0) return;
  // Tick protocol uses numeric exchange_type; don't guess when unknown.
  const exchange = ({1:'NSE',2:'NFO',3:'BSE',4:'BFO',5:'MCX'})[tick.exchange_type] || tick.exchange;
  if (!exchange) return;
  quotes.set(`${exchange}:${token}`, {token, exchange, price, timestamp:Number(tick.exchange_timestamp)>0?Number(tick.exchange_timestamp):null, received_at:Date.now(), source:'feed'});
  if (quotes.size > 2000) quotes.delete(quotes.keys().next().value);
});

const intervals = new Set(['ONE_MINUTE','THREE_MINUTE','FIVE_MINUTE','FIFTEEN_MINUTE']);
function validateQuery(q, now = Date.now()) {
  if (!['NSE','NFO','BSE','BFO'].includes(q.exchange) || !/^\d{1,20}$/.test(q.symboltoken || '') || !intervals.has(q.interval)) return null;
  if (![q.fromdate,q.todate].every(v=>typeof v==='string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(v))) return null;
  const start=Date.parse(q.fromdate.replace(' ','T')+':00+05:30');
  const end=Date.parse(q.todate.replace(' ','T')+':00+05:30');
  if (![start,end].every(Number.isFinite) || start>=end || end-start>30*86400000 || end>now+60000) return null;
  return {exchange:q.exchange,symboltoken:q.symboltoken,interval:q.interval,fromdate:q.fromdate,todate:q.todate};
}
const router=express.Router();
let busy=false, lastRequest=0;
const cache=new Map();
router.get('/quotes',(_req,res)=>res.json({success:true,data:[...quotes.values()].filter(q=>Date.now()-(q.received_at||q.timestamp)<120000)}));
// A narrow fallback for searched instruments without an existing feed subscription.
// This never subscribes/unsubscribes tokens and cannot invoke any execution API.
const { quoteTime } = require('../../common/automation/quoteTime');
let ltpBusy=false, lastLtpRequest=0;
const ltpCache=new Map();
router.get('/ltp', async(req,res)=>{
  const {exchange,symboltoken}=req.query;
  if (!['NSE','NFO','BSE','BFO'].includes(exchange) || !/^\d{1,20}$/.test(symboltoken || ''))
    return res.status(400).json({success:false,error:'Invalid exchange or symbol token'});
  const key=`${exchange}:${symboltoken}`, now=Date.now();
  const passive=quotes.get(key);
  if (passive && Number.isFinite(passive.timestamp) && now-passive.timestamp>=-2000 && now-passive.timestamp<10000) return res.json({success:true,data:{...passive,source:'feed'}});
  const cached=ltpCache.get(key);
  if(cached && now-cached.received_at<5000) return res.json({success:true,data:cached});
  if(ltpBusy || now-lastLtpRequest<5000){
    res.set('Retry-After','5');return res.status(429).json({success:false,error:'Read-only quote budget busy; retry later'});
  }
  ltpBusy=true;lastLtpRequest=now;
  const deadline=setTimeout(()=>{if(!res.headersSent)res.status(504).json({success:false,error:'Quote request timed out'});},8000);
  try{
    const response=await getSmartApi().marketData({mode:'FULL',exchangeTokens:{[exchange]:[symboltoken]}});
    const payload=response?.data?.fetched ? response : response?.data;
    const row=payload?.status===true && payload.data?.fetched?.find(r=>String(r.symbolToken)===symboltoken && r.exchange===exchange);
    const price=Number(row?.ltp), timestamp=quoteTime(row?.exchFeedTime);
    if(!Number.isFinite(price)||price<=0)throw new Error('No valid quote');
    const data={exchange,token:symboltoken,price,timestamp:Number.isFinite(timestamp)?timestamp:null,received_at:Date.now(),source:'rest'};
    ltpCache.set(key,data);if(ltpCache.size>100)ltpCache.delete(ltpCache.keys().next().value);
    if(!res.headersSent)res.json({success:true,data});
  }catch(_){if(!res.headersSent)res.status(503).json({success:false,error:'Broker quote unavailable'});}
  finally{clearTimeout(deadline);ltpBusy=false;}
});
router.get('/candles', async(req,res)=>{
  const params=validateQuery(req.query);
  if (!params) return res.status(400).json({success:false,error:'Invalid instrument, interval or date range (maximum 30 days)'});
  const key=JSON.stringify(params), cached=cache.get(key);
  if (cached && Date.now()-cached.at<60000) return res.json({success:true,data:cached.data});
  // Global, bounded admission control: no background retries or broker subscriptions.
  if (busy || Date.now()-lastRequest<5000) {
    res.set('Retry-After','5');
    return res.status(429).json({success:false,error:'Read-only candle budget busy; retry later'});
  }
  busy=true; lastRequest=Date.now();
  const deadline=setTimeout(()=>{
    if (!res.headersSent) res.status(504).json({success:false,error:'Historical request timed out; broker read remains admission-locked until it settles'});
  },15000);
  try {
    const response=await getSmartApi().getCandleData(params);
    if (!response || response.status===false || !Array.isArray(response.data)) throw new Error('Candle data unavailable');
    cache.set(key,{at:Date.now(),data:response.data});
    if(cache.size>100) cache.delete(cache.keys().next().value);
    if (!res.headersSent) res.json({success:true,data:response.data});
  } catch (_) {
    if (!res.headersSent) res.status(503).json({success:false,error:'Historical data unavailable; check broker session and instrument expiry'});
  } finally { clearTimeout(deadline); busy=false; }
});
module.exports=router;
module.exports.validateQuery=validateQuery;
