const ActivitySession = require('../models/ActivitySession');
const ActivityPlan = require('../models/ActivityPlan');
const ActivityTrack = require('../models/ActivityTrack');
const DailyMetrics = require('../models/DailyMetrics');
const PlanItem = require('../models/PlanItem');
const User = require('../models/userModel');
const { recomputeDay, localDay, resolveDay, normaliseType, absorbStoreTwins } = require('../utils/healthSync');
const { ageFrom } = require('../utils/ageProfile');
const { maxHrFromAge, minuteMeans } = require('../utils/effort');
const { computeTargets, deriveGuidance, explain } = require('../utils/activityTargets');
const { scoreSession, scoreWindow, bandFor } = require('../utils/activityScore');
const { breakdownByType, activeHours, comparePeriods } = require('../utils/activityInsight');
const { computeTrack, TRACKABLE_TYPES } = require('../utils/trackMetrics');
const { activeKcal } = require('../utils/runEnergy');
const { latestWeight } = require('../utils/observedProfile');
const scoreController = require('./scoreController');
const achievementController = require('./achievementController');

/**
 * The dashboard's range tabs. `all` is capped rather than unbounded — a chart of every day
 * since signup is unreadable long before it is slow, and the design's "All" tab is a
 * lifetime summary, not a lifetime plot.
 */
const RANGES = { '1d': 1, '1w': 7, '1m': 30, '1y': 365, all: 730 };

/** The last `n` local days, oldest first, as `YYYY-MM-DD`. */
const dayRange = (n, tzOffset = 0, endDay) => {
    const end = endDay ? new Date(`${endDay}T00:00:00Z`) : new Date(Date.now() - tzOffset * 60_000);
    const days = [];
    for (let i = n - 1; i >= 0; i -= 1) {
        const d = new Date(end.getTime() - i * 86_400_000);
        days.push(d.toISOString().slice(0, 10));
    }
    return days;
};

/**
 * Consecutive days ending today that carry at least one session.
 *
 * Counted from the rollups rather than the sessions so it is one read. Today not having a
 * session yet does not break a streak — it is not over until the day is. Anything else
 * shows someone a broken streak at breakfast.
 */
const computeStreak = (days, byDay) => {
    let streak = 0;
    for (let i = days.length - 1; i >= 0; i -= 1) {
        const row = byDay.get(days[i]);
        const active = (row?.activity?.sessions || 0) > 0;
        if (active) { streak += 1; continue; }
        if (i === days.length - 1) continue; // today is still in play
        break;
    }
    return streak;
};

/**
 * Rebuild a plan's exercise guidance from the person's current PlanItems.
 *
 * Called on every read of the activity plan and the summary. Guidance is derived state —
 * the health plan is the source of truth — and recomputing it on read is what keeps the
 * tracker in step with a regenerated interpretation without a migration or a job. It is two
 * cheap queries and pure functions.
 *
 * Targets are only recalculated when the guidance actually changed. A weekly goal that
 * moved every time someone opened the screen would be unusable, and the signature check is
 * what stops that. The same guard `nutritionController.syncGuidance` uses.
 */
const syncGuidance = async (userId, plan, user) => {
    const exerciseItems = await PlanItem.find({
        userId,
        type: 'lifestyle',
        condition: 'exercise',
        status: { $nin: ['dismissed', 'completed'] },
    }).sort({ createdAt: 1 }).lean();

    const guidance = deriveGuidance(exerciseItems);
    const signature = (g) => g.map((x) => `${x.key}:${x.directive}`).sort().join('|');

    // Overrides are the person's own numbers and must survive a recalculation, so they are
    // part of what makes the result current, not something recomputed around.
    if (plan && signature(plan.guidance || []) === signature(guidance)) return plan;

    const computed = computeTargets({
        user,
        exerciseItems,
        selfRatedLevel: plan?.preferences?.selfRatedLevel,
        overrides: plan?.overrides,
    });

    if (!plan) {
        return ActivityPlan.create({
            userId,
            targets: computed.targets,
            basis: computed.basis,
            guidance,
            guidanceSyncedAt: new Date(),
        });
    }

    plan.targets = computed.targets;
    plan.basis = computed.basis;
    plan.guidance = guidance;
    plan.guidanceSyncedAt = new Date();
    await plan.save();
    return plan;
};

/**
 * GET /api/activity/plan — the person's weekly targets and the advice behind them.
 *
 * Returns a plan rather than 404 when they have not set one up: general guideline targets
 * are a better starting point than an empty screen, and "no plan yet" is the normal state
 * for everyone who has not had an interpretation with exercise advice in it.
 */
exports.getPlan = async (req, res) => {
    try {
        const userId = req.user.id;
        const [existing, user] = await Promise.all([
            ActivityPlan.findOne({ userId }),
            User.findById(userId).select('healthAssessment').lean(),
        ]);

        const plan = await syncGuidance(userId, existing, user);

        res.json({
            plan,
            explanation: explain({
                targets: plan.targets,
                guidance: plan.guidance,
                basis: plan.basis,
            }),
        });
    } catch (err) {
        console.error('❌ Reading activity plan failed:', err);
        res.status(500).json({ message: 'Could not load your activity plan' });
    }
};

/**
 * PUT /api/activity/plan — the person's own targets and preferences.
 *
 * Deliberately cannot write `guidance` or `targets` directly. Guidance is derived from the
 * health plan, and letting a client overwrite it would mean someone could edit away their
 * own clinical advice through the goal screen. What they can set is an override per target,
 * which is recorded as theirs and preserved through every later recalculation.
 */
exports.updatePlan = async (req, res) => {
    try {
        const userId = req.user.id;
        const { overrides, preferences, onboarded } = req.body || {};

        const [existing, user] = await Promise.all([
            ActivityPlan.findOne({ userId }),
            User.findById(userId).select('healthAssessment').lean(),
        ]);

        let plan = existing || await syncGuidance(userId, null, user);

        if (preferences) {
            plan.preferences = { ...plan.preferences?.toObject?.() ?? plan.preferences, ...preferences };
        }
        if (overrides) {
            // null clears an override and returns that target to the plan-derived figure
            plan.overrides = { ...plan.overrides?.toObject?.() ?? plan.overrides, ...overrides };
        }
        if (onboarded !== undefined) plan.onboarded = Boolean(onboarded);

        // Recompute with the new overrides and self-rating in play. Done here rather than in
        // syncGuidance because the guidance signature has not changed — the inputs have.
        const exerciseItems = await PlanItem.find({
            userId,
            type: 'lifestyle',
            condition: 'exercise',
            status: { $nin: ['dismissed', 'completed'] },
        }).sort({ createdAt: 1 }).lean();

        const computed = computeTargets({
            user,
            exerciseItems,
            selfRatedLevel: plan.preferences?.selfRatedLevel,
            overrides: plan.overrides,
        });

        plan.targets = computed.targets;
        plan.basis = computed.basis;
        plan.guidance = computed.guidance;
        plan.guidanceSyncedAt = new Date();
        await plan.save();

        console.log(`🎯 Activity plan updated u=${userId} ${plan.targets.sessions}x/${plan.targets.minutes}min`);

        res.json({
            plan,
            explanation: explain({
                targets: plan.targets,
                guidance: plan.guidance,
                basis: plan.basis,
            }),
        });
    } catch (err) {
        console.error('❌ Updating activity plan failed:', err);
        res.status(500).json({ message: 'Could not save your activity plan' });
    }
};

/**
 * GET /api/activity/summary?range=&tzOffset=
 *
 * Everything the dashboard draws above the fold: the chart series, the streak, the
 * highlight figures and the totals. One indexed read over `DailyMetrics` rather than an
 * aggregation over sessions — which is the reason that collection exists.
 */
exports.getSummary = async (req, res) => {
    try {
        const userId = req.user.id;
        const range = RANGES[req.query.range] ? req.query.range : '1w';
        const tzOffset = Number(req.query.tzOffset) || 0;
        const days = dayRange(RANGES[range], tzOffset);

        /**
         * The window immediately before this one, and the same length, for the comparison.
         *
         * Read as its own range rather than by widening the main query: the series, the
         * averages and the streak are all about `days`, and a row from before it leaking
         * into any of them would silently move every figure on the dashboard. `days[0]` is
         * asked for and then dropped, which is what makes the two windows adjacent and
         * non-overlapping.
         */
        const previousDays = dayRange(RANGES[range] + 1, tzOffset, days[0]).slice(0, -1);

        const [rows, previousRows, sessions, existingPlan, user] = await Promise.all([
            DailyMetrics.find({
                userId,
                day: { $gte: days[0], $lte: days[days.length - 1] },
            }).lean(),
            previousDays.length
                ? DailyMetrics.find({
                    userId,
                    day: { $gte: previousDays[0], $lte: previousDays[previousDays.length - 1] },
                }).select('day activity').lean()
                : [],
            /**
             * The sessions themselves, for the breakdown and the hour histogram.
             *
             * Neither can come off `DailyMetrics`: the rollup holds a session *count* and
             * has no idea what kind of workout it was or what time it started. Projected
             * down to five fields so a year's history is a small read.
             */
            ActivitySession.find({
                userId,
                day: { $gte: days[0], $lte: days[days.length - 1] },
            }).select('type startedAt durationSec activeKcal distanceM').lean(),
            ActivityPlan.findOne({ userId }),
            User.findById(userId).select('healthAssessment').lean(),
        ]);

        // Derived on read, like the nutrition plan's guidance: a regenerated interpretation
        // has to move the goal card without anybody running a job.
        const plan = await syncGuidance(userId, existingPlan, user);

        const byDay = new Map(rows.map((r) => [r.day, r]));

        /**
         * Every figure the rollup holds, not just the ones the first chart drew.
         *
         * A day a watch was not worn and a day of no steps are different facts, so every
         * metric is `null` rather than `0` when nothing reported it — the chart draws that
         * as a gap and the stat grid hides the tile. Summing them as zero would tell
         * someone they walked nowhere on a day nobody measured.
         */
        const series = days.map((day) => {
            const r = byDay.get(day);
            return {
                day,
                sessions: r?.activity?.sessions || 0,
                exerciseMin: r?.activity?.exerciseMin ?? null,
                activeKcal: r?.activity?.activeKcal ?? null,
                restingKcal: r?.activity?.restingKcal ?? null,
                steps: r?.activity?.steps ?? null,
                distanceM: r?.activity?.distanceM ?? null,
                floors: r?.activity?.floors ?? null,
                restingBpm: r?.heart?.restingBpm ?? null,
                avgBpm: r?.heart?.avgBpm ?? null,
                minBpm: r?.heart?.minBpm ?? null,
                maxBpm: r?.heart?.maxBpm ?? null,
                hrvMs: r?.heart?.hrvMs ?? null,
                score: r?.activity?.score ?? null,
            };
        });

        const reported = (key) => series
            .map((p) => p[key])
            .filter((v) => Number.isFinite(v));

        /** Summed over the range; null when the range holds no reading at all. */
        const sum = (key) => {
            const values = reported(key);
            return values.length ? Math.round(values.reduce((a, b) => a + b, 0)) : null;
        };

        /**
         * Averaged over the days that reported, never over the range.
         *
         * Dividing by days a watch was not worn understates the figure and then calls it an
         * average — which is why `days` travels alongside it and the client says "across N
         * days with data" rather than presenting it as the whole period.
         */
        const mean = (key) => {
            const values = reported(key);
            if (!values.length) return null;
            const value = values.reduce((a, b) => a + b, 0) / values.length;
            return { value: Math.round(value * 10) / 10, days: values.length };
        };

        const withKcal = series.filter((p) => Number.isFinite(p.activeKcal));
        const totals = {
            sessions: series.reduce((s, p) => s + p.sessions, 0),
            exerciseMin: series.reduce((s, p) => s + (p.exerciseMin || 0), 0),
            activeKcal: series.reduce((s, p) => s + (p.activeKcal || 0), 0),
            distanceM: series.reduce((s, p) => s + (p.distanceM || 0), 0),
            steps: sum('steps'),
            floors: sum('floors'),
            restingKcal: sum('restingKcal'),
        };

        // One entry per metric the dashboard can chart or tile, so a screen never has to
        // decide whether a number is missing or merely zero.
        const averages = {
            exerciseMin: mean('exerciseMin'),
            activeKcal: mean('activeKcal'),
            restingKcal: mean('restingKcal'),
            steps: mean('steps'),
            distanceM: mean('distanceM'),
            floors: mean('floors'),
            restingBpm: mean('restingBpm'),
            avgBpm: mean('avgBpm'),
            minBpm: mean('minBpm'),
            maxBpm: mean('maxBpm'),
            hrvMs: mean('hrvMs'),
        };

        const scored = scoreWindow({ series, targets: plan?.targets, days: days.length });
        const band = bandFor(scored.value);

        res.json({
            range,
            days,
            series,
            totals,
            averages,
            streak: computeStreak(days, byDay),
            highlight: {
                // Averaged over the days that reported, not over the range: dividing by
                // days a watch was not worn understates the figure and calls it an average.
                avgKcal: withKcal.length
                    ? Math.round(withKcal.reduce((s, p) => s + p.activeKcal, 0) / withKcal.length)
                    : null,
                daysReported: withKcal.length,
            },
            /**
             * Null when there is no plan to measure against, never zero. Nobody has failed
             * at a target nobody set — the same call `MealLog`'s `unassessed` alignment
             * makes, and the dashboard hides the section rather than rendering 0%.
             */
            score: scored.value,
            band: band ? { key: band.key, label: band.label } : null,
            goal: scored.progress,
            targets: plan?.targets || null,
            /**
             * Frame 18's three derived cards. Computed by `utils/activityInsight.js`, which
             * is deterministic and tested — nothing here is a model's opinion about somebody's
             * training, and every figure can be reproduced from their own rows.
             */
            insight: {
                breakdown: breakdownByType(sessions),
                activeHours: activeHours(sessions, tzOffset),
                // Calories because it is the figure the design compares, and because it is
                // the one metric every source reports. Null-safe throughout: a first week
                // has no previous window and the card is dropped rather than drawn at +100%.
                comparison: comparePeriods(
                    series,
                    previousRows.map((r) => ({
                        activeKcal: r?.activity?.activeKcal ?? null,
                        exerciseMin: r?.activity?.exerciseMin ?? null,
                        steps: r?.activity?.steps ?? null,
                    })),
                    'activeKcal',
                ),
                previousDays: previousDays.length,
            },
            guidance: (plan?.guidance || []).map((g) => ({
                key: g.key,
                kind: g.kind,
                label: g.label,
                directive: g.directive,
            })),
        });
    } catch (err) {
        console.error('❌ Activity summary failed:', err);
        res.status(500).json({ message: 'Could not load activity summary' });
    }
};

/**
 * GET /api/activity/calendar?month=YYYY-MM&tzOffset=
 *
 * The month grid on the dashboard — `Design/activity.svg` frames 7 and 20, where every date
 * carries a ring showing how much of that day was done.
 *
 * Its own endpoint rather than a wider `/summary`, because it answers a different question:
 * `/summary` is "the last N days" and a calendar is "this named month", and the two disagree
 * about their edges on every screen that draws both. One indexed read over `DailyMetrics`.
 *
 * `progress` is the fraction of a day's share of the weekly minutes target. **Null when
 * there is no target**, never zero — a ring at zero on a plan nobody set says the person
 * failed at something nobody asked of them, the same call `/summary`'s score makes. The
 * client draws a plain marker for those days instead of an empty ring.
 */
exports.getCalendar = async (req, res) => {
    try {
        const userId = req.user.id;
        const tzOffset = Number(req.query.tzOffset) || 0;

        const raw = String(req.query.month || '');
        const month = /^\d{4}-\d{2}$/.test(raw)
            ? raw
            : localDay(new Date(), tzOffset).slice(0, 7);

        const [year, mon] = month.split('-').map(Number);
        // Day 0 of the following month is the last day of this one.
        const length = new Date(Date.UTC(year, mon, 0)).getUTCDate();
        const pad = (n) => String(n).padStart(2, '0');

        const [rows, plan] = await Promise.all([
            DailyMetrics.find({
                userId,
                day: { $gte: `${month}-01`, $lte: `${month}-${pad(length)}` },
            }).lean(),
            ActivityPlan.findOne({ userId }).select('targets').lean(),
        ]);

        // A day's share of the weekly target. The plan is weekly because that is how the
        // guidance is worded; the grid is daily because that is what a calendar is.
        const dailyMinutes = plan?.targets?.minutes > 0 ? plan.targets.minutes / 7 : null;

        const byDay = new Map(rows.map((r) => [r.day, r]));
        const days = [];

        for (let d = 1; d <= length; d += 1) {
            const day = `${month}-${pad(d)}`;
            const r = byDay.get(day);
            const exerciseMin = r?.activity?.exerciseMin ?? null;

            days.push({
                day,
                sessions: r?.activity?.sessions || 0,
                exerciseMin,
                activeKcal: r?.activity?.activeKcal ?? null,
                steps: r?.activity?.steps ?? null,
                score: r?.activity?.score ?? null,
                progress: dailyMinutes && Number.isFinite(exerciseMin)
                    ? Math.round(Math.min(1, exerciseMin / dailyMinutes) * 100) / 100
                    : null,
            });
        }

        res.json({ month, days, hasTarget: Boolean(dailyMinutes) });
    } catch (err) {
        console.error('❌ Activity calendar failed:', err);
        res.status(500).json({ message: 'Could not load your activity calendar' });
    }
};

/** GET /api/activity/day?date=&tzOffset= — one day's sessions plus its rollup. */
exports.getDay = async (req, res) => {
    try {
        const userId = req.user.id;
        const tzOffset = Number(req.query.tzOffset) || 0;
        const day = resolveDay(req.query.date, new Date(), tzOffset);

        const [sessions, metrics] = await Promise.all([
            ActivitySession.find({ userId, day }).sort({ startedAt: -1 }).lean(),
            DailyMetrics.findOne({ userId, day }).lean(),
        ]);

        res.json({ day, sessions, metrics: metrics || null });
    } catch (err) {
        console.error('❌ Activity day failed:', err);
        res.status(500).json({ message: 'Could not load the day' });
    }
};

/**
 * GET /api/activity/sessions — history, search and the filter sheet.
 *
 * One endpoint for all three because the design's three screens differ only by which
 * filters are populated, and splitting them would mean three near-identical queries drifting
 * apart.
 */
exports.listSessions = async (req, res) => {
    try {
        const userId = req.user.id;
        const {
            from, to, type, q, sort = 'recent', limit = 50, skip = 0,
            minKcal, maxKcal,
        } = req.query;

        const filter = { userId };
        if (from || to) {
            filter.startedAt = {};
            if (from) filter.startedAt.$gte = new Date(from);
            if (to) filter.startedAt.$lte = new Date(to);
        }
        if (type) filter.type = { $in: String(type).split(',').map(normaliseType) };
        if (minKcal || maxKcal) {
            filter.activeKcal = {};
            if (minKcal) filter.activeKcal.$gte = Number(minKcal);
            if (maxKcal) filter.activeKcal.$lte = Number(maxKcal);
        }
        // Type and notes only. A regex over a free-text field is the whole of search here —
        // there is no text index, and adding one for a list this size would be premature.
        if (q) {
            const rx = new RegExp(String(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
            filter.$or = [{ type: rx }, { notes: rx }];
        }

        const order = {
            recent: { startedAt: -1 },
            oldest: { startedAt: 1 },
            longest: { durationSec: -1 },
            distance: { distanceM: -1 },
        }[sort] || { startedAt: -1 };

        const capped = Math.min(Number(limit) || 50, 200);

        const [sessions, total] = await Promise.all([
            ActivitySession.find(filter).sort(order).skip(Number(skip) || 0).limit(capped).lean(),
            ActivitySession.countDocuments(filter),
        ]);

        res.json({ sessions, total, limit: capped, skip: Number(skip) || 0 });
    } catch (err) {
        console.error('❌ Listing sessions failed:', err);
        res.status(500).json({ message: 'Could not list activities' });
    }
};

/** GET /api/activity/sessions/:id */
exports.getSession = async (req, res) => {
    try {
        const session = await ActivitySession.findOne({
            _id: req.params.id,
            userId: req.user.id,
        }).lean();

        if (!session) return res.status(404).json({ message: 'Activity not found' });
        res.json({ session });
    } catch (err) {
        console.error('❌ Reading session failed:', err);
        res.status(500).json({ message: 'Could not load the activity' });
    }
};

/**
 * POST /api/activity/sessions — a manually logged activity.
 *
 * `source: 'manual'` and no `externalId`, which is what keeps it out of the de-duplication
 * index and safe from being overwritten by a later sync.
 */
exports.createSession = async (req, res) => {
    try {
        const userId = req.user.id;
        const {
            type, startedAt, endedAt, durationSec, distanceM, activeKcal,
            effort, notes, tzOffset, day,
        } = req.body || {};

        if (!type || !startedAt) {
            return res.status(400).json({ message: 'type and startedAt are required' });
        }

        const start = new Date(startedAt);
        if (Number.isNaN(start.getTime())) {
            return res.status(400).json({ message: 'startedAt is not a valid date' });
        }

        const end = endedAt ? new Date(endedAt) : null;
        const duration = Number.isFinite(durationSec)
            ? Math.round(durationSec)
            : (end ? Math.round((end - start) / 1000) : 0);

        if (duration <= 0) {
            return res.status(400).json({ message: 'An activity needs a duration' });
        }

        const resolvedDay = resolveDay(day, start, tzOffset);

        const session = await ActivitySession.create({
            userId,
            type: normaliseType(type),
            startedAt: start,
            endedAt: end,
            day: resolvedDay,
            durationSec: duration,
            distanceM,
            activeKcal,
            effort,
            notes,
            source: 'manual',
        });

        await recomputeDay(userId, resolvedDay);
        console.log(`🏃 Manual activity ${session.type} u=${userId} d=${resolvedDay}`);

        // Recomputed in the background so the score reflects this the next time the home
        // screen asks, rather than fifteen minutes later. Never awaited: a scoring failure
        // must not be able to fail the write the person actually made.
        scoreController.touch(userId, 'log');
        // Badges are counted from the same rows, so they are re-evaluated alongside the
        // score. Also not awaited, and it swallows its own failures for the same reason.
        achievementController.touch(userId);

        res.status(201).json({ session });
    } catch (err) {
        console.error('❌ Creating session failed:', err);
        res.status(500).json({ message: 'Could not save the activity' });
    }
};

/** A client-generated session id: a UUID, or anything shaped enough like one. */
const CLIENT_ID = /^[A-Za-z0-9-]{8,64}$/;
/** ~14 hours at one fix a second. Past this the upload is not a session. */
const MAX_TRACK_POINTS = 50_000;
const MAX_ADDRESS_LENGTH = 80;

const numberColumn = (col, n) => {
    if (col == null) return undefined;
    if (!Array.isArray(col) || col.length !== n) return null;
    return col.map((v) => (typeof v === 'number' && Number.isFinite(v) ? v : null));
};

const shortText = (s) => (typeof s === 'string' && s.trim()
    ? s.trim().slice(0, MAX_ADDRESS_LENGTH)
    : undefined);

/**
 * The body mass calories are priced with: the latest logged weight, else the profile answer,
 * else null. One function for the live screen's estimate and the stored figure, so the phone
 * cannot show one number during the run and the history another.
 */
const weightFor = async (userId) => {
    const [logged, user] = await Promise.all([
        latestWeight(userId),
        User.findById(userId).select('weight observed.weightKg').lean(),
    ]);
    // A plausible adult or child body mass. Older rows can hold the number as a string
    // ("70"), which a strict isFinite would read as "no weight" and ask the person for a
    // figure they already gave.
    const kg = (v) => {
        const n = typeof v === 'string' ? parseFloat(v) : v;
        return Number.isFinite(n) && n >= 20 && n <= 400 ? n : null;
    };
    const measured = kg(logged?.value) ?? kg(user?.observed?.weightKg);
    if (measured != null) return { weightKg: measured, weightSource: 'logged' };
    const profile = kg(user?.weight);
    if (profile != null) return { weightKg: profile, weightSource: 'profile' };
    return { weightKg: null, weightSource: null };
};

/**
 * GET /api/activity/live/context — what the phone needs before a live session starts.
 *
 * Only the weight today. Null is an answer, not an error: the screen then shows "Add your
 * weight for calories" rather than a number priced on a guessed body.
 */
/**
 * Estimated maximum heart rate, for the live screen's zones — Tanaka (208 − 0.7 × age),
 * which holds up better across ages than 220 − age. **Null without a readable birth date**:
 * zones drawn from a guessed age would tell somebody they are in zone 4 on no evidence.
 * Shown as an estimate, and never used for an alert — vital alerts judge heart rate only at
 * rest (utils/vitalAlerts.js rule 2), and 175 on a hill is the hill.
 */
const maxHrFor = (dob) => maxHrFromAge(ageFrom(dob));

exports.getLiveContext = async (req, res) => {
    try {
        const [weight, user] = await Promise.all([
            weightFor(req.user.id),
            User.findById(req.user.id).select('dob').lean(),
        ]);
        res.json({ ...weight, maxHr: maxHrFor(user?.dob) });
    } catch (err) {
        console.error('❌ Reading live context failed:', err);
        res.status(500).json({ message: 'Could not prepare the session' });
    }
};

/**
 * POST /api/activity/sessions/live — a session recorded on the phone with GPS.
 *
 * Three things this does that `createSession` does not:
 *
 * 1. **Everything is recomputed from the track.** Distance, moving time, splits, climb,
 *    heart rate and calories come from `trackMetrics` / `runEnergy`; any figure the client
 *    sends is ignored. The phone's numbers were provisional — the stored ones are these, so
 *    the list, the detail and the score cannot disagree with each other.
 * 2. **A retry is an upsert.** `clientId` becomes `externalId` with `source: 'live'`, which
 *    the existing partial unique index makes unique per person. A second upload of the same
 *    run answers **200 with the stored row**, never 409, because the phone deletes its
 *    on-disk journal on any success and must be able to tell one from a failure.
 * 3. **`durationSec` is moving time.** Twenty minutes stood at a crossing is not twenty
 *    minutes of exercise, and the score reads this field. A session with no usable GPS at
 *    all (started before a lock, recorded indoors) falls back to the clock minus manual
 *    pauses, so it still counts.
 *
 * Steps and distance are **not** added to the day's totals: the phone's pedometer and the
 * bracelet already reported those steps through the health store, and `recomputeDay` takes
 * only the session count, minutes and score from sessions. `__tests__/liveSession.test.js`
 * pins that.
 */
exports.createLiveSession = async (req, res) => {
    try {
        const userId = req.user.id;
        const {
            clientId, type: rawType, startedAt, endedAt, tzOffset, day,
            effort, notes, track, steps, hrSource, startAddress, endAddress,
        } = req.body || {};

        if (typeof clientId !== 'string' || !CLIENT_ID.test(clientId)) {
            return res.status(400).json({ message: 'clientId is required' });
        }

        const type = normaliseType(rawType);
        if (!TRACKABLE_TYPES.includes(type)) {
            return res.status(400).json({
                message: `A live session can be ${TRACKABLE_TYPES.join(', ')}`,
            });
        }

        const existing = await ActivitySession.findOne({ userId, source: 'live', externalId: clientId }).lean();
        if (existing) return res.json({ session: existing, duplicate: true });

        const n = Array.isArray(track?.t) ? track.t.length : -1;
        if (n < 0 || n > MAX_TRACK_POINTS) {
            return res.status(400).json({ message: 'track.t must be an array of timestamps' });
        }
        const columns = {
            t: numberColumn(track.t, n),
            lat: numberColumn(track.lat, n),
            lng: numberColumn(track.lng, n),
            alt: numberColumn(track.alt, n),
            acc: numberColumn(track.acc, n),
            hr: numberColumn(track.hr, n),
        };
        if (!columns.lat || !columns.lng || Object.values(columns).some((c) => c === null)) {
            return res.status(400).json({ message: 'Every track column must be the same length as track.t' });
        }
        const pauses = (Array.isArray(track.pauses) ? track.pauses : [])
            .filter((p) => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite) && p[1] >= p[0]);

        const firstT = columns.t.find(Number.isFinite);
        const lastT = [...columns.t].reverse().find(Number.isFinite);
        const start = new Date(startedAt ?? firstT);
        const end = new Date(endedAt ?? lastT);
        if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) {
            return res.status(400).json({ message: 'A live session needs a start before its end' });
        }

        const metrics = computeTrack({ ...columns, pauses }, { type });

        const pausedSec = pauses.reduce((s, [a, b]) => s + (b - a), 0) / 1000;
        const clockSec = Math.max(0, Math.round((end - start) / 1000 - pausedSec));
        const durationSec = metrics.movingSec > 0 ? metrics.movingSec : clockSec;
        if (durationSec <= 0) {
            return res.status(400).json({ message: 'An activity needs a duration' });
        }

        const { weightKg } = await weightFor(userId);
        const kcal = activeKcal(metrics.segments, { type, weightKg });

        const stepCount = Number.isFinite(steps) && steps > 0 ? Math.round(steps) : undefined;
        const resolvedDay = resolveDay(day, start, tzOffset);

        let session;
        try {
            session = await ActivitySession.create({
                userId,
                type,
                startedAt: start,
                endedAt: end,
                day: resolvedDay,
                durationSec,
                distanceM: metrics.distanceM || undefined,
                activeKcal: kcal ?? undefined,
                elevationM: metrics.elevationGainM ?? undefined,
                avgBpm: metrics.avgBpm ?? undefined,
                maxBpm: metrics.maxBpm ?? undefined,
                hrMinutes: minuteMeans({ t: columns.t, hr: columns.hr, pauses }),
                cadence: stepCount && metrics.movingSec > 0
                    ? Math.round(stepCount / (metrics.movingSec / 60))
                    : undefined,
                effort: Number.isInteger(effort) && effort >= 1 && effort <= 5 ? effort : undefined,
                notes: typeof notes === 'string' ? notes.slice(0, 1000) : undefined,
                splits: metrics.splits,
                route: metrics.route.length >= 2
                    ? { type: 'LineString', coordinates: metrics.route }
                    : undefined,
                startAddress: shortText(startAddress),
                endAddress: shortText(endAddress),
                source: 'live',
                externalId: clientId,
            });
        } catch (err) {
            // Two uploads of the same run racing each other: the loser reads the winner.
            if (err?.code === 11000) {
                const winner = await ActivitySession.findOne({ userId, source: 'live', externalId: clientId }).lean();
                if (winner) return res.json({ session: winner, duplicate: true });
            }
            throw err;
        }

        try {
            await ActivityTrack.create({
                sessionId: session._id,
                userId,
                ...columns,
                pauses: pauses.length ? pauses : undefined,
                hrSource: hrSource === 'bracelet_live' && columns.hr ? 'bracelet_live' : null,
                steps: stepCount,
            });
        } catch (err) {
            // A session without its track is a run the replay cannot draw and a recompute
            // cannot repeat. Undo it so the phone keeps its journal and retries the whole.
            await ActivitySession.deleteOne({ _id: session._id });
            throw err;
        }

        // A watch that recorded the same run and synced first: its heart rate fills this
        // row's gaps and its copy goes. See utils/workoutMerge.js.
        const merged = await absorbStoreTwins(session.toObject());
        for (const d of merged.days) if (d !== resolvedDay) await recomputeDay(userId, d);
        await recomputeDay(userId, resolvedDay);
        if (merged.absorbed) session = await ActivitySession.findById(session._id);
        console.log(`🛰️ Live ${type} u=${userId} d=${resolvedDay} ${Math.round(metrics.distanceM)}m ${durationSec}s${merged.absorbed ? ` (absorbed ${merged.absorbed})` : ''}`);

        scoreController.touch(userId, 'log');
        achievementController.touch(userId);

        res.status(201).json({
            session,
            metrics: {
                movingSec: metrics.movingSec,
                elapsedSec: metrics.elapsedSec,
                avgPacePerKm: metrics.avgPacePerKm,
                avgSpeed: metrics.avgSpeed,
                maxSpeed: metrics.maxSpeed,
                pointsUsed: metrics.pointsUsed,
                pointsDropped: metrics.pointsDropped,
                // Why calories are absent, so the screen can ask for the right thing.
                kcalUnavailable: kcal == null ? (weightKg == null ? 'no_weight' : 'type') : null,
            },
        });
    } catch (err) {
        console.error('❌ Saving live session failed:', err);
        res.status(500).json({ message: 'Could not save the activity' });
    }
};

/**
 * POST /api/activity/sessions/:id/enrich — steps for a live session, found afterwards.
 *
 * On Android the phone's pedometer is silent in the background, so a live run's steps come
 * from Health Connect over the session window once it has them. **Fill-only, live-only**:
 * it sets `steps` on the track and `cadence` on the session when neither is there, and
 * refuses anything else — a measured value is never overwritten after the fact, and a synced
 * workout is the store's to describe.
 */
exports.enrichLiveSession = async (req, res) => {
    try {
        const userId = req.user.id;
        const steps = Number(req.body?.steps);
        if (!Number.isFinite(steps) || steps <= 0 || steps > 200_000) {
            return res.status(400).json({ message: 'steps must be a positive number' });
        }
        const session = await ActivitySession.findOne({ _id: req.params.id, userId, source: 'live' });
        if (!session) return res.status(404).json({ message: 'Activity not found' });

        const track = await ActivityTrack.findOne({ sessionId: session._id, userId });
        const filled = [];
        if (track && !Number.isFinite(track.steps)) {
            track.steps = Math.round(steps);
            await track.save();
            filled.push('steps');
        }
        if (!Number.isFinite(session.cadence) && session.durationSec > 0) {
            session.cadence = Math.round(steps / (session.durationSec / 60));
            await session.save();
            filled.push('cadence');
        }
        res.json({ session, filled });
    } catch (err) {
        if (err?.name === 'CastError') return res.status(404).json({ message: 'Activity not found' });
        console.error('❌ Enriching session failed:', err);
        res.status(500).json({ message: 'Could not update the activity' });
    }
};

/**
 * GET /api/activity/sessions/:id/track — the full-resolution track, for the replay.
 *
 * 404 for a session that is not the caller's *and* for one with no track, identically:
 * the difference would tell a stranger which session ids exist.
 */
exports.getTrack = async (req, res) => {
    try {
        const track = await ActivityTrack.findOne({ sessionId: req.params.id, userId: req.user.id })
            .select('t lat lng alt hr pauses hrSource steps -_id')
            .lean();
        if (!track) return res.status(404).json({ message: 'No track for this activity' });
        res.json({ track });
    } catch (err) {
        if (err?.name === 'CastError') return res.status(404).json({ message: 'No track for this activity' });
        console.error('❌ Reading track failed:', err);
        res.status(500).json({ message: 'Could not load the route' });
    }
};

/**
 * PATCH /api/activity/sessions/:id
 *
 * Only the fields a person owns. The measurements a watch recorded are not editable — an
 * app that lets someone rewrite what their device measured cannot claim the number came
 * from the device. Manual sessions are the exception: nothing measured them.
 */
exports.updateSession = async (req, res) => {
    try {
        const userId = req.user.id;
        const session = await ActivitySession.findOne({ _id: req.params.id, userId });
        if (!session) return res.status(404).json({ message: 'Activity not found' });

        const { effort, notes, type, distanceM, activeKcal, durationSec } = req.body || {};

        if (effort !== undefined) session.effort = effort;
        if (notes !== undefined) session.notes = notes;

        if (session.source === 'manual') {
            if (type !== undefined) session.type = normaliseType(type);
            if (distanceM !== undefined) session.distanceM = distanceM;
            if (activeKcal !== undefined) session.activeKcal = activeKcal;
            if (durationSec !== undefined) session.durationSec = Math.max(0, Math.round(durationSec));
        } else if (type !== undefined || distanceM !== undefined || activeKcal !== undefined) {
            return res.status(409).json({
                message: 'Measured values on a synced activity cannot be edited',
                editable: ['effort', 'notes'],
            });
        }

        await session.save();
        await recomputeDay(userId, session.day);

        res.json({ session });
    } catch (err) {
        console.error('❌ Updating session failed:', err);
        res.status(500).json({ message: 'Could not update the activity' });
    }
};

/**
 * DELETE /api/activity/sessions/:id
 *
 * Deleting a synced session is a local decision: the row comes back on the next sync,
 * because the health store still holds it. Say so rather than letting it silently reappear.
 */
exports.deleteSession = async (req, res) => {
    try {
        const userId = req.user.id;
        const session = await ActivitySession.findOneAndDelete({ _id: req.params.id, userId });
        if (!session) return res.status(404).json({ message: 'Activity not found' });

        // A route is location history. Keeping it after the run was deleted keeps exactly
        // what the person asked to be rid of.
        await ActivityTrack.deleteOne({ sessionId: session._id });
        await recomputeDay(userId, session.day);

        res.json({
            message: 'Activity deleted',
            willResync: session.source !== 'manual' && session.source !== 'live',
        });
    } catch (err) {
        console.error('❌ Deleting session failed:', err);
        res.status(500).json({ message: 'Could not delete the activity' });
    }
};

exports._dayRange = dayRange;
exports._computeStreak = computeStreak;
exports._syncGuidance = syncGuidance;
exports._RANGES = RANGES;
exports._localDay = localDay;
exports._weightFor = weightFor;
exports._maxHrFor = maxHrFor;
