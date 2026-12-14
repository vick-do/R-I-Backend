const mongoose = require('mongoose');

/**
 * A programme or programme grouping. Mirrors the dashboard navigation tree, so
 * `pageKey` matches the keys already used in the frontend's navItems.ts.
 *
 * Container nodes (MEST X, Digital Skills, Venture Support) have
 * `isReportable: false` — they hold no facts of their own and instead roll up
 * their descendants.
 */
const programSchema = new mongoose.Schema(
  {
    pageKey: { type: String, required: true, unique: true, trim: true },
    name: { type: String, required: true, trim: true },
    parent: { type: mongoose.Schema.Types.ObjectId, ref: 'Program', default: null, index: true },
    // Denormalised ancestor chain so a rollup is one query instead of a recursive walk.
    ancestors: { type: [mongoose.Schema.Types.ObjectId], ref: 'Program', default: [] },
    depth: { type: Number, default: 0 },
    order: { type: Number, default: 0 },

    category: {
      type: String,
      enum: ['digital_skills', 'venture_support', 'ecosystem', 'portfolio', 'lab', 'container'],
      default: 'container',
    },
    // Which metric keys this programme reports on. Drives the generated entry
    // forms, and what Data Quality expects to find recorded here.
    metricKeys: { type: [String], default: [] },
    /**
     * The figures this page leads with, whatever happens to be recorded.
     *
     * A page normally shows a card for every metric that has a figure under
     * it, which reads well for a programme reporting three or four things and
     * badly either way at the edges: a roll-up covering five programmes shows
     * two dozen cards, and two sibling programmes show different cards from
     * each other depending on what has been filled in so far.
     *
     * Listed here, the page shows exactly these, in catalog order, with an
     * empty card where nothing has been recorded yet. Empty says "not
     * reported", which is a fact about the programme worth showing; a missing
     * card says nothing at all.
     *
     * Kept apart from `metricKeys` on purpose. This is what a reader sees;
     * `metricKeys` is what the programme is expected to report and what it can
     * have typed into it, and Data Quality reads that one.
     */
    headlineMetricKeys: { type: [String], default: [] },
    description: { type: String, trim: true, default: null },
    /**
     * What the navigation calls this page, when that differs from its title.
     *
     * For a page whose full title is too long or too descriptive to sit in the
     * sidebar, this is the shorter name the navigation uses instead. Null means
     * the two are the same, which is the normal case.
     */
    navLabel: { type: String, trim: true, default: null },

    isReportable: { type: Boolean, default: true },
    isArchived: { type: Boolean, default: false },
    // Whether a person may type figures into this programme by hand.
    //
    // False where the connected sheet is the only place a figure should come
    // from — a hand-typed count beside a roster the importer recounts nightly
    // would be overwritten on the next sync, or worse, sit beside it as a
    // second answer to the same question.
    allowsManualEntry: { type: Boolean, default: true },

    /**
     * Which breakdown panels the page shows.
     *
     *   { show: { learners_total: ['gender', 'profession'] } }
     *     Only these, and each one is built to add up to the figure on its
     *     card: whatever a programme's split leaves out is shown as "Not
     *     disclosed" (gender) or "Not recorded" (anything else), rather than
     *     the panel quietly falling short of its headline.
     *
     *   { hide: ['enterprises_total:venture_status'] }
     *     Everything recorded except these `metric:dimension` panels.
     *
     * Null shows every breakdown recorded, as it always has.
     */
    breakdowns: { type: mongoose.Schema.Types.Mixed, default: null },
    // What this page calls a figure, where it differs from the metric's label.
    cardLabels: { type: mongoose.Schema.Types.Mixed, default: null },
    /**
     * The profession a programme's learners trained in, for the
     * "People trained by profession" panels.
     *
     *   { all: 'web3' }                        every learner, one profession
     *   { track: { 'web-development': 'web-development' }, remainder: '…' }
     *                                          read off the track split; what
     *                                          it leaves out goes to `remainder`
     *
     * A programme with `profession` facts of its own uses those instead.
     */
    profession: { type: mongoose.Schema.Types.Mixed, default: null },
    // Early or growth stage, on the two Venture Support groupings. Programmes
    // under them inherit it.
    ventureStage: { type: String, default: null },
  },
  { timestamps: true }
);

programSchema.index({ parent: 1, order: 1 });

const Program = mongoose.model('Program', programSchema);
module.exports = Program;
