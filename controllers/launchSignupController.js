const LaunchSignup = require('../models/LaunchSignup');
const { recordAccess } = require('../utils/accessLog');
const { sendCsv } = require('../utils/csv');

/**
 * The launch list, read back by an administrator.
 *
 * `POST /api/launch-signups` stays the only public surface and still has no read: a public
 * GET would turn the homepage form into a way of asking "is this address on the list?". The
 * read lives here, under `/api/staff`, admin-only and behind `requireMfa` like everything
 * else on that router.
 *
 * These are members of the public, not patients, but an email address is personal data all
 * the same, so a read and an export each write an access-log entry with a count — never the
 * addresses — the same shape the access-log viewer writes about itself.
 */

const DAY = 24 * 60 * 60 * 1000;

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** `q` narrows by email substring, case-insensitive. Anything unusable is ignored. */
const filterFor = (query = {}) => {
    const q = typeof query.q === 'string' ? query.q.trim().toLowerCase().slice(0, 254) : '';
    return q ? { email: { $regex: escapeRegex(q) } } : {};
};

const view = (row) => ({
    _id: row._id,
    email: row.email,
    // consentAt is set once, on insert, and a duplicate never moves it — so it is the signup
    // date, and the one the consent was given on.
    signedUpAt: row.consentAt || row.createdAt || null,
    consentVersion: row.consentVersion,
    source: row.source,
});

/**
 * GET /api/staff/launch-signups
 *
 * Query: `q`, `limit` (1–200, default 50), `skip`.
 * Answers the whole list's size and recent growth whatever the filter, and the page of rows
 * the filter matched, newest first.
 */
exports.listLaunchSignups = async (req, res, next) => {
    try {
        const limit = Math.min(Math.max(parseInt(req.query?.limit, 10) || 50, 1), 200);
        const skip = Math.max(parseInt(req.query?.skip, 10) || 0, 0);
        const filter = filterFor(req.query);
        const now = Date.now();

        const [rows, matching, total, last7Days, last30Days, first] = await Promise.all([
            LaunchSignup.find(filter).sort({ consentAt: -1, _id: -1 }).skip(skip).limit(limit).lean(),
            LaunchSignup.countDocuments(filter),
            LaunchSignup.countDocuments({}),
            LaunchSignup.countDocuments({ consentAt: { $gte: new Date(now - 7 * DAY) } }),
            LaunchSignup.countDocuments({ consentAt: { $gte: new Date(now - 30 * DAY) } }),
            LaunchSignup.findOne({}).sort({ consentAt: 1 }).select('consentAt').lean(),
        ]);

        await recordAccess({ actor: req.auth, resource: 'launch_signups', count: rows.length });

        res.json({
            total,
            matching,
            last7Days,
            last30Days,
            firstSignupAt: first?.consentAt || null,
            signups: rows.map(view),
            limit,
            skip,
        });
    } catch (error) {
        next(error);
    }
};

/**
 * GET /api/staff/launch-signups/export — the same filter, as CSV.
 *
 * Not capped, unlike the access-log export: this file exists to send the launch email, and
 * an export that quietly stopped at row 10,000 would be people who asked to be told and
 * never were. A row is an address and two dates, so the whole list stays small.
 */
exports.exportLaunchSignups = async (req, res, next) => {
    try {
        const rows = await LaunchSignup.find(filterFor(req.query)).sort({ consentAt: -1, _id: -1 }).lean();

        await recordAccess({ actor: req.auth, resource: 'launch_signups', count: rows.length });
        console.log(`📤 Launch list exported: ${rows.length} rows by ${req.auth?.email || req.auth?.userId}`);

        const stamp = new Date().toISOString().slice(0, 10);
        sendCsv(
            res,
            `predyqt-launch-list-${stamp}.csv`,
            [
                { key: 'email', label: 'Email' },
                { key: 'signedUpAt', label: 'Signed up' },
                { key: 'consentVersion', label: 'Consent' },
                { key: 'source', label: 'Source' },
            ],
            rows.map(view),
        );
    } catch (error) {
        next(error);
    }
};
