const {getSmartApi}=require('../../controllers/authorizationController');
let nextRequest=0;
async function proposalQuote(signal, getApi=getSmartApi) {
  const order=signal.orderProposal?.order;
  if (!order || Date.now()<nextRequest) return null;
  nextRequest=Date.now()+1000;
  let timeout;
  try {
    const response=await Promise.race([
      getApi().marketData({mode:'LTP',exchangeTokens:{[order.exchange]:[order.symboltoken]}}),
      new Promise((_,reject)=>{timeout=setTimeout(()=>reject(new Error('Quote timeout')),1500);}),
    ]);
    const payload=response?.data?.fetched ? response : response?.data;
    if (payload?.status!==true) return null;
    const row=payload.data?.fetched?.find(item=>String(item.symbolToken)===order.symboltoken && item.exchange===order.exchange);
    const price=Number(row?.ltp);
    return Number.isFinite(price)&&price>0 ? {price,at:new Date().toISOString()} : null;
  } catch (_) {return null;} finally {clearTimeout(timeout);}
}
module.exports={proposalQuote};
