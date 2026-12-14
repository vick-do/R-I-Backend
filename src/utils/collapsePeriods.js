/**
 * Collapses the period axis inside one bucket.
 *
 * A programme may hold BOTH an all-time figure and periodic ones for the same
 * metric and breakdown — Grow records its gender split all-time and again for
 * each year. Adding those together double-counts in exactly the way mixing
 * dimension signatures does: it reported 1,202 women against a programme of
 * 793 people.
 *
 * So the all-time reading wins wherever it exists, and periodic figures are
 * summed only when it does not. Callers that pin a year never reach this —
 * their match already restricts the period.
 *
 * `bucketOf` names the group within which the rule applies; `rowKey` names one
 * coordinate inside it.
 */
function collapsePeriods(rows, bucketOf, rowKey) {
  const hasAllTime = new Set();
  for (const row of rows) {
    if (row._id.periodType === 'all_time') hasAllTime.add(bucketOf(row));
  }

  const merged = new Map();
  for (const row of rows) {
    const bucket = bucketOf(row);
    if (hasAllTime.has(bucket) && row._id.periodType !== 'all_time') continue;

    const key = `${bucket}::${rowKey(row)}`;
    const existing = merged.get(key);

    if (!existing) {
      merged.set(key, { ...row, _id: { ...row._id } });
      continue;
    }

    const count = existing.count + row.count;
    existing.avg = (existing.avg * existing.count + row.avg * row.count) / count;
    existing.sum += row.sum;
    existing.count = count;
  }

  return [...merged.values()];
}

module.exports = { collapsePeriods };
