/**
 * Records how the AI Startup Program's 1,029 people trained split.
 *
 *   node scripts/set-ai-startup-splits.js [--dry-run]
 *
 * The programme's sheet states no roster, so its 2026 headcount was given by
 * the R&I team on 2026-12-07: EIT's 1,000 and the AI Startup cohort's 29, of
 * whom 14 are men and 15 women. EIT's 1,000 are not split by gender, and on
 * 2026-12-14 the team asked for them to be shown as not disclosed, so the
 * Overview's "Gender of people trained" covers all six training programmes.
 *
 * Written against `learners_total` for 2026, beside the 1,029 total already
 * there. Both splits add up to it. Re-running is harmless: an unchanged figure
 * is not written again.
 */
require('../src/config/env');
const mongoose = require('mongoose');
const { env } = require('../src/config/env');
require('../src/models');
const Program = require('../src/models/Program.model');
const Metric = require('../src/models/Metric.model');
const facts = require('../src/services/facts.service');
const { buildPeriod } = require('../src/utils/period');

const PROGRAM = 'ai-startup-lab';
const METRIC = 'learners_total';
const YEAR = 2026;
const TOTAL = 1029;

const NOTE = 'Given by the R&I team (2026-12-07; EIT gender as not disclosed, 2026-12-14). The sheet states no roster.';

const SPLITS = [
  { gender: 'male', value: 14 },
  { gender: 'female', value: 15 },
  { gender: 'undisclosed', value: 1000 },
  { profession: 'ai-startup', value: 29 },
  { profession: 'eit', value: 1000 },
];

const dryRun = process.argv.includes('--dry-run');

(async () => {
  // Each split must add up to the total it splits, or the chart it feeds
  // would disagree with the card above it.
  for (const axis of ['gender', 'profession']) {
    const sum = SPLITS.filter((s) => s[axis]).reduce((n, s) => n + s.value, 0);
    if (sum !== TOTAL) throw new Error(`${axis} split adds to ${sum}, not ${TOTAL}.`);
  }

  await mongoose.connect(env.MONGODB_URI);

  const [program, metric] = await Promise.all([
    Program.findOne({ pageKey: PROGRAM }),
    Metric.findOne({ key: METRIC }),
  ]);
  if (!program) throw new Error(`Programme "${PROGRAM}" not found. Run \`npm run seed\` first.`);
  if (!metric) throw new Error(`Metric "${METRIC}" not found. Run \`npm run seed\` first.`);

  for (const { value, ...dimensions } of SPLITS) {
    const label = Object.entries(dimensions).map(([k, v]) => `${k}=${v}`).join(', ');
    if (dryRun) {
      console.log(`[dry run] ${metric.label} ${YEAR} (${label}) → ${value}`);
      continue;
    }
    const { outcome } = await facts.writeFact({
      program,
      metric,
      period: buildPeriod({ periodType: 'year', year: YEAR }),
      dimensions,
      value,
      source: 'manual',
      note: NOTE,
    });
    console.log(`${metric.label} ${YEAR} (${label}) → ${value}: ${outcome}`);
  }

  await mongoose.disconnect();
})().catch(async (err) => {
  console.error(err.message);
  await mongoose.disconnect();
  process.exit(1);
});
