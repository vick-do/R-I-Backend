/**
 * Metrics read as another metric (`Metric.reportAs`).
 *
 * Returns a Map from each source metric's id to the id of the metric it is
 * read as, for those sources whose target is among `requested`. A source whose
 * target was not asked for is left alone, so asking for `graduates_employed`
 * by itself still answers with it.
 *
 * `catalog` is every metric; `requested` the ones being computed.
 */
function mergeTargets(catalog, requested) {
  const byKey = new Map(catalog.map((m) => [m.key, m]));
  const wanted = new Set(requested.map((m) => String(m._id)));
  const out = new Map();

  for (const metric of catalog) {
    if (!metric.reportAs) continue;
    const target = byKey.get(metric.reportAs);
    if (target && wanted.has(String(target._id))) out.set(String(metric._id), target._id);
  }
  return out;
}

/**
 * Rewrites the metric on grouped aggregation rows (`row._id.metric`) to the
 * metric it is read as. Rows are copied, never changed in place.
 */
function remapMetric(rows, merges) {
  if (merges.size === 0) return rows;
  return rows.map((row) => {
    const target = merges.get(String(row._id.metric));
    return target ? { ...row, _id: { ...row._id, metric: target } } : row;
  });
}

module.exports = { mergeTargets, remapMetric };
