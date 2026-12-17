const express = require('express');
const request = require('supertest');
const LaunchSignup = require('../models/LaunchSignup');
const User = require('../models/userModel');
const routes = require('../routes/launchSignupRoutes');

const app = express();
app.use(express.json());
app.use('/api/launch-signups', routes);
const signup = (body) => request(app).post('/api/launch-signups').send(body);

beforeAll(() => LaunchSignup.init());

test('saves explicit consent separately from patient accounts', async () => {
    const response = await signup({ email: '  Visitor@Example.com ', consent: true });
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(await LaunchSignup.findOne().lean()).toMatchObject({
        email: 'visitor@example.com', consentVersion: 'launch-notification-v1', source: 'homepage',
    });
    expect(await User.countDocuments()).toBe(0);
    expect(response.body).not.toHaveProperty('email');
});

test('duplicates do not disclose membership or change original consent', async () => {
    const first = await signup({ email: 'person@example.com', consent: true });
    const original = await LaunchSignup.findOne().lean();
    const second = await signup({ email: 'PERSON@example.com', consent: true });
    expect(second.status).toBe(first.status);
    expect(second.body).toEqual(first.body);
    expect(await LaunchSignup.countDocuments()).toBe(1);
    expect((await LaunchSignup.findOne().lean()).consentAt).toEqual(original.consentAt);
});

test.each([
    { email: 'not-an-email', consent: true },
    { email: { $ne: null }, consent: true },
    { email: 'person@example.com' },
    { email: 'person@example.com', consent: false },
    { email: `${'a'.repeat(250)}@example.com`, consent: true },
])('rejects malformed submissions without writing', async (body) => {
    expect((await signup(body)).status).toBe(400);
    expect(await LaunchSignup.countDocuments()).toBe(0);
});

test('honeypot submissions write nothing', async () => {
    expect((await signup({ email: 'bot@example.com', consent: true, website: 'spam' })).status).toBe(200);
    expect(await LaunchSignup.countDocuments()).toBe(0);
});

test('storage failure never returns a successful signup or exposes email', async () => {
    const spy = jest.spyOn(LaunchSignup, 'updateOne').mockRejectedValueOnce(new Error('database unavailable'));
    const logger = jest.spyOn(console, 'error').mockImplementation(() => { });
    try {
        expect((await signup({ email: 'failure@example.com', consent: true })).status).toBe(503);
        expect(logger).toHaveBeenCalledWith('Launch signup could not be saved');
    } finally {
        spy.mockRestore();
        logger.mockRestore();
    }
});

test('throttles repeated attempts', async () => {
    let response;
    for (let attempt = 0; attempt < 21; attempt += 1) {
        response = await signup({ email: 'limited@example.com', consent: true });
    }
    expect(response.status).toBe(429);
    expect(response.headers['retry-after']).toBeDefined();
});

test('has no public read or export', async () => {
    expect((await request(app).get('/api/launch-signups')).status).toBe(404);
});
describe('admin read of the launch list', () => {
    const AccessLog = require('../models/AccessLog');
    const mongoose = require('mongoose');
    const { listLaunchSignups, exportLaunchSignups } = require('../controllers/launchSignupController');
    const DAY = 24 * 60 * 60 * 1000;
    const admin = () => ({ userId: new mongoose.Types.ObjectId(), role: 'admin', email: 'admin@x.co' });
    const mockRes = () => {
        const res = {};
        res.status = jest.fn().mockReturnValue(res);
        res.json = jest.fn().mockReturnValue(res);
        res.send = jest.fn().mockReturnValue(res);
        res.setHeader = jest.fn().mockReturnValue(res);
        return res;
    };
    const seed = () => LaunchSignup.insertMany([
        { email: 'old@example.com', consentAt: new Date(Date.now() - 60 * DAY) },
        { email: 'month@example.com', consentAt: new Date(Date.now() - 20 * DAY) },
        { email: 'week@clinic.org', consentAt: new Date(Date.now() - 2 * DAY) },
    ]);

    test('counts the whole list and returns the newest first', async () => {
        await seed();
        const res = mockRes();
        await listLaunchSignups({ auth: admin(), query: {} }, res, jest.fn());
        const body = res.json.mock.calls[0][0];
        expect(body).toMatchObject({ total: 3, matching: 3, last7Days: 1, last30Days: 2 });
        expect(body.signups.map((s) => s.email)).toEqual(['week@clinic.org', 'month@example.com', 'old@example.com']);
        expect(body.signups[0]).toHaveProperty('signedUpAt');
    });

    test('filters by email without letting the search be a regex', async () => {
        await seed();
        const res = mockRes();
        await listLaunchSignups({ auth: admin(), query: { q: 'CLINIC' } }, res, jest.fn());
        expect(res.json.mock.calls[0][0]).toMatchObject({ total: 3, matching: 1 });

        const wildcard = mockRes();
        await listLaunchSignups({ auth: admin(), query: { q: '.*' } }, wildcard, jest.fn());
        expect(wildcard.json.mock.calls[0][0].matching).toBe(0);
    });

    test('reading and exporting are logged with a count, never the addresses', async () => {
        await seed();
        await listLaunchSignups({ auth: admin(), query: {} }, mockRes(), jest.fn());
        const res = mockRes();
        await exportLaunchSignups({ auth: admin(), query: {} }, res, jest.fn());

        const csv = res.send.mock.calls[0][0];
        expect(csv.split('\r\n')[0]).toBe('Email,Signed up,Consent,Source');
        expect(csv).toContain('old@example.com');

        const entries = await AccessLog.find({ resource: 'launch_signups' }).lean();
        expect(entries.map((e) => e.count)).toEqual([3, 3]);
        expect(JSON.stringify(entries)).not.toContain('@example.com');
    });
});
