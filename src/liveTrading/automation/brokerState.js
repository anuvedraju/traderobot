function bodyOf(response) {
  return response?.data && !Array.isArray(response.data) ? response.data : response;
}
function brokerRows(response, label = 'order book') {
  const body = bodyOf(response);
  if (response?.status === false || response?.success === false || body?.status === false || body?.success === false || !Array.isArray(body?.data)) {
    throw new Error(`Broker ${label} unavailable`);
  }
  return body.data;
}
const statusOf = order => String(order?.orderstatus || order?.status || '').trim().toLowerCase().replace(/^canceled$/, 'cancelled');
function filledQuantity(order) {
  const raw = order?.filledshares ?? order?.filledquantity ?? order?.filled_quantity;
  if (raw !== undefined && raw !== null && raw !== '') {
    const value = Number(raw);
    return Number.isSafeInteger(value) && value >= 0 ? value : NaN;
  }
  if (order?.unfilledshares != null && order.unfilledshares !== '') {
    const requested = Number(order.quantity), unfilled = Number(order.unfilledshares);
    if (Number.isSafeInteger(requested) && Number.isSafeInteger(unfilled) && unfilled >= 0 && requested >= unfilled) return requested - unfilled;
  }
  // A completed order is definitely filled. Missing fill data on a pending or
  // cancelled order is uncertain; do not infer zero from a successful cancel call.
  return statusOf(order) === 'complete' ? Number(order.quantity) : NaN;
}
function verifyOwnedEntry(signal, row) {
  const expected = signal.orderProposal?.order;
  return row && String(row.orderid) === String(signal.brokerOrderId) &&
    String(row.transactiontype).toUpperCase() === 'BUY' && expected &&
    String(row.symboltoken) === String(expected.symboltoken) && row.exchange === expected.exchange &&
    row.ordertag === signal.executionTag;
}
module.exports = { bodyOf, brokerRows, statusOf, filledQuantity, verifyOwnedEntry };
