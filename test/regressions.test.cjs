process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'reemteam-regression-test-secret';

const assert = require('node:assert/strict');
const { after, before, beforeEach, test } = require('node:test');
const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { verifyToken } = require('../src/utils/jwt');
const { playerSession } = require('../src/utils/playerSession');
const app = require('../src/app').default;
const User = require('../src/models/User').default;
const { RtcEvent } = require('../src/hq/rtcEvents');
const Contest = require('../src/models/Contest').default;

let mongo;
let server;
let baseUrl;

before(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri('reemteam-regression-tests'));
  await Promise.all([User.init(), RtcEvent.init(), Contest.init()]);
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  await mongoose.disconnect();
  if (mongo) await mongo.stop();
});

beforeEach(async () => {
  await Promise.all(Object.values(mongoose.connection.collections).map((collection) => collection.deleteMany({})));
});

const createUser = async (role = 'user') => {
  const suffix = crypto.randomUUID();
  const sid = crypto.randomUUID();
  const user = await User.create({
    username: `reg-${suffix.slice(0, 12)}`,
    email: `reg-${suffix}@example.test`,
    passwordHash: 'test-password-hash',
    role,
    isAdmin: role === 'admin',
    refreshSessions: [{
      tokenHash: sid,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      persistent: true,
    }],
  });
  const token = jwt.sign({
    id: user._id.toString(),
    sid,
    username: user.username,
    email: user.email,
    role,
  }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const claims = verifyToken(token);
  assert.ok(claims, 'test token should verify with the backend JWT helper');
  assert.ok(await playerSession(claims), 'test token should resolve to its persisted player session');
  return { user, token };
};

const request = async (path, { method = 'GET', body, token } = {}) => {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const responseText = await response.text();
  let responseBody;
  try {
    responseBody = JSON.parse(responseText);
  } catch {
    responseBody = { message: responseText };
  }
  return { status: response.status, body: responseBody };
};

const rtcEvent = (overrides = {}) => ({
  name: `Regression ${crypto.randomUUID()}`,
  slug: `regression-${crypto.randomUUID()}`,
  inviteCode: `REG${crypto.randomUUID().replace(/-/g, '').slice(0, 10).toUpperCase()}`,
  eventType: 'friday_night_reem',
  status: 'draft',
  cribName: 'Test Crib',
  isPublic: true,
  handLimit: 12,
  startingStackRtc: 10000,
  stakeRtc: 1000,
  maxPlayers: 4,
  maxTables: 1,
  startTime: '',
  registrationOpenAt: '',
  registrationCloseAt: '',
  ...overrides,
});

test('RTC admin create, edit, status, public isolation, validation, and duplicate identifiers', async () => {
  const { token } = await createUser('admin');
  const draft = await request('/api/admin/rtc-events', {
    method: 'POST',
    token,
    body: rtcEvent(),
  });
  assert.equal(draft.status, 201, JSON.stringify(draft.body));
  assert.ok(draft.body.id);
  assert.equal(await RtcEvent.countDocuments({ id: draft.body.id }), 1);
  assert.equal(draft.body.startTime ?? null, null);

  const scheduled = await request('/api/admin/rtc-events', {
    method: 'POST',
    token,
    body: rtcEvent({ status: 'scheduled' }),
  });
  const registrationOpen = await request('/api/admin/rtc-events', {
    method: 'POST',
    token,
    body: rtcEvent({ status: 'registration_open' }),
  });
  const privateEvent = await request('/api/admin/rtc-events', {
    method: 'POST',
    token,
    body: rtcEvent({ status: 'registration_open', isPublic: false }),
  });
  assert.equal(scheduled.status, 201);
  assert.equal(registrationOpen.status, 201);
  assert.equal(privateEvent.status, 201);

  const listing = await request('/api/rtc-events');
  assert.ok(listing.body.some((event) => event.id === scheduled.body.id));
  assert.ok(listing.body.some((event) => event.id === registrationOpen.body.id));
  assert.ok(!listing.body.some((event) => event.id === draft.body.id));
  assert.ok(!listing.body.some((event) => event.id === privateEvent.body.id));
  assert.equal((await request(`/api/rtc-events/${privateEvent.body.slug}`)).status, 404);
  assert.equal((await request(`/api/rtc-events/${privateEvent.body.inviteCode}`)).status, 200);

  const edited = await request(`/api/admin/rtc-events/${scheduled.body.id}`, {
    method: 'PATCH',
    token,
    body: {
      updatedAt: scheduled.body.updatedAt,
      name: 'Updated regression event',
      status: 'registration_open',
    },
  });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.name, 'Updated regression event');
  assert.equal(edited.body.status, 'registration_open');
  assert.equal((await RtcEvent.findOne({ id: scheduled.body.id })).status, 'registration_open');

  const invalidDate = await request('/api/admin/rtc-events', {
    method: 'POST',
    token,
    body: rtcEvent({ startTime: 'not-a-date' }),
  });
  assert.equal(invalidDate.status, 400);
  assert.match(invalidDate.body.message, /startTime/i);

  const duplicateSlug = await request('/api/admin/rtc-events', {
    method: 'POST',
    token,
    body: rtcEvent({ slug: draft.body.slug }),
  });
  assert.equal(duplicateSlug.status, 409);
  assert.match(duplicateSlug.body.message, /slug/i);

  const duplicateInviteCode = await request('/api/admin/rtc-events', {
    method: 'POST',
    token,
    body: rtcEvent({ inviteCode: draft.body.inviteCode }),
  });
  assert.equal(duplicateInviteCode.status, 409);
  assert.match(duplicateInviteCode.body.message, /invite code/i);
});

test('RTC registration prevents duplicates and enforces player capacity', async () => {
  const { token: adminToken } = await createUser('admin');
  const { user: firstPlayer, token: firstToken } = await createUser();
  const { token: secondToken } = await createUser();
  const created = await request('/api/admin/rtc-events', {
    method: 'POST',
    token: adminToken,
    body: rtcEvent({ status: 'registration_open', maxPlayers: 1 }),
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));

  const registrationPath = `/api/rtc-events/${created.body.slug}/register`;
  const duplicateAttempts = await Promise.all([
    request(registrationPath, { method: 'POST', token: firstToken }),
    request(registrationPath, { method: 'POST', token: firstToken }),
  ]);
  assert.ok(duplicateAttempts.every((result) => result.status === 200));
  assert.equal(await RtcEvent.countDocuments({
    id: created.body.id,
    'registeredPlayers.playerId': firstPlayer._id.toString(),
  }), 1);

  const fullResult = await request(registrationPath, { method: 'POST', token: secondToken });
  assert.equal(fullResult.status, 409);
  assert.equal((await RtcEvent.findOne({ id: created.body.id })).registeredPlayers.length, 1);
});

test('Cash Crown Admin creation persists and GET /api/contests returns published USD contests', async () => {
  const { token } = await createUser('admin');
  const created = await request('/api/admin/tournaments', {
    method: 'POST',
    token,
    body: {
      entryFee: 10,
      playerCount: 2,
      platformFee: 1,
      status: 'open',
      payoutStructure: [{ rank: 1, percentage: 100 }],
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.tournament.mode, 'USD_CONTEST');
  assert.equal(created.body.tournament.status, 'open');
  assert.equal(created.body.tournament.prizePool, 19);
  assert.equal(created.body.tournament.payoutStructure[0].amount, 19);
  assert.equal(await Contest.countDocuments({ contestId: created.body.tournament.contestId }), 1);

  const list = await request('/api/contests');
  const listedContest = list.body.find((contest) => contest.contestId === created.body.tournament.contestId);
  assert.ok(listedContest);
  assert.equal(listedContest.entryFee, 10);
  assert.equal(listedContest.playerCount, 2);
  assert.equal(listedContest.prizePool, 19);
  assert.equal(listedContest.payoutStructure[0].amount, 19);
  assert.equal((await request(`/api/contests/${listedContest.contestId}`)).status, 200);

  const draft = await request('/api/admin/tournaments', {
    method: 'POST',
    token,
    body: { entryFee: 5, playerCount: 2, status: 'draft' },
  });
  assert.equal(draft.status, 201);
  const updatedList = await request('/api/contests');
  assert.ok(!updatedList.body.some((contest) => contest.contestId === draft.body.tournament.contestId));
  assert.equal((await request(`/api/contests/${draft.body.tournament.contestId}`)).status, 404);
  assert.equal((await request('/api/contests?status=draft')).status, 400);
});
