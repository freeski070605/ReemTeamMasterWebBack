'use strict';
const assert = require('node:assert/strict');
const { getRtcAdmissionEligibility } = require('../dist/services/seatAdmissionService');
const { GameMode } = require('../dist/domain/gameMode');

for (const stake of [1, 5, 10, 25, 50]) {
  const required = stake * 4000;
  for (const balance of [0, required - 1, required, required + 1]) {
    const result = getRtcAdmissionEligibility(stake, GameMode.FREE_RTC_TABLE, {
      rtcBalance: balance, availableBalance: 999999, usdBalance: 999999,
    });
    assert.equal(result.stakeRtc, stake * 1000);
    assert.equal(result.requiredRtc, required);
    assert.equal(result.canAfford, balance >= required);
    assert.equal(result.additionalRtc, Math.max(0, required - balance));
  }
}
for (const wallet of [null, { availableBalance: 999999 }, { rtcBalance: NaN }]) {
  const result = getRtcAdmissionEligibility(5, undefined, wallet);
  assert.equal(result.requiredRtc, 20000);
  assert.equal(result.canAfford, null);
  assert.equal(result.additionalRtc, null);
}
console.log('PASS RTC affordability thresholds, shortfalls and unavailable balances');
