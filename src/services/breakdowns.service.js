const mongoose = require('mongoose');
const Fact = require('../models/Fact.model');
const { signatureKey } = require('../utils/dimensions');
const { collapsePeriods } = require('../utils/collapsePeriods');
const { remapMetric } = require('../utils/metricMerge');

/**
 * Breakdowns that add up to the figure they break down.
 *
 * A page's breakdowns normally show whatever was recorded along an axis. On a
 * roll-up that often falls short of the card above it, because only some of
 * its programmes split along that axis. Venture Support's enterprises by gender
 * left out every UNDP and Fellowship venture, and Digital Skills' people
 * trained by gender came to 1,773 against 1,775, because Pre-MEST's sheet
 * splits 759 of its 761 by gender.
 *
 * Built here one programme at a time instead:
 *
 *   1. The programme's figure is the one its card already counts (its
 *      contribution to the roll-up), so the two can never disagree.
 *   2. Its split is what it recorded on that axis, or, when it recorded the
 *      axis only crossed with another (Absa's gender × region), that cross
 *      with the other axis added out.
 *   3. Whatever the split leaves out is shown, never dropped: "Not disclosed"
 *      for gender, "Not recorded" (or the catalog's own unknown value) for
 *      anything else.
 *
 * Three axes are not recorded at all and come from the catalog: `programme`,
 * `venture_support_stage` (Early or Growth, from where a programme sits under
 * Venture Support) and `profession` (from each programme's `profession`
 * setting, unless it recorded professions itself).
 *
 * Only additive metrics are completed. Averages do not have a remainder.
 */

const FILL = { gender: 'undisclosed' };
const UNKNOWN = 'unknown';

/**
 * Per programme, per axis, the value → amount split for each requested metric.
 *
 *   holders     reportable programmes in scope (lean)
 *   allPrograms every programme, for inherited settings
 *   metrics     the metrics to split (documents)
 *   axes        metric key → axis names
 *   rolled      the rollUp() result for these metrics over these holders
 *   merges      source metric id → target id (see utils/metricMerge)
 *   year        optional
 *
 * Returns Map<metricKey, Map<axis, Map<programId, Map<value, amount>>>>.
 */
async function splitByProgramme({ holders, allPrograms, metrics, axes, rolled, merges, year }) {
  const additive = metrics.filter((m) => m.aggregation === 'sum' && (axes[m.key] ?? []).length > 0);
  if (additive.length === 0 || holders.length === 0) return new Map();

  const metricIds = [
    ...additive.map((m) => m._id),
    ...[...merges.entries()]
      .filter(([, target]) => additive.some((m) => String(m._id) === String(target)))
      .map(([source]) => source),
  ];

  const match = {
    isCurrent: true,
    metric: { $in: metricIds.map((id) => new mongoose.Types.ObjectId(String(id))) },
    program: { $in: holders.map((p) => p._id) },
  };
  if (year) match.year = Number(year);

  const raw = await Fact.aggregate([
    { $match: match },
    {
      $group: {
        _id: {
          program: '$program',
          metric: '$metric',
          signature: '$dimensionSignature',
          dimensions: '$dimensions',
          periodType: '$periodType',
        },
        sum: { $sum: '$value' },
        avg: { $avg: '$value' },
        count: { $sum: 1 },
      },
    },
  ]);

  const rows = collapsePeriods(
    remapMetric(raw, merges),
    (r) => `${r._id.metric}::${r._id.program}::${signatureKey(r._id.signature ?? [])}`,
    (r) => JSON.stringify(r._id.dimensions ?? {})
  );

  // program → metric → signature key → { signature, rows }
  const index = new Map();
  for (const row of rows) {
    const p = String(row._id.program);
    const m = String(row._id.metric);
    const sig = row._id.signature ?? [];
    const k = signatureKey(sig);
    if (!index.has(p)) index.set(p, new Map());
    if (!index.get(p).has(m)) index.get(p).set(m, new Map());
    const bySig = index.get(p).get(m);
    if (!bySig.has(k)) bySig.set(k, { signature: sig, rows: [] });
    bySig.get(k).rows.push({ dimensions: row._id.dimensions ?? {}, amount: row.sum });
  }

  const byId = new Map(allPrograms.map((p) => [String(p._id), p]));
  const out = new Map();

  for (const metric of additive) {
    const contributions = rolled.get(String(metric._id))?.contributions ?? [];
    const perAxis = new Map();

    for (const axis of axes[metric.key]) {
      const perProgram = new Map();

      for (const c of contributions) {
        const program = byId.get(String(c.programId));
        if (!program || c.value == null) continue;
        const bySig = index.get(String(c.programId))?.get(String(metric._id)) ?? new Map();
        perProgram.set(String(c.programId), split(axis, program, c.value, bySig, byId));
      }

      perAxis.set(axis, perProgram);
    }

    out.set(metric.key, perAxis);
  }

  return out;
}

/** One programme's split along one axis, topped up to `total`. */
function split(axis, program, total, bySig, byId) {
  if (axis === 'programme') return new Map([[program.pageKey, total]]);
  if (axis === 'venture_support_stage') return new Map([[stageOf(program, byId) ?? UNKNOWN, total]]);

  let parts = recorded(axis, bySig);
  let fill = FILL[axis] ?? UNKNOWN;

  if (axis === 'profession' && parts.size === 0) {
    const rule = program.profession ?? null;
    if (rule?.all) {
      parts = new Map([[rule.all, total]]);
    } else if (rule?.track) {
      for (const [track, amount] of recorded('track', bySig)) {
        add(parts, rule.track[track] ?? UNKNOWN, amount);
      }
      if (rule.remainder) fill = rule.remainder;
    }
  }

  const covered = [...parts.values()].reduce((s, v) => s + v, 0);
  // A split larger than its total cannot be completed; it is shown as recorded
  // rather than trimmed to fit.
  if (total - covered > 1e-9) add(parts, fill, total - covered);
  return parts;
}

/**
 * What a programme recorded along one axis: its own breakdown on that axis
 * when it has one, otherwise a two-axis cross with the other axis added out.
 * The cross is picked by name when several exist, so the answer never depends
 * on query order.
 */
function recorded(axis, bySig) {
  const parts = new Map();
  const own = bySig.get(signatureKey([axis]));
  const source =
    own ??
    [...bySig.entries()]
      .filter(([, b]) => b.signature.length === 2 && b.signature.includes(axis))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, b]) => b)[0];

  for (const row of source?.rows ?? []) add(parts, row.dimensions[axis] ?? UNKNOWN, row.amount);
  return parts;
}

/** Early or growth, from the nearest grouping that says. */
function stageOf(program, byId) {
  if (program.ventureStage) return program.ventureStage;
  for (const id of [...(program.ancestors ?? [])].reverse()) {
    const stage = byId.get(String(id))?.ventureStage;
    if (stage) return stage;
  }
  return null;
}

function add(map, key, amount) {
  map.set(key, (map.get(key) ?? 0) + amount);
}

/**
 * The completed breakdowns for a page, in the summary's breakdown shape:
 * Map<metricKey, Array<{ dimension, dimensions, rows }>>, one entry per axis
 * in the order the page asked for them. An axis with nothing to show is left
 * out.
 */
async function completeBreakdowns(params) {
  const split = await splitByProgramme(params);
  const out = new Map();

  for (const [metricKey, perAxis] of split) {
    const panels = [];
    for (const [axis, perProgram] of perAxis) {
      const combined = new Map();
      for (const parts of perProgram.values()) for (const [value, amount] of parts) add(combined, value, amount);
      if (combined.size === 0) continue;

      panels.push({
        dimension: axis,
        dimensions: [axis],
        rows: [...combined.entries()]
          .map(([value, amount]) => ({ dimensions: { [axis]: value }, periodStart: null, periodLabel: null, value: amount, factCount: 0 }))
          .sort((a, b) => b.value - a.value),
      });
    }
    out.set(metricKey, panels);
  }

  return out;
}

module.exports = { splitByProgramme, completeBreakdowns };
