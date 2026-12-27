'use strict';
// Run against a disposable local replica set, never an application database.
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const mongoose = require('mongoose');
const Wallet = require('../dist/models/Wallet').default;
const Ledger = require('../dist/models/LedgerEntry').default;
const Transaction = require('../dist/models/Transaction').default;
const { RtcEconomyService } = require('../dist/services/rtcEconomyService');
const { GameMode } = require('../dist/domain/gameMode');

async function main() {
  const port = Number(process.env.QUICK_JOIN_TEST_MONGO_PORT);
  assert.ok(port > 1024 && port < 65536, 'Set a disposable local replica set port');
  const dbName = 'quick_join_fixture_' + randomBytes(8).toString('hex');
  try {
    await mongoose.connect(`mongodb://127.0.0.1:${port}/${dbName}?replicaSet=quickjoin`, { serverSelectionTimeoutMS: 10000 });
    await Promise.all([Wallet.init(), Ledger.init(), Transaction.init()]);
    const userId = new mongoose.Types.ObjectId();
    await Wallet.create({ userId, rtcBalance: 4000 });
    const ante = referenceId => RtcEconomyService.rtcAnte(String(userId), 1000, GameMode.FREE_RTC_TABLE, {
      referenceType: 'free_rtc_round_entry', referenceId,
    });
    await Promise.all(Array.from({ length: 8 }, () => ante('same-round')));
    assert.equal((await Wallet.findOne({ userId })).rtcBalance, 3000);
    assert.equal(await Ledger.countDocuments({ userId }), 1);
    assert.equal(await Transaction.countDocuments({ userId }), 1);
    const results = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => ante(`different-${i}`)));
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 3);
    assert.ok(results.filter(result => result.status === 'rejected').every(result => /Insufficient RTC balance/.test(result.reason.message)));
    assert.equal((await Wallet.findOne({ userId })).rtcBalance, 0);
    assert.equal(await Ledger.countDocuments({ userId }), 4);
    assert.equal(await Transaction.countDocuments({ userId }), 4);
    console.log('PASS real concurrent RTC antes are idempotent and never overdraw');
  } finally {
    if (mongoose.connection.readyState === 1 && mongoose.connection.name === dbName) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
