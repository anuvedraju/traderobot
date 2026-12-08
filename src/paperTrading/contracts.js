// Paper-only instrument policy. Live search and Telegram index resolution are unchanged.
const {expiryDate,today}=require('../common/telegram/instrumentResolver');
function isPaperOption(row){
 return ['NFO','BFO'].includes(row.exch_seg)&&['OPTIDX','OPTSTK'].includes(row.instrumenttype)&&expiryDate(row.expiry)>=today();
}
function paperContract(row){
 const contract={exchange:row.exch_seg,symboltoken:String(row.token),tradingsymbol:row.symbol,
  instrumenttype:row.instrumenttype,underlying:row.name,lotSize:Number(row.lotsize),tickSize:Number(row.tick_size)/100,expiry:expiryDate(row.expiry)};
 if(!row.token||!row.symbol||!Number.isSafeInteger(contract.lotSize)||contract.lotSize<=0||!Number.isFinite(contract.tickSize)||contract.tickSize<=0)throw new Error('Invalid contract metadata');
 return contract;
}
function searchPaperContracts(rows,query){
 const words=String(query||'').toUpperCase().trim().split(/\s+/).filter(Boolean);if(!words.length)return [];
 return rows.filter(row=>isPaperOption(row)&&words.every(word=>`${row.symbol} ${row.name} ${row.expiry} ${Number(row.strike)/100}`.toUpperCase().includes(word)))
  .sort((a,b)=>expiryDate(a.expiry).localeCompare(expiryDate(b.expiry))).slice(0,30).map(row=>{
   const c=paperContract(row);return {...c,token:c.symboltoken,symbol:c.tradingsymbol,lotsize:c.lotSize,
    name:`${row.name} ${Number(row.strike)/100} ${row.symbol.slice(-2)}`,strike:Number(row.strike)/100,optionType:row.symbol.match(/(CE|PE)$/)?.[1]||'',expiry:row.expiry};
  });
}
module.exports={isPaperOption,paperContract,searchPaperContracts};
