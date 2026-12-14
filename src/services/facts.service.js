const mongoose = require('mongoose');
require('../models'); // history() populates ImportBatch, which must be registered
const Fact = require('../models/Fact.model');
const Metric = require('../models/Metric.model');
const Program = require('../models/Program.model');
const { buildDimensionFields, signatureKey, slugifyName } = require('../utils/dimensions');
const { buildPeriod } = require('../utils/period');
const { collapsePeriods } = require('../utils/collapsePeriods');
const { mergeTargets, remapMetric } = require('../utils/metricMerge');
const { completeBreakdowns } = require('./breakdowns.service');
const audit = require('./audit.service');
const catalogCache = require('./catalog.cache');
const { memo, invalidate } = require('../utils/memo');

/**
 * Writes a fact append-only.
 *
 * If a current fact already exists at the same coordinate
 * (program × metric × period × dimensions):
 *   • identical value  → no-op, so re-running an import is harmless
 *   • different value  → the existing row is marked superseded and a new
 *                        version is written, preserving the old number
 *
 * Returns { fact, outcome } where outcome is 'created' | 'updated' | 'unchanged'.
 */
async function writeFact({
  program,
  metric,
  period,
  dimensions = {},
  value,
  source = 'manual',
  sourceRef = null,
  batch = null,
  user = null,
  note = null,
  session = null,
}) {
  const dimFields = buildDimensionFields(dimensions);
  const periodFields = period.periodType ? period : buildPeriod(period);

  const coordinate = {
    program: program._id ?? program,
    metric: metric._id ?? metric,
    periodType: periodFields.periodType,
    periodStart: periodFields.periodStart,
    dimensionKey: dimFields.dimensionKey,
    isCurrent: true,
  };

  const existing = await Fact.findOne(coordinate).session(session);

  if (existing && existing.value === Number(value)) {
    return { fact: existing, outcome: 'unchanged' };
  }

  if (existing) {
    existing.isCurrent = false;
    await existing.save({ session });
  }

  // Any figure changing makes every computed page that could contain it wrong,
  // so they all go. There are a handful of them and they cost a query to
  // rebuild; serving a stale figure costs trust.
  invalidate('summary::', 'org-totals::', 'scorecard::', 'compare::', 'funnel::');

  const [fact] = await Fact.create(
    [
      {
        program: coordinate.program,
        metric: coordinate.metric,
        periodType: periodFields.periodType,
        periodStart: periodFields.periodStart,
        periodEnd: periodFields.periodEnd,
        periodLabel: periodFields.periodLabel,
        year: periodFields.year ?? null,
        ...dimFields,
        value: Number(value),
        source,
        sourceRef,
        batch,
        version: existing ? existing.version + 1 : 1,
        isCurrent: true,
        supersedes: existing?._id ?? null,
        enteredBy: user?._id ?? user ?? null,
        note,
      },
    ],
    { session }
  );

  return { fact, outcome: existing ? 'updated' : 'created' };
}

/** Writes a fact and records an audit entry. Used by the manual-entry path. */
async function writeFactAudited(params, req) {
  const { fact, outcome } = await writeFact(params);
  if (outcome !== 'unchanged') {
    await audit.record({
      action: outcome === 'created' ? 'fact.create' : 'fact.update',
      entityType: 'Fact',
      entityId: fact._id,
      actor: params.user,
      after: {
        value: fact.value,
        periodLabel: fact.periodLabel,
        dimensionKey: fact.dimensionKey,
        metric: params.metric?.label ?? params.metric?.key ?? null,
        program: params.program?.name ?? null,
      },
      // Names the coordinate, not just the number: the audit log is read by
      // someone asking "who changed Grow's learner count", and "Recorded All
      // time → 92" cannot answer that.
      summary: [
        outcome === 'created' ? 'Recorded' : 'Revised',
        params.metric?.label ?? params.metric?.key,
        params.program?.name ? `for ${params.program.name}` : null,
        `(${fact.periodLabel}${fact.dimensionKey ? `, ${fact.dimensionKey}` : ''})`,
        `→ ${fact.value}`,
      ]
        .filter(Boolean)
        .join(' '),
      req,
    });
  }
  return { fact, outcome };
}

/** Program ids to include when a query rolls a container up over its children. */
async function resolveProgramIds(programId, { includeDescendants = false } = {}) {
  const id = new mongoose.Types.ObjectId(programId);
  if (!includeDescendants) return [id];
  // Walked in memory: the tree is catalog, and reading it from the database on
  // every request was a round trip spent on something that changes monthly.
  const all = await catalogCache.programs();
  const descendants = all.filter((p) => (p.ancestors ?? []).some((a) => String(a) === String(id)));
  return [id, ...descendants.map((d) => d._id)];
}

function periodFilter({ periodType, year, from, to }) {
  const filter = {};
  if (periodType) filter.periodType = periodType;
  if (year) filter.year = Number(year);
  if (from || to) {
    filter.periodStart = {};
    if (from) filter.periodStart.$gte = new Date(from);
    if (to) filter.periodStart.$lt = new Date(to);
  }
  return filter;
}

function accumulator(aggregation) {
  // 'latest' is resolved after grouping, since it needs the newest period
  // rather than an arithmetic combination.
  return aggregation === 'avg' ? { $avg: '$value' } : { $sum: '$value' };
}

/**
 * Aggregates one metric.
 *
 * `groupBy` pins an exact dimension signature. Only facts broken down by
 * precisely those dimensions are combined — never a mix of totals and
 * breakdowns, which is what would otherwise double-count.
 */
async function aggregate({
  programId,
  metricKey,
  groupBy = [],
  includeDescendants = false,
  periodType,
  year,
  from,
  to,
  splitByPeriod = false,
}) {
  const metric = await Metric.findOne({ key: metricKey });
  if (!metric) {
    throw Object.assign(new Error(`Unknown metric "${metricKey}".`), { status: 404 });
  }

  const programIds = programId ? await resolveProgramIds(programId, { includeDescendants }) : null;

  return aggregateCore({ programIds, metric, groupBy, periodType, year, from, to, splitByPeriod });
}

/**
 * The aggregation itself, taking an already-resolved metric document and
 * programme id list.
 *
 * Callers that run many aggregations at once (programSummary) resolve those
 * once and reuse them. Going through the public `aggregate` instead would
 * re-query the metric and re-walk the programme tree for every single call —
 * on a roll-up node that turned ~60 aggregations into ~180 round trips.
 */
async function aggregateCore({
  programIds,
  metric,
  groupBy = [],
  periodType,
  year,
  from,
  to,
  splitByPeriod = false,
}) {
  // Normalise the requested names the same way stored facts were normalised,
  // so the signature the query asks for is the signature facts were stored with.
  const normalizedGroupBy = groupBy.map(slugifyName).filter(Boolean);

  const match = {
    isCurrent: true,
    metric: metric._id,
    dimensionSignatureKey: signatureKey(normalizedGroupBy),
    ...periodFilter({ periodType, year, from, to }),
  };

  if (programIds) {
    match.program = { $in: programIds };
  }

  const groupId = {};
  for (const name of [...normalizedGroupBy].sort()) {
    groupId[name] = `$dimensions.${name}`;
  }
  if (splitByPeriod) {
    groupId.periodStart = '$periodStart';
    groupId.periodLabel = '$periodLabel';
  }

  const rows = await Fact.aggregate([
    { $match: match },
    {
      $group: {
        _id: Object.keys(groupId).length ? groupId : null,
        value: accumulator(metric.aggregation),
        factCount: { $sum: 1 },
        latestValue: { $last: '$value' },
        latestPeriod: { $max: '$periodStart' },
      },
    },
    { $sort: { '_id.periodStart': 1, value: -1 } },
  ]);

  return {
    metric: {
      key: metric.key,
      label: metric.label,
      unit: metric.unit,
      currency: metric.currency ?? null,
      aggregation: metric.aggregation,
    },
    groupBy: [...normalizedGroupBy].sort(),
    rows: rows.map((row) => ({
      dimensions: row._id
        ? Object.fromEntries(Object.entries(row._id).filter(([k]) => !['periodStart', 'periodLabel'].includes(k)))
        : {},
      periodStart: row._id?.periodStart ?? null,
      periodLabel: row._id?.periodLabel ?? null,
      value: metric.aggregation === 'latest' ? row.latestValue : row.value,
      factCount: row.factCount,
    })),
  };
}

/**
 * Best available single number for a metric.
 *
 * Prefers a directly recorded programme total (signature []). When none exists,
 * falls back to summing the finest complete breakdown and reports which basis
 * was used, so the dashboard can show the number's provenance rather than
 * presenting a derived figure as if it had been entered directly.
 */
async function resolveTotal({ programId, metricKey, includeDescendants = false, periodType, year, from, to }) {
  const metric = await Metric.findOne({ key: metricKey });
  if (!metric) {
    throw Object.assign(new Error(`Unknown metric "${metricKey}".`), { status: 404 });
  }
  const programIds = programId ? await resolveProgramIds(programId, { includeDescendants }) : null;

  return resolveTotalCore({ programIds, metric, periodType, year, from, to });
}

/** resolveTotal against an already-resolved metric and programme id list. */
async function resolveTotalCore({ programIds, metric, periodType, year, from, to, signatures }) {
  const direct = await aggregateCore({
    programIds, metric, groupBy: [], periodType, year, from, to,
  });

  if (direct.rows.length > 0) {
    return { ...direct, total: direct.rows[0].value, basis: 'recorded_total' };
  }

  // The caller may already know which signatures exist; only look them up when
  // it does not.
  let available = signatures;
  if (!available) {
    const match = {
      isCurrent: true,
      metric: metric._id,
      ...periodFilter({ periodType, year, from, to }),
    };
    if (programIds) match.program = { $in: programIds };

    const rows = await Fact.aggregate([
      { $match: match },
      { $group: { _id: '$dimensionSignature', count: { $sum: 1 } } },
    ]);
    available = rows.map((r) => r._id);
  }

  if (available.length === 0) {
    return { ...direct, total: null, basis: 'no_data' };
  }

  // Prefer the breakdown with the fewest dimensions — it is the closest thing
  // to a total that the data actually contains. Several can tie: EdTech Mondays
  // reports its season by channel and again by platform. They are alternative
  // views, so exactly one is chosen, and the choice is settled by name rather
  // than by whatever order the database happened to return — a headline that
  // flips between two readings of the same season between page loads is worse
  // than either reading.
  const finest = [...available].sort(
    (a, b) => a.length - b.length || signatureKey(a).localeCompare(signatureKey(b))
  )[0];

  const derived = await aggregateCore({
    programIds, metric, groupBy: finest, periodType, year, from, to,
  });

  const total = derived.rows.reduce((sum, row) => sum + row.value, 0);

  return {
    ...derived,
    total: metric.aggregation === 'avg' && derived.rows.length ? total / derived.rows.length : total,
    basis: 'derived_from_breakdown',
    derivedFrom: finest,
  };
}

/**
 * One figure per programme for each metric, combined into an organisation total.
 *
 * Each programme contributes exactly one number per metric: its recorded total
 * when it has one, otherwise the sum of its finest breakdown. Taking one figure
 * per programme is what makes the roll-up safe — signatures are resolved within
 * a programme and never mixed across one.
 *
 * This is why Web3 counts. It records only a gender split (26 + 12) with no
 * standalone total; matching on signature `[]` only would silently drop those
 * 38 learners from the organisation figure.
 *
 * Returns a Map keyed by metric id, each entry carrying the combined `total`
 * and the per-programme `contributions` behind it. The contributions are what
 * let a caller rank programmes without running the reduction a second time and
 * risking a different answer — see `insights.service.js`.
 */
async function orgFigures({ metrics, year, from, to }) {
  const programs = await Program.find({ isReportable: true, isArchived: false })
    .select('_id name pageKey')
    .lean();
  return rollUp({ programs, metrics, year, from, to });
}

/**
 * The reduction itself, over whichever programmes the caller names.
 *
 * `orgFigures` runs it over every reportable programme for the Overview; a
 * roll-up page runs it over one branch of the tree. The rule is the same either
 * way and has to be: a branch total that disagreed with the organisation total
 * built from the same programmes would make one of the two wrong.
 */
async function rollUp({ programs, metrics, year, from, to }) {
  const programIds = programs.map((p) => p._id);
  const programById = new Map(programs.map((p) => [String(p._id), p]));

  // Metrics read as one of these are fetched with them and counted under it —
  // employees hired under jobs created — see `Metric.reportAs`.
  const merges = mergeTargets(await catalogCache.metrics(), metrics);

  // One pass over every requested metric across every reportable programme.
  const rawRows = await Fact.aggregate([
    {
      $match: {
        isCurrent: true,
        metric: {
          $in: [...metrics.map((m) => m._id), ...[...merges.keys()].map((id) => new mongoose.Types.ObjectId(id))],
        },
        program: { $in: programIds },
        ...periodFilter({ year, from, to }),
      },
    },
    {
      $group: {
        _id: {
          metric: '$metric',
          program: '$program',
          signature: '$dimensionSignature',
          periodType: '$periodType',
        },
        sum: { $sum: '$value' },
        avg: { $avg: '$value' },
        count: { $sum: 1 },
      },
    },
  ]);

  const rows = collapsePeriods(
    remapMetric(rawRows, merges),
    (r) => `${r._id.metric}::${r._id.program}::${signatureKey(r._id.signature ?? [])}`,
    () => ''
  );

  const out = new Map();

  for (const metric of metrics) {
    const forMetric = rows.filter((r) => String(r._id.metric) === String(metric._id));

    // Bucket by programme, then choose one figure per programme.
    const byProgram = new Map();
    for (const row of forMetric) {
      const key = String(row._id.program);
      if (!byProgram.has(key)) byProgram.set(key, []);
      byProgram.get(key).push(row);
    }

    const contributions = [];
    let anyDerived = false;

    for (const [programId, buckets] of byProgram) {
      const program = programById.get(programId);
      const recorded = buckets.find((b) => (b._id.signature ?? []).length === 0);

      if (recorded) {
        contributions.push({
          programId,
          pageKey: program?.pageKey ?? null,
          name: program?.name ?? '',
          value: metric.aggregation === 'avg' ? recorded.avg : recorded.sum,
          basis: 'recorded_total',
          derivedFrom: null,
        });
        continue;
      }

      // No recorded total: sum ONE breakdown — the one with the fewest
      // dimensions. Several may tie for fewest, and they are alternative views
      // of the same programme rather than parts of it: UNDP-YAI reports its
      // 1,372 jobs by hub, by gender and by programme stage, and Absa reports
      // its 190 enterprises by region and again by district. Adding the tied
      // breakdowns together counts the same people once per view — it was
      // reporting 4,116 UNDP jobs and 380 Absa enterprises. One is chosen, and
      // `derivedFrom` names which, so the Overview can say so.
      const finestLength = Math.min(...buckets.map((b) => (b._id.signature ?? []).length));
      const finest = buckets
        .filter((b) => (b._id.signature ?? []).length === finestLength)
        .sort((x, y) => signatureKey(x._id.signature ?? []).localeCompare(signatureKey(y._id.signature ?? [])))[0];

      contributions.push({
        programId,
        pageKey: program?.pageKey ?? null,
        name: program?.name ?? '',
        value: metric.aggregation === 'avg' ? finest.avg : finest.sum,
        basis: 'derived_from_breakdown',
        derivedFrom: finest._id.signature ?? [],
      });
      anyDerived = true;
    }

    const values = contributions.map((c) => c.value);
    const total = values.length
      ? metric.aggregation === 'avg'
        ? values.reduce((s, v) => s + v, 0) / values.length
        : values.reduce((s, v) => s + v, 0)
      : null;

    out.set(String(metric._id), { metric, total, contributions, anyDerived });
  }

  return out;
}

/**
 * The Overview's headline figures.
 *
 * Metrics with `headlineOrder` are returned in that order and are always
 * present, even with no data — "not yet measured" and "zero" are different
 * statements and the Overview must not conflate them.
 */
async function orgTotals(options = {}) {
  const { year, from, to, headlineOnly = true } = options;
  return memo(
    `org-totals::${year ?? 'all'}::${from ?? ''}::${to ?? ''}::${headlineOnly}`,
    SUMMARY_TTL_MS,
    () => computeOrgTotals({ year, from, to, headlineOnly })
  );
}

async function computeOrgTotals({ year, from, to, headlineOnly = true } = {}) {
  const metricFilter = { isArchived: false };
  if (headlineOnly) metricFilter.headlineOrder = { $ne: null };
  else metricFilter.rollsUpToOrgTotal = true;

  const metrics = await Metric.find(metricFilter).sort({ headlineOrder: 1, category: 1, key: 1 });
  if (metrics.length === 0) return [];

  const figures = await orgFigures({ metrics, year, from, to });

  return metrics.map((metric) => {
    const figure = figures.get(String(metric._id));

    return {
      key: metric.key,
      label: metric.headlineLabel ?? metric.label,
      metricLabel: metric.label,
      description: metric.description ?? null,
      unit: metric.unit,
      currency: metric.currency ?? null,
      value: figure.total,
      programCount: figure.contributions.length,
      basis: figure.total === null ? 'no_data' : figure.anyDerived ? 'partly_derived' : 'recorded_total',
    };
  });
}

/**
 * Everything a programme page needs, in one request: each metric that has data,
 * its headline figure, every breakdown actually recorded for it, and a monthly
 * trend where monthly facts exist.
 *
 * Built from the signatures present in the data rather than from the metric's
 * allowed list, so a page only ever renders breakdowns that exist.
 */
/**
 * How long a computed page may be reused.
 *
 * Short enough that a figure recorded by hand is on the page by the time
 * somebody looks for it, long enough that a burst of readers is one query.
 * Every write path invalidates explicitly, so this is a backstop.
 */
const SUMMARY_TTL_MS = 20_000;

async function programSummary(options) {
  const programIds =
    options.programIds ?? (await resolveProgramIds(options.programId, { includeDescendants: options.includeDescendants }));

  // Keyed by exactly what the answer depends on.
  // The curation is part of the key: two pages over the same programmes can
  // ask for different panels.
  const key = `summary::${programIds.map(String).sort().join(',')}::${options.year ?? 'all'}::${JSON.stringify(options.show ?? null)}`;
  return memo(key, SUMMARY_TTL_MS, () => computeProgramSummary({ ...options, programIds }));
}

async function computeProgramSummary({ programIds, includeDescendants = false, year, show = null }) {
  const baseMatch = { isCurrent: true, program: { $in: programIds }, ...periodFilter({ year }) };

  /**
   * The programmes actually holding figures under this page.
   *
   * A page covering more than one of them cannot read its headline out of the
   * combined facts: only some programmes record a standalone total, so the
   * signature-`[]` bucket is the sum of those few and silently omits the rest.
   * Venture Support read 270 enterprises that way against a real 620, because
   * UNDP-YAI and Absa report theirs by hub and by region and neither states a
   * bare total.
   *
   * So the headline is reduced the same way the Overview reduces it: one figure
   * per programme, then added. The breakdowns below still come from the
   * combined facts, which is right — a breakdown is whatever was recorded on
   * that axis, and the coverage note says when it falls short of the headline.
   */
  // Both come from the catalog cache: they are read here, never written, and
  // re-fetching them on every page was most of the page's round trips.
  const [allPrograms, allMetrics] = await Promise.all([catalogCache.programs(), catalogCache.metrics()]);
  const wanted = new Set(programIds.map(String));
  const holders = allPrograms.filter((p) => wanted.has(String(p._id)) && p.isReportable && !p.isArchived);
  const merges = mergeTargets(allMetrics, allMetrics);

  const reduction = rollUp({ programs: holders, metrics: allMetrics, year });

  /**
   * A curated page's panels, each built to add up to its card — see
   * breakdowns.service. Runs after the reduction, which it reads its
   * per-programme figures from.
   */
  const curation = show
    ? reduction.then((rolled) =>
        completeBreakdowns({
          holders,
          allPrograms,
          metrics: allMetrics.filter((m) => show[m.key]),
          axes: show,
          rolled,
          merges,
          year,
        })
      )
    : Promise.resolve(null);

  // Two pipelines compute the whole page.
  //
  // Grouping by metric AND dimensionSignatureKey in a single pass keeps every
  // signature in its own bucket — the anti-double-count invariant holds exactly
  // as it does in `aggregateCore` — while collapsing what was ~60 sequential
  // round trips (one per metric per breakdown) into two. On a hosted database
  // that is the difference between a 4-second page and a fast one.
  // The reduction reads the same facts as the two pipelines below, so it runs
  // beside them rather than after them — on a hosted database the round trip
  // costs more than the query.
  const [rolled, curated, rawCombined, monthly] = await Promise.all([
    reduction,
    curation,
    Fact.aggregate([
      { $match: baseMatch },
      {
        $group: {
          _id: {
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
    ]),
    Fact.aggregate([
      { $match: { ...baseMatch, periodType: 'month' } },
      {
        $group: {
          _id: {
            metric: '$metric',
            signature: '$dimensionSignature',
            dimensions: '$dimensions',
            periodStart: '$periodStart',
            periodLabel: '$periodLabel',
          },
          sum: { $sum: '$value' },
          avg: { $avg: '$value' },
          count: { $sum: 1 },
        },
      },
      { $sort: { '_id.periodStart': 1 } },
    ]),
  ]);

  const combined = collapsePeriods(
    remapMetric(rawCombined, merges),
    (r) => `${r._id.metric}::${signatureKey(r._id.signature ?? [])}`,
    (r) => JSON.stringify(r._id.dimensions ?? {})
  );

  if (combined.length === 0) return { metrics: [] };

  const metricIds = new Set(combined.map((row) => String(row._id.metric)));
  // displayOrder decides which figure leads the page and is charted by default;
  // the cache already holds them in that order.
  const metrics = allMetrics.filter((m) => metricIds.has(String(m._id)));
  const monthlyRows = remapMetric(monthly, merges);

  /** Rows for one metric, bucketed by signature key. */
  const bucket = (rows, metricId) => {
    const out = new Map();
    for (const row of rows) {
      if (String(row._id.metric) !== String(metricId)) continue;
      const key = signatureKey(row._id.signature ?? []);
      if (!out.has(key)) out.set(key, { signature: row._id.signature ?? [], rows: [] });
      out.get(key).rows.push(row);
    }
    return out;
  };

  const readValue = (row, metric) => (metric.aggregation === 'avg' ? row.avg : row.sum);

  const toRow = (row, metric) => ({
    dimensions: row._id.dimensions ?? {},
    periodStart: row._id.periodStart ?? null,
    periodLabel: row._id.periodLabel ?? null,
    value: readValue(row, metric),
    factCount: row.count,
  });

  return {
    metrics: metrics.map((metric) => {
      const buckets = bucket(combined, metric._id);
      const monthlyBuckets = bucket(monthlyRows, metric._id);

      // One and two-dimension breakdowns are both shown. Restricting this to a
      // single dimension hid most of what Grow records: its cohorts only ever
      // exist paired with a hub, so a cohort breakdown has signature
      // [cohort, hub] and was dropped entirely.
      const shownBreakdowns = [...buckets.values()]
        .filter((b) => b.signature.length >= 1 && b.signature.length <= 2)
        .sort((a, b) => a.signature.length - b.signature.length || a.signature.join().localeCompare(b.signature.join()));

      const singleDimension = shownBreakdowns.filter((b) => b.signature.length === 1);

      // One figure per programme, added — see `holders` above. For a page
      // covering a single programme this is the same precedence as before: its
      // recorded total when it has one, otherwise its finest breakdown.
      const figure = rolled.get(String(metric._id));
      const contributions = figure?.contributions ?? [];

      let total = figure?.total ?? null;
      let basis = 'no_data';
      let derivedFrom = null;

      if (total !== null) {
        const derived = contributions.filter((c) => c.basis === 'derived_from_breakdown');
        basis = derived.length === 0
          ? 'recorded_total'
          : contributions.length === 1
            ? 'derived_from_breakdown'
            : 'partly_derived';
        // Only one programme, so there is a single breakdown to name.
        if (contributions.length === 1) derivedFrom = contributions[0].derivedFrom ?? null;
      }

      const trendBucket =
        monthlyBuckets.get(signatureKey(singleDimension[0]?.signature ?? [])) ?? monthlyBuckets.get('');

      return {
        key: metric.key,
        label: metric.label,
        unit: metric.unit,
        currency: metric.currency ?? null,
        aggregation: metric.aggregation,
        category: metric.category,
        total,
        basis,
        derivedFrom,
        // How many programmes stand behind the figure, so a roll-up page can
        // say so rather than reading as one programme's number.
        programCount: contributions.length,
        // A curated page shows exactly the panels it names, completed; a
        // metric it does not name shows none.
        breakdowns: curated
          ? curated.get(metric.key) ?? []
          : shownBreakdowns.map((b) => ({
              dimension: b.signature[0],
              dimensions: b.signature,
              rows: b.rows.map((r) => toRow(r, metric)).sort((a, x) => x.value - a.value),
            })),
        // A curated page shows only the panels it names, and an over-time
        // chart is not one of them (R&I feedback, 2026-12-14).
        trend: trendBucket && !curated
          ? {
              groupBy: trendBucket.signature[0] ?? null,
              rows: trendBucket.rows.map((r) => toRow(r, metric)),
            }
          : null,
      };
    }),
  };
}

/** Years that have data, for the period selector. */
async function availableYears({ programId, programIds, includeDescendants = false } = {}) {
  // The caller usually resolved the tree already; re-walking it costs a round
  // trip to the database for an answer it is holding.
  const ids = programIds ?? (programId ? await resolveProgramIds(programId, { includeDescendants }) : null);
  return memo(
    `summary::years::${ids ? ids.map(String).sort().join(',') : 'all'}`,
    SUMMARY_TTL_MS,
    () => computeAvailableYears(ids)
  );
}

async function computeAvailableYears(ids) {
  const match = { isCurrent: true, year: { $ne: null } };
  if (ids) match.program = { $in: ids };

  const rows = await Fact.aggregate([
    { $match: match },
    { $group: { _id: '$year' } },
    { $sort: { _id: -1 } },
  ]);
  return rows.map((r) => r._id);
}

/** Full revision history for one coordinate, newest first — drill-to-source. */
async function history({ programId, metricKey, periodType, periodStart, dimensionKey = '' }) {
  const metric = await Metric.findOne({ key: metricKey });
  if (!metric) {
    throw Object.assign(new Error(`Unknown metric "${metricKey}".`), { status: 404 });
  }

  return Fact.find({
    program: programId,
    metric: metric._id,
    periodType,
    periodStart: periodStart ? new Date(periodStart) : null,
    dimensionKey,
  })
    .sort({ version: -1 })
    .populate('enteredBy', 'firstName lastName email')
    .populate('batch', 'fileName sheetName committedAt')
    .lean();
}

module.exports = {
  writeFact,
  writeFactAudited,
  aggregate,
  aggregateCore,
  resolveTotal,
  resolveTotalCore,
  orgFigures,
  orgTotals,
  programSummary,
  availableYears,
  history,
  resolveProgramIds,
  periodFilter,
};
