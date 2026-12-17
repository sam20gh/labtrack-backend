/**
 * Ingest of device-sourced health data, and the daily rollup that follows it.
 *
 * Everything here is written to be run repeatedly with the same input and produce the same
 * result. The client syncs on every app foreground, a batch can be retried after a dropped
 * connection, and an Apple Watch and the iPhone paired to it both write the same workout
 * into HealthKit — so "this arrived twice" is the normal case, not the error case.
 *
 * Two rules hold the whole file together:
 *
 * 1. **Rows are upserted by `externalId`, never appended.** The health store's own UUID is
 *    the identity. Anything without one came from a person typing it and is left alone.
 * 2. **`DailyMetrics` is recomputed from the rows, never incremented.** Adding to a counter
 *    on write is how a rollup drifts away from the data it summarises, and there is no way
 *    to tell someone their step count is wrong because a sync was retried.
 */
const mongoose = require('mongoose');
const ActivitySession = require('../models/ActivitySession');
const { sameWorkout, fillFromTwin } = require('./workoutMerge');
const SleepSession = require('../models/SleepSession');
const HeartRateSample = require('../models/HeartRateSample');
const DailyMetrics = require('../models/DailyMetrics');
const MetricLog = require('../models/MetricLog');
const EcgRecording = require('../models/EcgRecording');
const { classify } = require('./bloodPressure');
const { scoreNight } = require('./sleepScore');
const { scoreSession } = require('./activityScore');
const { clusterSessions, mergeSessions, STITCH_GAP_MIN } = require('./sleepStitch');
const { effortForDay, maxHrFromAge, minuteMeans, EFFORT_VERSION } = require('./effort');

/** `YYYY-MM-DD` for an instant in a given timezone offset (minutes, as `getTimezoneOffset()`). */
const localDay = (date, tzOffsetMinutes = 0) => {
    const shifted = new Date(new Date(date).getTime() - tzOffsetMinutes * 60_000);
    return shifted.toISOString().slice(0, 10);
};

const isDayString = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);

/**
 * The calendar day a row belongs to.
 *
 * The client knows its own calendar and may send `day` outright; `tzOffset` is the fallback
 * for a caller that only sends timestamps. Defaulting to UTC files an evening run in the
 * Americas under the following day — wrong on the one screen the feature is built around.
 */
const resolveDay = (day, instant, tzOffset) =>
    (isDayString(day) ? day : localDay(instant, Number(tzOffset) || 0));

/**
 * The design's ten activity types, and what the platforms call them.
 *
 * HealthKit alone defines around eighty workout activity types and Health Connect has its
 * own list, so this is a display mapping and **not** a whitelist: an unrecognised type is
 * passed through unchanged rather than dropped. Someone's kitesurfing session showing up
 * labelled "kitesurfing" is right; it silently not syncing is not.
 */
const TYPE_ALIASES = {
    walking: 'walking',
    running: 'jogging',
    jogging: 'jogging',
    hiking: 'hiking',
    cycling: 'biking',
    biking: 'biking',
    swimming: 'swimming',
    swimmingpool: 'swimming',
    swimmingopenwater: 'swimming',
    yoga: 'yoga',
    meditation: 'meditation',
    mindandbody: 'meditation',
    rowing: 'rowing',
    traditionalstrengthtraining: 'weightlifting',
    functionalstrengthtraining: 'weightlifting',
    strengthtraining: 'weightlifting',
    weightlifting: 'weightlifting',
    soccer: 'soccer',
    football: 'soccer',
};

/**
 * Platform prefixes to strip before looking a type up.
 *
 * HealthKit reports `HKWorkoutActivityTypeRunning`, not `running`, and Health Connect's
 * string form is `EXERCISE_TYPE_RUNNING`. Matching on the raw value means every synced
 * workout falls through to the pass-through branch and the dashboard groups a week of runs
 * under `hkworkoutactivitytyperunning` — which looks like it worked right up until someone
 * reads a label.
 */
const TYPE_PREFIXES = [
    'hkworkoutactivitytype',
    'exercisesessionrecordexercisetype',
    'exercisetype',
];

const normaliseType = (raw) => {
    if (!raw) return 'other';

    let key = String(raw).toLowerCase().replace(/[\s_-]/g, '');
    for (const prefix of TYPE_PREFIXES) {
        if (key.startsWith(prefix) && key.length > prefix.length) {
            key = key.slice(prefix.length);
            break;
        }
    }

    if (TYPE_ALIASES[key]) return TYPE_ALIASES[key];

    // Unknown types are passed through, never dropped — an enum here would mean someone's
    // kitesurfing session silently not syncing. Rendered from the de-prefixed form so an
    // unmapped HealthKit type still reads as a word.
    return key.replace(/([a-z])([A-Z])/g, '$1 $2').trim() || 'other';
};

/** Minutes between two instants, floored at zero. */
const minutesBetween = (from, to) =>
    Math.max(0, Math.round((new Date(to).getTime() - new Date(from).getTime()) / 60_000));

/**
 * Heart-rate contexts we accept from a sync.
 *
 * Raw continuous samples are deliberately refused. A worn watch emits a reading every few
 * seconds — hundreds of thousands of rows per person per year — and nothing in the design
 * plots them. The screens need the day's minimum, maximum, average, resting figure and zone
 * minutes, all of which arrive as a `days[]` summary the client computes on the device.
 * What lands in `HeartRateSample` is only what the history list actually renders.
 */
const ACCEPTED_HR_CONTEXTS = ['resting', 'active', 'recovery', 'sleeping', 'manual'];

/**
 * Build the upsert for one row.
 *
 * `$setOnInsert` guards the fields a person may have edited after the row first synced —
 * their effort rating, their notes, the analysis they were shown. Re-syncing the same
 * workout must not wipe what they added to it.
 */
const upsertOp = ({ filter, set, setOnInsert }) => ({
    updateOne: {
        filter,
        update: {
            $set: set,
            // Omitted when there is nothing to guard. MongoDB rejects an empty
            // `$setOnInsert` outright — "you must specify a field" — so a row type with no
            // user-editable fields would fail the whole bulk write rather than insert.
            ...(setOnInsert && Object.keys(setOnInsert).length ? { $setOnInsert: setOnInsert } : {}),
        },
        upsert: true,
    },
});

/**
 * Live sessions near a batch of incoming workouts, so a watch's copy of a phone-recorded run
 * can be recognised before it is inserted. One query, bounded by the batch's own span.
 */
const liveSessionsAround = async (userId, rows) => {
    const times = rows
        .flatMap((r) => [r?.startedAt, r?.endedAt])
        .map((t) => new Date(t).getTime())
        .filter(Number.isFinite);
    if (!times.length) return [];
    const pad = 12 * 3600_000;
    return ActivitySession.find({
        userId,
        source: 'live',
        startedAt: { $gte: new Date(Math.min(...times) - pad), $lte: new Date(Math.max(...times) + pad) },
    }).select('_id type startedAt endedAt durationSec day avgBpm maxBpm cadence').lean();
};

/** Normalise and upsert workouts. Returns the days touched. */
const ingestActivities = async (userId, rows = [], { source, tzOffset }) => {
    const ops = [];
    const days = new Set();
    // A store workout that is a live session's twin is absorbed, never inserted. See
    // `utils/workoutMerge.js`: inserting it would count the run twice, and deleting it
    // afterwards would only bring it back on the next sync.
    const lives = source === 'live' ? [] : await liveSessionsAround(userId, rows);
    const fills = [];

    for (const row of rows) {
        if (!row?.startedAt) continue;

        const startedAt = new Date(row.startedAt);
        if (Number.isNaN(startedAt.getTime())) continue;

        const endedAt = row.endedAt ? new Date(row.endedAt) : null;
        const day = resolveDay(row.day, startedAt, tzOffset);
        const durationSec = Number.isFinite(row.durationSec)
            ? Math.max(0, Math.round(row.durationSec))
            : (endedAt ? Math.max(0, Math.round((endedAt - startedAt) / 1000)) : 0);

        // A zero-length workout is a health store artefact, not something a person did.
        if (durationSec <= 0) continue;

        const candidate = { type: normaliseType(row.type), startedAt, endedAt, durationSec };
        const twin = lives.find((l) => sameWorkout(l, candidate));
        if (twin) {
            const set = fillFromTwin(twin, row);
            if (set) {
                fills.push({ updateOne: { filter: { _id: twin._id }, update: { $set: set } } });
                Object.assign(twin, set); // a second twin in the same batch sees the fill
                days.add(twin.day);
            }
            continue;
        }

        days.add(day);

        const set = {
            userId,
            type: normaliseType(row.type),
            startedAt,
            endedAt,
            day,
            durationSec,
            distanceM: row.distanceM ?? undefined,
            activeKcal: row.activeKcal ?? undefined,
            elevationM: row.elevationM ?? undefined,
            avgBpm: row.avgBpm ?? undefined,
            maxBpm: row.maxBpm ?? undefined,
            cadence: row.cadence ?? undefined,
            source,
            externalId: row.externalId || null,
            sourceDevice: row.sourceDevice || undefined,
        };
        // Mongo rejects an update that sets and setOnInsert the same path, so only fields
        // the sync never owns belong in the insert half.
        const setOnInsert = { effort: undefined, notes: undefined, scoreDelta: 0 };
        for (const k of Object.keys(setOnInsert)) {
            if (setOnInsert[k] === undefined) delete setOnInsert[k];
        }

        ops.push(upsertOp({
            filter: row.externalId
                ? { userId, source, externalId: row.externalId }
                : { userId, source, startedAt, type: set.type },
            set,
            setOnInsert,
        }));
    }

    if (ops.length) await ActivitySession.bulkWrite(ops, { ordered: false });
    if (fills.length) await ActivitySession.bulkWrite(fills, { ordered: false });
    return days;
};

/**
 * The other half of the merge: store workouts that synced *before* the live session was
 * uploaded. Fills the live row's empty fields from them and removes them. Returns the days
 * whose rollups need recomputing.
 */
const absorbStoreTwins = async (live) => {
    const [start, end] = [new Date(live.startedAt), new Date(live.endedAt || live.startedAt)];
    const nearby = await ActivitySession.find({
        userId: live.userId,
        source: { $in: ['healthkit', 'health_connect', 'aggregator'] },
        startedAt: { $gte: new Date(start.getTime() - 12 * 3600_000), $lte: end },
    }).lean();
    const days = new Set();
    let set = {};
    const absorbed = [];
    for (const row of nearby) {
        if (!sameWorkout(live, row)) continue;
        set = { ...set, ...(fillFromTwin({ ...live, ...set }, row) || {}) };
        absorbed.push(row._id);
        days.add(row.day);
    }
    if (!absorbed.length) return { days, absorbed: 0 };
    if (Object.keys(set).length) await ActivitySession.updateOne({ _id: live._id }, { $set: set });
    await ActivitySession.deleteMany({ _id: { $in: absorbed } });
    days.add(live.day);
    return { days, absorbed: absorbed.length };
};

/**
 * How much two intervals overlap, in minutes. Zero when they do not.
 */
const overlapMinutes = (aStart, aEnd, bStart, bEnd) => {
    const start = Math.max(new Date(aStart).getTime(), new Date(bStart).getTime());
    const end = Math.min(new Date(aEnd).getTime(), new Date(bEnd).getTime());
    return end > start ? Math.round((end - start) / 60_000) : 0;
};

/**
 * Fraction of the *shorter* interval that the two share. See `sameNight`.
 */
const SLEEP_OVERLAP_RATIO = 0.5;

/**
 * Are these two records the same night?
 *
 * **A person cannot be asleep twice at the same time**, so two sleep records that cover the
 * same clock time are two accounts of one night, not two nights. That is the whole rule, and
 * it is the only rule that catches the case `externalId` cannot: two apps both writing into
 * Health Connect, each with its own UUID for the same sleep.
 *
 * Measured against the *shorter* of the two so that a 35-minute nap sitting inside a
 * seven-hour record is recognised as part of it rather than as a separate sleep. Genuinely
 * separate sessions — a nap in the afternoon, a watch splitting a disturbed night into two
 * adjacent stretches — do not overlap at all and both survive.
 */
const sameNight = (a, b) => {
    const shared = overlapMinutes(a.startedAt, a.endedAt, b.startedAt, b.endedAt);
    if (!shared) return false;
    const shorter = Math.min(
        minutesBetween(a.startedAt, a.endedAt),
        minutesBetween(b.startedAt, b.endedAt)
    );
    return shorter > 0 && shared / shorter >= SLEEP_OVERLAP_RATIO;
};

/**
 * Which of two accounts of the same night to keep.
 *
 * **Deterministic, and deliberately not "whichever arrived last".** Both apps write on every
 * sync, so a rule that depended on arrival order would flip the stored row — and with it the
 * day's rollup and score — back and forth on every foreground.
 *
 * Staged detail first: a record carrying a hypnogram says strictly more than one carrying a
 * duration, and it is the one the night-detail screen can actually draw. Then the longer
 * sleep, because a mirroring app usually truncates rather than invents. Then the smaller
 * `externalId`, which decides nothing on the merits but decides it the same way every time.
 */
const preferSleep = (a, b) => {
    const detail = (r) => (r.segments?.length ? 2 : (Number.isFinite(r.stages?.deepMin) ? 1 : 0));
    if (detail(a) !== detail(b)) return detail(a) > detail(b) ? a : b;
    if ((a.asleepMin || 0) !== (b.asleepMin || 0)) return (a.asleepMin || 0) > (b.asleepMin || 0) ? a : b;
    return String(a.externalId || '') <= String(b.externalId || '') ? a : b;
};

/**
 * Normalise and upsert nights.
 *
 * The wake day is the filing day — see the note on `SleepSession`. Stage totals are derived
 * from the segments when they are present so the hypnogram and the numbers beneath it can
 * never disagree; when a source gives only totals, those are taken as sent.
 */
const ingestSleep = async (userId, rows = [], { source, tzOffset, goalMinutes }) => {
    const days = new Set();

    /* ------------------------------------------------ 1. normalise every row */

    const candidates = [];

    for (const row of rows) {
        if (!row?.startedAt || !row?.endedAt) continue;

        const startedAt = new Date(row.startedAt);
        const endedAt = new Date(row.endedAt);
        if (Number.isNaN(startedAt.getTime()) || Number.isNaN(endedAt.getTime())) continue;
        if (endedAt <= startedAt) continue;

        // The wake day, not the day they went to bed.
        const day = resolveDay(row.day, endedAt, tzOffset);

        const segments = Array.isArray(row.segments) ? row.segments.filter(
            (s) => s?.stage && s?.startedAt && s?.endedAt
        ) : [];

        const stageTotal = (stage) => segments
            .filter((s) => s.stage === stage)
            .reduce((sum, s) => sum + minutesBetween(s.startedAt, s.endedAt), 0);

        const stages = segments.length
            ? {
                deepMin: stageTotal('deep'),
                remMin: stageTotal('rem'),
                lightMin: stageTotal('light'),
                awakeMin: stageTotal('awake'),
            }
            : {
                deepMin: row.stages?.deepMin ?? null,
                remMin: row.stages?.remMin ?? null,
                lightMin: row.stages?.lightMin ?? null,
                awakeMin: row.stages?.awakeMin ?? null,
            };

        const inBedMin = Number.isFinite(row.inBedMin)
            ? row.inBedMin
            : minutesBetween(startedAt, endedAt);

        const asleepMin = Number.isFinite(row.asleepMin)
            ? row.asleepMin
            : (segments.length
                ? Math.max(0, inBedMin - (stages.awakeMin || 0))
                : inBedMin);

        // Efficiency is only meaningful when both halves are known. Assuming 100% for a
        // source that never reported time awake would flatter every night it recorded.
        const efficiency = (inBedMin > 0 && Number.isFinite(asleepMin) && segments.length)
            ? Math.min(100, Math.round((asleepMin / inBedMin) * 100))
            : null;

        candidates.push({
            userId,
            startedAt,
            endedAt,
            day,
            asleepMin,
            inBedMin,
            stages,
            segments,
            efficiency,
            score: scoreNight({ asleepMin, efficiency, stages, goalMinutes }),
            source,
            externalId: row.externalId || null,
            sourceDevice: row.sourceDevice || undefined,
        });
    }

    const joined = await joinSleep(userId, candidates, { source, tzOffset, goalMinutes });
    for (const day of joined) days.add(day);
    return days;
};

/**
 * Steps 2–5 of `ingestSleep`, on their own: fold a batch's nights into what is stored around
 * them — collapse duplicates, join the pieces of one sleep, write, and remove what was folded.
 * Returns the days whose rollups need recomputing.
 *
 * Called with an empty batch and an explicit `window` by `scripts/stitchSleep.js`, which is
 * how rows stored before joining existed are repaired by exactly the rule a sync applies.
 */
const joinSleep = async (userId, candidates = [], { source, tzOffset, goalMinutes, window = null }) => {
    const days = new Set();

    /* ------------------------------- 2. the pieces already stored nearby */

    /**
     * A night can arrive over several syncs — the bracelet's 00:23 and 02:23 blocks at 04:30,
     * the rest after waking — so joining only within a batch would leave it in pieces. The
     * stored rows around the batch are expanded back into their pieces and joined afresh
     * with it. Twelve hours either side also picks up a chain of rows stored before joining
     * existed, so a night left in pieces heals on the next sync that touches it.
     *
     * Manual nights are left alone: they have no identity to join on, and they arrive
     * through their own form, not here.
     */
    if (!candidates.length && !window) return days;

    const pieces = new Map();
    const storedIds = new Map(); // externalId → stored row, for rows this ingest may replace

    if (source !== 'manual') {
        const pad = 12 * 3600_000;
        const from = window?.from
            || new Date(Math.min(...candidates.map((c) => c.startedAt.getTime())) - pad);
        const to = window?.to
            || new Date(Math.max(...candidates.map((c) => c.endedAt.getTime())) + pad);
        const stored = await SleepSession.find({
            userId, source,
            externalId: { $type: 'string' },
            startedAt: { $lte: to },
            endedAt: { $gte: from },
        }).lean();

        for (const row of stored) {
            storedIds.set(row.externalId, row);
            const parts = row.parts?.length ? row.parts : [row];
            for (const p of parts) {
                pieces.set(p.externalId, {
                    externalId: p.externalId,
                    startedAt: new Date(p.startedAt),
                    endedAt: new Date(p.endedAt),
                    asleepMin: p.asleepMin,
                    inBedMin: p.inBedMin,
                    stages: p.stages || {},
                    segments: p.segments || [],
                    day: row.day,
                    sourceDevice: row.sourceDevice,
                });
            }
        }
    }

    // The batch's copy of a piece wins over the stored one: a block synced while it was still
    // being recorded comes back longer, under the same id.
    const anonymous = [];
    for (const c of candidates) {
        if (c.externalId) pieces.set(c.externalId, c);
        else anonymous.push(c);
    }

    /* ------------------------------- 3. collapse accounts of the same night */

    /**
     * Two apps writing the same sleep into one health store is the normal case, not the
     * error case — Health Sync mirrors a wearable in, Google Fit republishes it, and each
     * writes its own record with its own UUID. `externalId` cannot see that they are the
     * same night; overlapping clock time can.
     *
     * Collapsed over the stored pieces and the batch together, so the winner is chosen from
     * everything rather than from whichever record happened to be upserted last — and a
     * duplicate stored before this rule existed is removed by the next sync that sees it.
     */
    const kept = [];
    const ordered = [...pieces.values()].sort((a, b) =>
        (a.startedAt - b.startedAt) || String(a.externalId).localeCompare(String(b.externalId)));

    for (const piece of ordered) {
        const rivalIndex = kept.findIndex((k) => sameNight(k, piece));
        if (rivalIndex === -1) { kept.push(piece); continue; }
        kept[rivalIndex] = preferSleep(kept[rivalIndex], piece);
    }

    /* ------------------------------------- 4. join the pieces of one sleep */

    /**
     * See `utils/sleepStitch.js`. Pieces at most `STITCH_GAP_MIN` apart are one sleep, stored
     * as one row that keeps its pieces. The row's identity is its earliest piece's id, and its
     * day is the wake day of the whole sleep — a block that ended at 23:50 belongs to the
     * night it started, not to the evening.
     */
    const merged = clusterSessions(kept, STITCH_GAP_MIN, { tzOffset: Number(tzOffset) }).map((cluster) => {
        const figures = mergeSessions(cluster);
        const first = cluster[0];
        // Every piece already carries its own wake day; the sleep's is the last one's.
        const last = cluster.reduce((a, b) => (b.endedAt > a.endedAt ? b : a));
        const day = resolveDay(last.day, figures.endedAt, tzOffset);
        return {
            userId,
            ...figures,
            day,
            score: scoreNight({
                asleepMin: figures.asleepMin,
                efficiency: figures.efficiency,
                stages: figures.stages,
                goalMinutes,
            }),
            source,
            externalId: first.externalId,
            sourceDevice: first.sourceDevice || undefined,
            parts: cluster.length > 1
                ? cluster.map((p) => ({
                    externalId: p.externalId,
                    startedAt: p.startedAt,
                    endedAt: p.endedAt,
                    asleepMin: p.asleepMin,
                    inBedMin: p.inBedMin,
                    stages: p.stages,
                    segments: p.segments,
                }))
                : [],
            touchesBatch: cluster.some((p) => candidates.includes(p)),
            // Every day a piece was filed under before, so the one it leaves is recomputed too.
            pieceDays: cluster.map((p) => p.day).filter(Boolean),
        };
    });

    /* ----------------------------------------------------------- 5. persist */

    // A row that is exactly what was stored — the same single piece, nothing from this batch —
    // is not rewritten. Everything else is, because its pieces or its figures moved.
    const writes = merged.filter((row) => row.touchesBatch
        || row.parts.length !== (storedIds.get(row.externalId)?.parts?.length || 0)
        || !storedIds.has(row.externalId));

    const toWrite = [...writes, ...anonymous.map((c) => ({ ...c, touchesBatch: true }))];
    for (const row of toWrite) {
        days.add(row.day);
        for (const d of row.pieceDays || []) days.add(d);
    }

    if (toWrite.length) {
        await SleepSession.bulkWrite(toWrite.map(({ touchesBatch, pieceDays, ...row }) => upsertOp({
            filter: row.externalId
                ? { userId, source, externalId: row.externalId }
                : { userId, source, endedAt: row.endedAt },
            set: row,
            setOnInsert: { scoreDelta: 0 },
        })), { ordered: false });
    }

    /**
     * Stored rows that no longer stand for a sleep of their own: absorbed into a longer one,
     * or the losing copy of a duplicated night.
     *
     * Self-healing on purpose: a mirrored copy is written by its app on every sync, so leaving
     * it would show the same night twice forever. Removal is safe because nothing here is the
     * only copy — a duplicate's twin survives, and an absorbed piece lives on in `parts`.
     */
    const identities = new Set(merged.map((row) => row.externalId));
    const orphaned = [...storedIds.values()].filter((row) => !identities.has(row.externalId));
    if (orphaned.length) {
        for (const row of orphaned) days.add(row.day);
        await SleepSession.deleteMany({ _id: { $in: orphaned.map((row) => row._id) } });
        console.log(
            `🌙 Folded ${orphaned.length} sleep row(s) for u=${userId} into another — `
            + 'a duplicate of the same night, or a piece of a longer sleep'
        );
    }

    return days;
};

/** Normalise and upsert the labelled heart-rate readings. Raw streams are refused above. */
const ingestHeart = async (userId, rows = [], { source, tzOffset }) => {
    const ops = [];
    const days = new Set();
    let rejected = 0;

    for (const row of rows) {
        const bpm = Number(row?.bpm);
        if (!row?.measuredAt || !Number.isFinite(bpm) || bpm < 20 || bpm > 300) continue;

        if (!ACCEPTED_HR_CONTEXTS.includes(row.context)) { rejected += 1; continue; }

        const measuredAt = new Date(row.measuredAt);
        if (Number.isNaN(measuredAt.getTime())) continue;

        const day = resolveDay(row.day, measuredAt, tzOffset);
        days.add(day);

        ops.push(upsertOp({
            filter: row.externalId
                ? { userId, source, externalId: row.externalId }
                : { userId, source, measuredAt, context: row.context },
            set: {
                userId,
                measuredAt,
                day,
                bpm: Math.round(bpm),
                context: row.context,
                source,
                externalId: row.externalId || null,
                sourceDevice: row.sourceDevice || undefined,
            },
        }));
    }

    if (ops.length) await HeartRateSample.bulkWrite(ops, { ordered: false });
    return { days, rejected };
};

/**
 * Whole-day figures the store reports directly rather than as sessions — steps, resting
 * energy, the day's heart-rate spread, HRV.
 *
 * Held separately from the session-derived totals because they answer a different question.
 * Steps are not the sum of workouts, and a day with no workouts still has steps.
 */
const ingestDaySummaries = async (userId, rows = []) => {
    const days = new Set();

    for (const row of rows) {
        if (!isDayString(row?.day)) continue;
        days.add(row.day);

        const set = { reportedAt: new Date() };
        const put = (path, value) => {
            if (value === undefined || value === null) return;
            set[path] = value;
        };

        put('activity.steps', row.steps);
        put('activity.activeKcal', row.activeKcal);
        put('activity.restingKcal', row.restingKcal);
        // A day holds 1,440 minutes. Bracelet builds before 2026-10-13 sent the V8's history
        // counter, which is seconds, as minutes (3,925 on a 7,766-step day); a figure no day
        // can contain is dropped rather than stored, and the fixed app's next full replay
        // rewrites the day with the real one.
        if (Number.isFinite(row.exerciseMin) && row.exerciseMin <= 1440) {
            put('activity.exerciseMin', row.exerciseMin);
        }
        put('activity.distanceM', row.distanceM);
        put('activity.floors', row.floors);
        put('heart.restingBpm', row.restingBpm);
        put('heart.minBpm', row.minBpm);
        put('heart.maxBpm', row.maxBpm);
        put('heart.avgBpm', row.avgBpm);
        if ([row.minBpm, row.maxBpm, row.avgBpm].some((v) => v !== undefined && v !== null)) {
            set['heart.spreadSource'] = 'device';
        }
        put('heart.hrvMs', row.hrvMs);
        put('heart.vo2Max', row.vo2Max);
        if (Array.isArray(row.zoneMinutes)) set['heart.zoneMinutes'] = row.zoneMinutes;

        await DailyMetrics.updateOne(
            { userId, day: row.day },
            { $set: set, $setOnInsert: { userId, day: row.day } },
            { upsert: true }
        );
    }

    return days;
};

/**
 * Rebuild one day's rollup from the rows that belong to it.
 *
 * Reads rather than accumulates, so a retried sync, a corrected session and a deleted row
 * all converge on the same answer. The whole-day figures a source reported directly
 * (`ingestDaySummaries`) are left alone — steps are not derived from workouts.
 *
 * Session points are recomputed here rather than written at ingest, and that placement is
 * load-bearing. `scoreSession` reads duration *and* the effort the person rated, and effort
 * only exists after the row has been synced — so a sync that wrote the score would have to
 * either overwrite someone's effort bonus every time the workout came round again, or go
 * stale the moment they rated it. Deriving it from the row it belongs to, on every
 * recompute, makes it a pure function of that row and immune to sync ordering.
 */
const recomputeDay = async (userId, day) => {
    const HeartStream = require('../models/HeartStream');
    const User = require('../models/userModel');
    const [sessions, nights, samples, existing, stream, user] = await Promise.all([
        ActivitySession.find({ userId, day })
            .select('type startedAt endedAt durationSec distanceM activeKcal avgBpm effort scoreDelta source hrMinutes').lean(),
        SleepSession.find({ userId, day }).select('asleepMin inBedMin stages efficiency score').lean(),
        HeartRateSample.find({ userId, day }).select('bpm context').lean(),
        DailyMetrics.findOne({ userId, day }).select('heart.spreadSource').lean(),
        HeartStream.findOne({ userId, day }).select('blocks').lean(),
        User.findById(userId).select('dob').lean(),
    ]);

    const set = { recomputedAt: new Date() };

    // A live recording stored before `hrMinutes` existed: work it out from its track, once.
    for (const s of sessions) {
        if (s.source !== 'live' || Array.isArray(s.hrMinutes)) continue;
        const ActivityTrack = require('../models/ActivityTrack');
        const track = await ActivityTrack.findOne({ sessionId: s._id }).select('t hr pauses -_id').lean();
        s.hrMinutes = minuteMeans(track);
        await ActivitySession.updateOne({ _id: s._id }, { $set: { hrMinutes: s.hrMinutes } });
    }

    // Effort minutes and heart-rate zones, rebuilt from the stream and the workouts like
    // everything else here. Required lazily for the reason `metricRollup` is below.
    const { ageFrom } = require('./ageProfile');
    const effort = effortForDay({
        blocks: stream?.blocks ?? null,
        sessions,
        maxHr: maxHrFromAge(ageFrom(user?.dob)),
    });
    set['activity.effortMin'] = effort.effortMin;
    set['activity.moderateMin'] = effort.moderateMin;
    set['activity.vigorousMin'] = effort.vigorousMin;
    set['activity.effortSource'] = effort.source;
    set['activity.effortNote'] = effort.note;
    set['activity.effortBreakdown'] = effort.breakdown;
    set['activity.effortVersion'] = EFFORT_VERSION;
    if (effort.zoneMinutes) set['heart.zoneMinutes'] = effort.zoneMinutes;

    set['activity.sessions'] = sessions.length;
    if (sessions.length) {
        set['activity.exerciseMin'] = Math.round(
            sessions.reduce((s, x) => s + (x.durationSec || 0), 0) / 60
        );

        // Write back only the ones that actually moved, so a recompute over an unchanged
        // day costs nothing.
        const drifted = [];
        let total = 0;
        for (const s of sessions) {
            const points = scoreSession({ durationSec: s.durationSec, effort: s.effort });
            total += points;
            if (points !== (s.scoreDelta || 0)) {
                drifted.push({
                    updateOne: { filter: { _id: s._id }, update: { $set: { scoreDelta: points } } },
                });
            }
        }
        if (drifted.length) await ActivitySession.bulkWrite(drifted, { ordered: false });

        set['activity.score'] = total;
    }

    set['sleep.sessions'] = nights.length;
    if (nights.length) {
        // The longest night is the night. Several rows for one day happens when a watch
        // splits a disturbed night, and summing them would count a nap as more sleep than
        // it was; the design shows one figure per day.
        const main = nights.slice().sort((a, b) => (b.asleepMin || 0) - (a.asleepMin || 0))[0];
        set['sleep.asleepMin'] = main.asleepMin ?? null;
        set['sleep.inBedMin'] = main.inBedMin ?? null;
        set['sleep.deepMin'] = main.stages?.deepMin ?? null;
        set['sleep.remMin'] = main.stages?.remMin ?? null;
        set['sleep.lightMin'] = main.stages?.lightMin ?? null;
        set['sleep.awakeMin'] = main.stages?.awakeMin ?? null;
        set['sleep.efficiency'] = main.efficiency ?? null;
        set['sleep.score'] = main.score ?? null;
    }

    set['heart.samples'] = samples.length;
    if (samples.length) {
        // A spread the device reported is left alone, as the header promises. A bracelet
        // sends its continuous stream as the day's min/max/avg *and* a few timed spot
        // readings as samples; rebuilding the spread from the spot readings replaced a day of
        // monitoring with half a dozen resting values.
        if (existing?.heart?.spreadSource !== 'device') {
            const bpms = samples.map((s) => s.bpm);
            set['heart.minBpm'] = Math.min(...bpms);
            set['heart.maxBpm'] = Math.max(...bpms);
            set['heart.avgBpm'] = Math.round(bpms.reduce((a, b) => a + b, 0) / bpms.length);
            set['heart.spreadSource'] = 'samples';
        }

        const resting = samples.filter((s) => s.context === 'resting').map((s) => s.bpm);
        if (resting.length) {
            set['heart.restingBpm'] = Math.round(resting.reduce((a, b) => a + b, 0) / resting.length);
        }
    }

    await DailyMetrics.updateOne(
        { userId, day },
        { $set: set, $setOnInsert: { userId, day } },
        { upsert: true }
    );
};

/**
 * Take one sync batch from a device.
 *
 * @param {object}  args
 * @param {string}  args.userId
 * @param {string}  args.platform      'apple_health' | 'health_connect' | 'aggregator'
 * @param {number}  args.tzOffset      the client's `getTimezoneOffset()`
 * @param {Array}   [args.activities]
 * @param {Array}   [args.sleep]
 * @param {Array}   [args.heart]       labelled readings only; raw streams are dropped
 * @param {Array}   [args.days]        whole-day figures the store reported directly
 * @param {number}  [args.goalMinutes] the person's sleep goal, for scoring the nights
 * @returns {Promise<{counts: object, days: string[], rejectedHeartSamples: number}>}
 */

/**
 * Blood-oxygen readings.
 *
 * Filed as `MetricLog` rather than a collection of their own: one person, one kind, one
 * moment, one value, one source is exactly the shape that model exists for, and a
 * near-identical sixth model plus its controller is the cost of not reusing it.
 *
 * Implausible readings are dropped rather than rejected. A wrist sensor cannot measure
 * below about 70% and the vendor reports 0 for a failed sample, so a value outside the band
 * is a sensor fault, not a finding — and answering 400 for one bad optical read would cost
 * the whole batch every other row in it.
 */
const ingestSpo2 = async (userId, rows = [], { source, tzOffset }) => {
    const ops = [];
    const days = new Set();

    for (const row of rows) {
        const measuredAt = new Date(row.measuredAt);
        if (Number.isNaN(measuredAt.getTime())) continue;

        const spo2 = Number(row.spo2);
        if (!Number.isFinite(spo2) || spo2 < 70 || spo2 > 100) continue;

        const day = resolveDay(row.day, measuredAt, tzOffset);
        days.add(day);

        ops.push(upsertOp({
            filter: { userId, kind: 'spo2', externalId: row.externalId },
            set: {
                day,
                measuredAt,
                spo2,
                source,
                note: row.context === 'manual' ? null : 'Automatic measurement',
            },
        }));
    }

    if (ops.length) await MetricLog.bulkWrite(ops, { ordered: false });
    return days;
};

/**
 * Body-temperature readings.
 *
 * `site` is carried through and never defaulted. A wrist reading runs degrees below core
 * and means nothing as an absolute figure; an axillary one is a clinical site. A row that
 * lost its site would be a number nobody can interpret, and 33 °C from a wrist looks like
 * hypothermia to anything reading the value alone.
 */
const ingestTemperature = async (userId, rows = [], { source, tzOffset }) => {
    const ops = [];
    const days = new Set();

    for (const row of rows) {
        const measuredAt = new Date(row.measuredAt);
        if (Number.isNaN(measuredAt.getTime())) continue;

        const celsius = Number(row.celsius);
        // Outside what a living person can be is a sensor fault, not a finding.
        if (!Number.isFinite(celsius) || celsius < 20 || celsius > 45) continue;
        if (!['wrist', 'axillary'].includes(row.site)) continue;

        const day = resolveDay(row.day, measuredAt, tzOffset);
        days.add(day);

        ops.push(upsertOp({
            filter: { userId, kind: 'temperature', externalId: row.externalId },
            set: { day, measuredAt, celsius, site: row.site, source },
        }));
    }

    if (ops.length) await MetricLog.bulkWrite(ops, { ordered: false });
    return days;
};

/**
 * Period days from a phone health store.
 *
 * **The store's window replaces what the store said before inside it.** A cursor carries
 * additions but not deletions, and a period somebody removed in Apple Health must disappear
 * here too — so the client reads a fixed window every sync and says which one (`window`),
 * and every row of this source inside it that the batch does not mention is deleted. Rows
 * outside the window, and every manual row, are untouched.
 *
 * One row per day per source: several records on one day (a flow sample and a period span)
 * collapse to the heaviest flow, with `unspecified` below any stated one.
 */
const FLOW_ORDER = { spotting: 0, unspecified: 1, light: 2, medium: 3, heavy: 4 };
const MAX_CYCLE_WINDOW_DAYS = 800;

const ingestCycle = async (userId, rows = [], { source, window }) => {
    if (!['health_connect', 'apple_health'].includes(source)) return [];
    const CycleDay = require('../models/CycleDay');

    const byDay = new Map();
    for (const row of rows) {
        if (!isDayString(row?.day) || !(row.flow in FLOW_ORDER)) continue;
        const held = byDay.get(row.day);
        if (!held || FLOW_ORDER[row.flow] > FLOW_ORDER[held.flow]) byDay.set(row.day, row);
    }

    const ops = [...byDay.values()].map((row) => ({
        updateOne: {
            filter: { userId, day: row.day, source },
            update: {
                $set: { flow: row.flow, externalId: row.externalId ? String(row.externalId).slice(0, 200) : null },
                $setOnInsert: { userId, day: row.day, source, symptoms: [] },
            },
            upsert: true,
        },
    }));
    if (ops.length) await CycleDay.bulkWrite(ops, { ordered: false });

    const validWindow = window && isDayString(window.from) && isDayString(window.to) && window.from <= window.to
        && (Date.parse(window.to) - Date.parse(window.from)) / 86_400_000 <= MAX_CYCLE_WINDOW_DAYS;
    let removed = 0;
    if (validWindow) {
        const result = await CycleDay.deleteMany({
            userId, source, day: { $gte: window.from, $lte: window.to, $nin: [...byDay.keys()] },
        });
        removed = result.deletedCount || 0;
    }
    return { written: ops.length, removed };
};

/**
 * A night's wrist temperature the store computed itself — Apple Watch's sleeping wrist
 * temperature. Filed under the wake day the client resolved. Outside a plausible skin range is
 * a sensor fault and is dropped, not rejected.
 */
const ingestNightTemperature = async (userId, rows = [], { source }) => {
    const days = new Set();
    const ops = [];
    for (const row of rows) {
        const celsius = Number(row?.celsius);
        if (!isDayString(row?.day) || !Number.isFinite(celsius) || celsius < 25 || celsius > 40) continue;
        days.add(row.day);
        ops.push({
            updateOne: {
                filter: { userId, day: row.day },
                update: {
                    $set: {
                        'temperature.wristSleepReported': Math.round(celsius * 100) / 100,
                        'temperature.wristSleepReportedSource': source === 'apple_health' ? 'apple_watch' : source,
                    },
                    $setOnInsert: { userId, day: row.day },
                },
                upsert: true,
            },
        });
    }
    if (ops.length) await DailyMetrics.bulkWrite(ops, { ordered: false });
    return days;
};

/**
 * Cuffless blood-pressure estimates from the bracelet's optical sensor.
 *
 * **Classified exactly like a cuff reading**, by product decision: `bloodPressure.classify`
 * stages it, `category` is stored as classified at the time, and a crisis reading raises a
 * crisis. What keeps that decision reversible is `method`, which records on every row that
 * the figure came from pulse-wave analysis rather than a cuff — the provenance is in the
 * record, so a later screen, a clinician, or a change of mind can still tell them apart.
 *
 * A transposed or impossible pair is dropped rather than rejected, for the same reason the
 * other two ingests drop: one bad optical read must not cost a batch.
 */
const ingestBloodPressure = async (userId, rows = [], { source, tzOffset }) => {
    const ops = [];
    const days = new Set();

    for (const row of rows) {
        const measuredAt = new Date(row.measuredAt);
        if (Number.isNaN(measuredAt.getTime())) continue;

        const systolic = Number(row.systolic);
        const diastolic = Number(row.diastolic);
        if (!Number.isFinite(systolic) || !Number.isFinite(diastolic)) continue;
        if (systolic <= diastolic || systolic > 300 || diastolic < 20) continue;

        const day = resolveDay(row.day, measuredAt, tzOffset);
        days.add(day);

        ops.push(upsertOp({
            filter: { userId, kind: 'blood_pressure', externalId: row.externalId },
            set: {
                day,
                measuredAt,
                systolic,
                diastolic,
                pulse: Number.isFinite(Number(row.pulse)) ? Number(row.pulse) : null,
                // Stored as classified now, never re-derived on read. Guidelines are
                // revised; a reading somebody was shown as "Normal" keeps saying so.
                // `classify` returns the band object; `MetricLog.category` stores its key,
                // matching what `metricsController` writes for a hand-logged reading.
                category: classify(systolic, diastolic)?.key ?? null,
                method: row.method === 'optical_estimate' ? 'optical_estimate' : 'cuff',
                source,
            },
        }));
    }

    if (ops.length) await MetricLog.bulkWrite(ops, { ordered: false });
    return days;
};

/**
 * The bracelet's stress score, one row per HRV measurement it came with.
 *
 * Stored as reported. The phone already dropped failed measurements and values off the
 * scale (`mapping.toStress`); the same bounds are checked again here because this endpoint
 * is what the record trusts, and an out-of-range row is dropped rather than rejected for the
 * reason every ingest in this file gives — one bad read must not cost a batch.
 */
const ingestStress = async (userId, rows = [], { source, tzOffset }) => {
    const ops = [];
    const days = new Set();

    for (const row of rows) {
        const measuredAt = new Date(row?.measuredAt);
        if (Number.isNaN(measuredAt.getTime()) || !row?.externalId) continue;

        const stress = Number(row.score);
        if (!Number.isFinite(stress) || stress < 1 || stress > 100) continue;

        const day = resolveDay(row.day, measuredAt, tzOffset);
        days.add(day);

        ops.push(upsertOp({
            filter: { userId, kind: 'stress', externalId: row.externalId },
            set: { day, measuredAt, stress: Math.round(stress), source },
        }));
    }

    if (ops.length) await MetricLog.bulkWrite(ops, { ordered: false });
    return days;
};

/**
 * A bracelet's continuous heart rate, one entry per vendor record — see `models/HeartStream.js`.
 *
 * Each row is a local day and its records: `{ day, blocks: { [startMs]: [n, sum, min, max] } }`.
 * Every key is `$set` on its own, so a record re-sent is the same write and a day posted in
 * pieces accumulates. The day's spread is then rebuilt from every key the day holds and
 * written as the device's spread — after `ingestDaySummaries`, so it wins over the per-day
 * figure the phone still sends for an older server.
 *
 * A malformed key or tuple is skipped rather than rejected, for the reason every ingest in this
 * file gives. Readings outside 25–250 bpm are a sensor fault, not a heart.
 */
const STREAM_BPM = { min: 25, max: 250 };
const STREAM_MAX_KEYS_PER_DAY = 5000;

const streamTuple = (value) => {
    if (!Array.isArray(value) || value.length !== 4) return null;
    const [n, sum, min, max] = value.map(Number);
    if (![n, sum, min, max].every(Number.isFinite)) return null;
    if (n < 1 || n > 60 || min > max) return null;
    if (min < STREAM_BPM.min || max > STREAM_BPM.max) return null;
    const mean = sum / n;
    if (mean < min || mean > max) return null;
    return [Math.round(n), Math.round(sum), Math.round(min), Math.round(max)];
};

const spreadOf = (blocks = {}) => {
    let n = 0; let sum = 0; let min = Infinity; let max = -Infinity;
    for (const tuple of Object.values(blocks)) {
        const t = streamTuple(tuple);
        if (!t) continue;
        n += t[0]; sum += t[1];
        if (t[2] < min) min = t[2];
        if (t[3] > max) max = t[3];
    }
    return n ? { minBpm: min, maxBpm: max, avgBpm: Math.round(sum / n), readings: n } : null;
};

const ingestHeartStream = async (userId, rows = []) => {
    const HeartStream = require('../models/HeartStream');
    const days = new Set();

    for (const row of rows) {
        if (!isDayString(row?.day) || !row.blocks || typeof row.blocks !== 'object') continue;
        const set = {};
        let keys = 0;
        for (const [key, value] of Object.entries(row.blocks)) {
            if (keys >= STREAM_MAX_KEYS_PER_DAY) break;
            if (!/^\d{10,14}$/.test(key)) continue;
            const tuple = streamTuple(value);
            if (!tuple) continue;
            set[`blocks.${key}`] = tuple;
            keys += 1;
        }
        if (!keys) continue;

        await HeartStream.updateOne(
            { userId, day: row.day },
            { $set: set, $setOnInsert: { userId, day: row.day } },
            { upsert: true },
        );
        days.add(row.day);
    }

    for (const day of days) {
        const doc = await HeartStream.findOne({ userId, day }).select('blocks').lean();
        const spread = spreadOf(doc?.blocks);
        if (!spread) continue;
        await DailyMetrics.updateOne(
            { userId, day },
            {
                $set: {
                    'heart.minBpm': spread.minBpm,
                    'heart.maxBpm': spread.maxBpm,
                    'heart.avgBpm': spread.avgBpm,
                    'heart.spreadSource': 'device',
                },
                $setOnInsert: { userId, day },
            },
            { upsert: true },
        );
    }
    return days;
};

/**
 * ECG and PPG recordings.
 *
 * Every derived figure is stored **as the device reported it**. Nothing here recomputes a
 * heart rate from the waveform or reads an interval off the peaks: Predyqt has no ECG
 * engine, and adding one is a clinical decision rather than an ingest detail.
 *
 * A recording with neither a trace nor a single derived figure is skipped. The bracelet
 * reports failed attempts, and storing them would fill a history with records of trying.
 */
const ingestEcg = async (userId, rows = [], { tzOffset }) => {
    const ops = [];
    const days = new Set();

    for (const row of rows) {
        const measuredAt = new Date(row.measuredAt);
        if (Number.isNaN(measuredAt.getTime())) continue;
        if (!['ecg', 'ppg'].includes(row.kind)) continue;

        const samples = Array.isArray(row.samples)
            ? row.samples.filter((n) => Number.isFinite(n))
            : [];
        const result = row.result && typeof row.result === 'object' ? row.result : {};
        if (!samples.length && !Object.keys(result).length) continue;

        const day = resolveDay(row.day, measuredAt, tzOffset);
        days.add(day);

        ops.push(upsertOp({
            filter: { userId, externalId: row.externalId },
            set: {
                kind: row.kind,
                day,
                measuredAt,
                samples,
                sampleRateHz: Number(row.sampleRateHz) || null,
                durationSec: Number(row.durationSec) || null,
                result,
                source: 'bracelet',
                sourceDevice: row.sourceDevice || undefined,
            },
        }));
    }

    if (ops.length) await EcgRecording.bulkWrite(ops, { ordered: false });
    return days;
};

const ingestBatch = async ({
    userId, platform, tzOffset, activities = [], sleep = [], heart = [], days = [], goalMinutes,
    spo2 = [], temperature = [], bloodPressure = [], ecg = [], stress = [], heartStream = [],
    cycle = [], cycleWindow = null, nightTemperature = [],
}) => {
    const source = platform === 'aggregator' ? 'aggregator' : platform;
    // `MetricLog.source` has its own, shorter vocabulary — it predates these platforms and
    // is read by the manual log screens. A bracelet row is a device reading either way.
    const metricSource = platform === 'jstyle_bracelet' ? 'bracelet' : 'device';
    const id = new mongoose.Types.ObjectId(String(userId));
    const touched = new Set();

    const activityDays = await ingestActivities(id, activities, { source, tzOffset });
    const sleepDays = await ingestSleep(id, sleep, { source, tzOffset, goalMinutes });
    const { days: heartDays, rejected } = await ingestHeart(id, heart, { source, tzOffset });
    const summaryDays = await ingestDaySummaries(id, days);
    // After the day summaries, so a spread rebuilt from the stored records wins over the
    // per-day figure a phone also sends for servers that predate the stream.
    const streamDays = await ingestHeartStream(id, heartStream);

    // Bracelet-only families. Absent from every HealthKit and Health Connect batch, which
    // is why they default to empty rather than being required.
    const spo2Days = await ingestSpo2(id, spo2, { source: metricSource, tzOffset });
    const tempDays = await ingestTemperature(id, temperature, { source: metricSource, tzOffset });
    const bpDays = await ingestBloodPressure(id, bloodPressure, { source: metricSource, tzOffset });
    const ecgDays = await ingestEcg(id, ecg, { tzOffset });
    const stressDays = await ingestStress(id, stress, { source: metricSource, tzOffset });

    // The cycle tracker's two phone-store families. Sent only by a phone that switched the
    // cycle import on (`lib/health/cycleImport.ts`); every other batch omits both.
    const cycleResult = (cycle.length || cycleWindow)
        ? await ingestCycle(id, cycle, { source, window: cycleWindow })
        : null;
    await ingestNightTemperature(id, nightTemperature, { source });

    for (const set of [
        activityDays, sleepDays, heartDays, summaryDays, streamDays,
        spo2Days, tempDays, bpDays, ecgDays, stressDays,
    ]) {
        for (const d of set) touched.add(d);
    }

    // Rollups after every row is in place, so a day containing both a workout and a night
    // is recomputed once with all of it visible.
    for (const day of touched) await recomputeDay(id, day);

    /**
     * `MetricLog` has its own rollup, and it has to be run too.
     *
     * `recomputeDay` above reads `ActivitySession`, `SleepSession` and `HeartRateSample`
     * and knows nothing about `MetricLog` — which is correct, and is why
     * `recomputeMetricDay` exists. But a bracelet writes SpO2, temperature and blood
     * pressure into `MetricLog`, so without this the rows land and the day's
     * `spo2`/`temperature`/`bloodPressure` totals never move. Nothing errors: the readings
     * are in the record and invisible to every screen that reads the rollup.
     *
     * Only the days those three ingests touched, so a HealthKit batch — which never carries
     * any of them — does no extra work at all.
     *
     * Required lazily. Both modules are loaded by controllers at startup and a top-level
     * require here would make the cycle real the moment `metricRollup` ever needs anything
     * back from this file.
     */
    const metricDays = new Set([...spo2Days, ...tempDays, ...bpDays, ...stressDays]);
    if (metricDays.size) {
        const { recomputeMetricDay } = require('./metricRollup');
        for (const day of metricDays) await recomputeMetricDay(id, day);
    }

    /**
     * The night's temperature, for the cycle tracker. It needs both halves — the sleep window
     * and the wrist readings inside it — which arrive in either order across syncs, so a batch
     * carrying either recomputes the nights it could have changed. Required lazily for the
     * reason `metricRollup` is.
     */
    if (tempDays.size || sleepDays.size) {
        const { recomputeNight, affectedDays } = require('./nightTemperature');
        for (const day of affectedDays({ tempDays: [...tempDays], sleepDays: [...sleepDays] })) {
            await recomputeNight(id, day);
        }
    }

    return {
        counts: {
            activities: activities.length,
            sleep: sleep.length,
            heart: heart.length,
            days: days.length,
            spo2: spo2.length,
            temperature: temperature.length,
            bloodPressure: bloodPressure.length,
            ecg: ecg.length,
            stress: stress.length,
            // Its presence, not only its value, is what tells a phone this server stores the
            // stream and that the band may be freed of it — see `acknowledgeSynced`.
            heartStream: heartStream.length,
            cycle: cycle.length,
            nightTemperature: nightTemperature.length,
        },
        cycle: cycleResult,
        days: [...touched].sort(),
        rejectedHeartSamples: rejected,
    };
};

module.exports = {
    ingestBatch,
    joinSleep,
    absorbStoreTwins,
    ingestSpo2,
    ingestTemperature,
    ingestBloodPressure,
    ingestEcg,
    ingestStress,
    ingestHeartStream,
    spreadOf,
    ingestCycle,
    ingestNightTemperature,
    recomputeDay,
    sameNight,
    preferSleep,
    overlapMinutes,
    SLEEP_OVERLAP_RATIO,
    localDay,
    resolveDay,
    normaliseType,
    isDayString,
    ACCEPTED_HR_CONTEXTS,
};
