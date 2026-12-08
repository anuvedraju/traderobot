// Paper-only policy; live trading and the Telegram index resolver are unchanged.
const {expiryDate,today}=require('../common/telegram/instrumentResolver');
const optionTypes=['OPTIDX','OPTSTK'];
function isPaperOption(row,date=today()){
 return ['NFO','BFO'].includes(row.exch_seg)&&optionTypes.includes(row.instrumenttype)&&expiryDate(row.expiry)>=date;
}
function isCashEquity(row){
 if(!['NSE','BSE'].includes(row.exch_seg)||!['','EQ'].includes(row.instrumenttype||'')||Number(row.lotsize)!==1)return false;
 return row.exch_seg==='BSE'||row.instrumenttype==='EQ'||/-(EQ|BE|BZ|SM|ST)$/.test(row.symbol||'');
}
function isPaperInstrument(row,date=today()){return isCashEquity(row)||isPaperOption(row,date);}
function paperContract(row){
 const equity=isCashEquity(row);
 const contract={exchange:row.exch_seg,symboltoken:String(row.token),tradingsymbol:row.symbol,
  instrumenttype:equity?'EQ':row.instrumenttype,assetClass:equity?'EQUITY':row.instrumenttype==='OPTIDX'?'INDEX_OPTION':'STOCK_OPTION',
  underlying:row.name,lotSize:equity?1:Number(row.lotsize),tickSize:Number(row.tick_size)/100,expiry:equity?null:expiryDate(row.expiry)};
 if(!row.token||!row.symbol||!Number.isSafeInteger(contract.lotSize)||contract.lotSize<=0||!Number.isFinite(contract.tickSize)||contract.tickSize<=0)throw new Error('Invalid contract metadata');
 return contract;
}
function searchPaperContracts(rows,query){
 const words=String(query||'').toUpperCase().trim().split(/\s+/).filter(Boolean);if(!words.length)return [];
 const date=today(); // Once per request: never create a timezone formatter for every master row.
 const underlying=words.filter(w=>!/^\d/.test(w)&&!['CE','PE','NFO','BFO','NSE','BSE'].includes(w)).join('');
 const matches=[];
 for(const row of rows){
  if(!isPaperInstrument(row,date))continue;
  const equity=isCashEquity(row),strike=equity?'':Number(row.strike)/100;
  const text=`${row.symbol} ${row.name} ${row.expiry||''} ${strike} ${row.exch_seg}`.toUpperCase();
  if(!words.every(word=>text.includes(word)))continue;
  try{matches.push({row,contract:paperContract(row),rank:String(row.name||'').toUpperCase().replace(/\s/g,'')===underlying?0:1});}
  catch(_){/* Malformed metadata must not hide the remaining valid results. */}
 }
 return matches.sort((a,b)=>a.rank-b.rank||(a.contract.expiry||'').localeCompare(b.contract.expiry||'')||a.contract.tradingsymbol.localeCompare(b.contract.tradingsymbol))
  .slice(0,50).map(({row,contract:c})=>({...c,token:c.symboltoken,symbol:c.tradingsymbol,lotsize:c.lotSize,
    name:c.assetClass==='EQUITY'?`${row.name} · ${row.symbol}`:`${row.name} ${Number(row.strike)/100} ${row.symbol.slice(-2)}`,
    strike:c.assetClass==='EQUITY'?null:Number(row.strike)/100,optionType:c.assetClass==='EQUITY'?'':row.symbol.match(/(CE|PE)$/)?.[1]||'',expiry:row.expiry||''}));
}
module.exports={isPaperOption,isPaperInstrument,isCashEquity,paperContract,searchPaperContracts};
