// SmartAPI FULL quotes include exchange feed time. Never substitute HTTP receipt
// time for missing exchange freshness when allowing an unattended entry.
function quoteTime(value) {
  if (typeof value === 'number') return value < 1e12 ? value * 1000 : value;
  if (typeof value !== 'string' || !value.trim()) return NaN;
  if (/^\d{10,13}$/.test(value)) return quoteTime(Number(value));
  if (/T.*(?:Z|[+-]\d\d:\d\d)$/.test(value)) return Date.parse(value);
  const match = value.match(/^(\d{2})-([A-Za-z]{3})-(\d{4}) (\d{2}:\d{2}:\d{2})$/);
  if (!match) return NaN;
  const month = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'].indexOf(match[2].toUpperCase()) + 1;
  return month ? Date.parse(`${match[3]}-${String(month).padStart(2,'0')}-${match[1]}T${match[4]}+05:30`) : NaN;
}
module.exports = { quoteTime };
