const Metric = require('../models/Metric.model');
const Program = require('../models/Program.model');
const Fact = require('../models/Fact.model');
const Target = require('../models/Target.model');
const { orgFigures, periodFilter, resolveTotalCore, resolveProgramIds } = require('./facts.service');
const { signatureKey, slugifyName } = require('../utils/dimensions');
const { memo } = require('../utils/memo');
const { splitByProgramme } = require('./breakdowns.service');
const { mergeTargets } = require('../utils/metricMerge');
const catalogCache = require('./catalog.cache');

/**
 * Derived views over the recorded facts: comparisons across programmes,
 * period-over-period change, and conversion between metrics.
 *
 * Everything here goes through `orgFigures`, which resolves one figure per
 * programme within a single dimension signature. Nothing in this file sums
 * across signatures, so a comparison can never report a number the programme
 * pages disagree with.
 */

function notFound(message) {
  return Object.assign(new Error(message), { status: 404 });
}

/** Years that hold facts anywhere, newest first. */
async function yearsWithData() {
  const rows = await Fact.aggregate([
    { $match: { isCurrent: true, year: { $ne: null } } },
    { $group: { _id: '$year' } },
    { $sort: { _id: -1 } },
  ]);
  return rows.map((r) => r._id);
}

/**
 * Headline figures plus the change behind them.
 *
 * A delta is only reported when the same metric has a figure in two comparable
 * years. Facts recorded as all-time carry no year and are deliberately left out
 * of the series: comparing an all-time total against one year's figure would
 * manufacture growth that nobody recorded. A metric with one year of data gets
 * `delta: null` and an empty series, and the UI shows no badge rather than a
 * flattering one.
 */
/** The Overview is the most-read page in the system and the most expensive. */
const SCORECARD_TTL_MS = 20_000;

function scorecard(options = {}) {
  return memo(`scorecard::${options.year ?? 'all'}`, SCORECARD_TTL_MS, () => computeScorecard(options));
}

async function computeScorecard({ year } = {}) {
  const metrics = await Metric.find({ isArchived: false, headlineOrder: { $ne: null } }).sort({
    headlineOrder: 1,
    category: 1,
    key: 1,
  });
  if (metrics.length === 0) return { totals: [], years: [] };

  const years = await yearsWithData();

  // One reduction per year, plus the headline. The year list is short and each
  // reduction is independent, so they run together — done one after another
  // this was the slowest thing in the system, and it is on the front page.
  const ordered = [...years].sort((a, b) => a - b);
  const [current, ...perYear] = await Promise.all([
    orgFigures({ metrics, year }),
    ...ordered.map((y) => orgFigures({ metrics, year: y })),
  ]);

  const byYear = new Map(ordered.map((y, i) => [y, perYear[i]]));

  const totals = metrics.map((metric) => {
    const id = String(metric._id);
    const figure = current.get(id);

    const series = [];
    for (const [y, figures] of byYear) {
      const point = figures.get(id);
      if (point && point.total !== null) series.push({ year: y, value: point.total });
    }

    // With a year selected, compare like for like against the year before it.
    // Without one, compare the two most recent years that hold data.
    let delta = null;
    if (series.length >= 2) {
      const to = year ? series.find((p) => p.year === Number(year)) : series[series.length - 1];
      const from = to ? series.filter((p) => p.year < to.year).pop() : null;

      if (to && from && from.value !== 0) {
        delta = {
          from: from.value,
          to: to.value,
          fromYear: from.year,
          toYear: to.year,
          change: to.value - from.value,
          percent: ((to.value - from.value) / Math.abs(from.value)) * 100,
        };
      }
    }

    return {
      key: metric.key,
      label: metric.headlineLabel ?? metric.label,
      metricLabel: metric.label,
      description: metric.description ?? null,
      unit: metric.unit,
      value: figure.total,
      programCount: figure.contributions.length,
      basis: figure.total === null ? 'no_data' : figure.anyDerived ? 'partly_derived' : 'recorded_total',
      delta,
      series,
    };
  });

  return { totals, years };
}

/**
 * One metric ranked across every reportable programme.
 *
 * Without `groupBy` this reads the per-programme contributions straight off the
 * same reduction the organisation total uses, so the parts always add up to the
 * headline figure shown above them.
 *
 * With `groupBy`, an additive metric is split programme by programme and each
 * split is topped up to that programme's figure, so every programme counted in
 * the headline is in the chart and the chart adds up to the headline. An
 * average keeps the old behaviour: only programmes that recorded the axis.
 */
async function compare({ metricKey, year, from, to, groupBy = null }) {
  const metric = await Metric.findOne({ key: metricKey, isArchived: false });
  if (!metric) throw notFound(`Unknown metric "${metricKey}".`);

  const meta = { key: metric.key, label: metric.label, unit: metric.unit, aggregation: metric.aggregation };

  if (!groupBy) {
    const figures = await orgFigures({ metrics: [metric], year, from, to });
    const figure = figures.get(String(metric._id));
    const total = figure.total;

    const rows = [...figure.contributions]
      .sort((a, b) => b.value - a.value)
      .map((c) => ({
        pageKey: c.pageKey,
        name: c.name,
        value: c.value,
        basis: c.basis,
        derivedFrom: c.derivedFrom,
        share: total ? c.value / total : null,
      }));

    return { metric: meta, groupBy: null, total, rows };
  }

  const dimension = slugifyName(groupBy);
  if (!metric.allowedDimensions.includes(dimension)) {
    throw Object.assign(new Error(`"${metric.label}" cannot be broken down by ${groupBy}.`), { status: 422 });
  }

  /**
   * One row per programme, each split along the axis and topped up to the
   * programme's own figure — the one the headline above it counts — so the
   * rows add up to the headline. Pre-MEST splits 759 of its 761 by gender;
   * the other two are "Not disclosed" here, not missing. See
   * breakdowns.service.
   *
   * Additive metrics only; an average has no remainder to show, and keeps the
   * recorded split.
   */
  if (metric.aggregation === 'sum') {
    const [allPrograms, allMetrics] = await Promise.all([catalogCache.programs(), catalogCache.metrics()]);
    const holders = allPrograms.filter((p) => p.isReportable && !p.isArchived);
    const figures = await orgFigures({ metrics: [metric], year, from, to });
    const perProgram =
      (
        await splitByProgramme({
          holders,
          allPrograms,
          metrics: [metric],
          axes: { [metric.key]: [dimension] },
          rolled: figures,
          merges: mergeTargets(allMetrics, [metric]),
          year,
        })
      )
        .get(metric.key)
        ?.get(dimension) ?? new Map();

    const programById = new Map(holders.map((p) => [String(p._id), p]));
    const grouped = [...perProgram.entries()]
      .map(([programId, parts]) => {
        const program = programById.get(programId);
        const subtotal = [...parts.values()].reduce((sum, v) => sum + v, 0);
        return {
          pageKey: program?.pageKey ?? null,
          name: program?.name ?? '',
          total: subtotal,
          segments: [...parts.entries()]
            .map(([value, amount]) => ({ value, amount, share: subtotal ? amount / subtotal : null }))
            .sort((a, b) => b.amount - a.amount),
        };
      })
      .filter((row) => row.total > 0)
      .sort((a, b) => b.total - a.total);

    return {
      metric: meta,
      groupBy: dimension,
      total: grouped.reduce((sum, row) => sum + row.total, 0),
      rows: grouped,
    };
  }

  const programs = await Program.find({ isReportable: true, isArchived: false })
    .select('_id name pageKey')
    .lean();
  const programById = new Map(programs.map((p) => [String(p._id), p]));

  const rows = await Fact.aggregate([
    {
      $match: {
        isCurrent: true,
        metric: metric._id,
        program: { $in: programs.map((p) => p._id) },
        dimensionSignatureKey: signatureKey([dimension]),
        ...periodFilter({ year, from, to }),
      },
    },
    {
      $group: {
        _id: { program: '$program', value: `$dimensions.${dimension}` },
        sum: { $sum: '$value' },
        avg: { $avg: '$value' },
      },
    },
  ]);

  const byProgram = new Map();
  for (const row of rows) {
    const key = String(row._id.program);
    if (!byProgram.has(key)) byProgram.set(key, []);
    byProgram.get(key).push({
      value: row._id.value ?? 'unspecified',
      amount: metric.aggregation === 'avg' ? row.avg : row.sum,
    });
  }

  const grouped = [...byProgram.entries()]
    .map(([programId, segments]) => {
      const program = programById.get(programId);
      const subtotal = segments.reduce((sum, s) => sum + s.amount, 0);
      return {
        pageKey: program?.pageKey ?? null,
        name: program?.name ?? '',
        total: subtotal,
        segments: segments
          .sort((a, b) => b.amount - a.amount)
          .map((s) => ({ ...s, share: subtotal ? s.amount / subtotal : null })),
      };
    })
    .sort((a, b) => b.total - a.total);

  return { metric: meta, groupBy: dimension, total: null, rows: grouped };
}

/**
 * The training conversion: enrolled → graduated → employed.
 *
 * Each stage's conversion is measured against the stage immediately before it.
 * When a stage has nothing recorded, the stages after it report `conversion:
 * null` rather than silently measuring against an earlier stage — a 24%
 * employment rate computed off enrolment instead of graduation is a different
 * claim, and not one the data supports.
 */
const FUNNEL_STAGES = ['learners_total', 'graduates', 'graduates_employed'];

/**
 * Wording for a stage whose metric label does not fit the funnel.
 *
 * `graduates_employed` is labelled "Jobs created" for the Digital Skills
 * pages. Here it is the last step of one group of people moving through
 * training, and the percentage beside it is the share of graduates who found
 * work — so the stage keeps the wording that describes the people. A funnel
 * reading "Learners trained → Graduates → Jobs created" would be counting two
 * different things and calling the ratio a conversion rate.
 */
const STAGE_LABELS = { graduates_employed: 'Graduates employed' };

async function funnel({ year, from, to } = {}) {
  const found = await Metric.find({ key: { $in: FUNNEL_STAGES }, isArchived: false });
  const ordered = FUNNEL_STAGES.map((key) => found.find((m) => m.key === key)).filter(Boolean);
  if (ordered.length === 0) return { stages: [] };

  const figures = await orgFigures({ metrics: ordered, year, from, to });

  let previous = null;
  const stages = ordered.map((metric) => {
    const figure = figures.get(String(metric._id));
    const value = figure.total;

    const conversion = previous !== null && previous > 0 && value !== null ? value / previous : null;
    previous = value;

    return {
      key: metric.key,
      label: STAGE_LABELS[metric.key] ?? metric.label,
      unit: metric.unit,
      value,
      programCount: figure.contributions.length,
      basis: value === null ? 'no_data' : figure.anyDerived ? 'partly_derived' : 'recorded_total',
      conversion,
    };
  });

  return { stages };
}

/**
 * One metric across whole years for one programme.
 *
 * Each year is resolved the same way the programme page resolves its headline
 * — a recorded total when there is one, otherwise the finest complete
 * breakdown — so the columns and the figure above them can never disagree.
 */
async function byYear({ programId, metricKey, includeDescendants = false }) {
  const metric = await Metric.findOne({ key: metricKey, isArchived: false });
  if (!metric) throw notFound(`Unknown metric "${metricKey}".`);

  const programIds = await resolveProgramIds(programId, { includeDescendants });

  const rows = await Fact.aggregate([
    { $match: { isCurrent: true, metric: metric._id, program: { $in: programIds }, year: { $ne: null } } },
    { $group: { _id: '$year' } },
    { $sort: { _id: 1 } },
  ]);

  const points = [];
  for (const { _id: year } of rows) {
    const resolved = await resolveTotalCore({ programIds, metric, year });
    if (resolved.total !== null) points.push({ year, value: resolved.total, basis: resolved.basis });
  }

  return { metric: { key: metric.key, label: metric.label, unit: metric.unit }, points };
}

/**
 * What a programme committed to, beside what it has done.
 *
 * The actual is computed from the facts rather than read from the target row,
 * even where the source states one. They are not always the same: the
 * Fellowship sheet states 16,684 learners with disabilities against its
 * target, which is its own active-learner figure rather than its learner one.
 * Both are returned — `actual` from the facts, `statedActual` as the source
 * wrote it — so a page can show the disagreement instead of picking a side.
 *
 * Matched on the exact coordinate: same metric, same period, same dimensions.
 * A target for rural learners is answered by the rural learner fact and by
 * nothing else, which is the same rule every aggregation in the system follows.
 */
async function targets({ programId }) {
  const rows = await Target.find({ program: programId })
    .populate('metric', 'key label unit currency')
    .sort({ periodStart: 1, value: -1 })
    .lean();

  if (rows.length === 0) return { targets: [] };

  const facts = await Fact.find({
    program: programId,
    isCurrent: true,
    metric: { $in: [...new Set(rows.map((r) => String(r.metric._id)))] },
  })
    .select('metric periodType periodStart dimensionKey value')
    .lean();

  const at = (metric, periodType, periodStart, dimensionKey) =>
    `${metric}|${periodType}|${periodStart ? new Date(periodStart).toISOString() : 'null'}|${dimensionKey}`;

  const actuals = new Map();
  for (const fact of facts) {
    const key = at(fact.metric, fact.periodType, fact.periodStart, fact.dimensionKey ?? '');
    actuals.set(key, (actuals.get(key) ?? 0) + fact.value);
  }

  return {
    targets: rows.map((row) => {
      const actual = actuals.get(
        at(row.metric._id, row.periodType, row.periodStart, row.dimensionKey ?? '')
      );

      return {
        label: row.label ?? row.metric.label,
        metricKey: row.metric.key,
        metricLabel: row.metric.label,
        unit: row.metric.unit,
        currency: row.metric.currency ?? null,
        periodLabel: row.periodLabel,
        year: row.year ?? null,
        dimensions: row.dimensions ?? {},
        target: row.value,
        actual: actual ?? null,
        statedActual: row.statedActual ?? null,
        sourceRef: row.sourceRef ?? null,
      };
    }),
  };
}

module.exports = { scorecard, compare, funnel, byYear, yearsWithData, targets };
