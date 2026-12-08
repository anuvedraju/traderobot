// IST has no daylight-saving transitions. All paper session boundaries use IST.
function session(at) {
  const local = new Date(at + 330 * 60000);
  return { date: local.toISOString().slice(0,10), minute: local.getUTCHours()*60+local.getUTCMinutes() };
}
const intraday = row => (row.producttype || 'INTRADAY') === 'INTRADAY';
module.exports = { session, intraday, cutoff: 15*60+25 };
