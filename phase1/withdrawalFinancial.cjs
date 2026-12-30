'use strict';
// Offline route fixture. No database or payout provider is connected.
process.env.MIN_WITHDRAWAL_AMOUNT = '5';
require('ts-node/register/transpile-only');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const Transaction = require('../src/models/Transaction').default;
const WithdrawalRequest = require('../src/models/WithdrawalRequest').default;
const { FinancialService } = require('../src/services/financialService');
const walletService = require('../src/services/walletProvisioningService');
const router = require('../src/routes/walletRoutes').default;

const handler = router.stack.find(layer => layer.route?.path === '/request-withdrawal').route.stack.at(-1).handle;
const userId = new mongoose.Types.ObjectId().toString();
const session = {};
let wallet, requests, receipts, failReceipt;

walletService.ensureWalletForUser = async () => wallet;
FinancialService.withdraw = async (_id, amount, _reference, outerSession) => {
  assert.equal(outerSession, session);
  if (wallet.usdBalance < amount) throw Error('Insufficient USD funds for withdrawal.');
  wallet.usdBalance -= amount;
  wallet.availableBalance -= amount;
  wallet.pendingWithdrawals += amount;
  return wallet;
};
mongoose.connection.transaction = async callback => {
  const before = { ...wallet };
  const counts = [requests.length, receipts.length];
  try { return await callback(session); }
  catch (error) {
    wallet = before;
    requests.length = counts[0];
    receipts.length = counts[1];
    throw error;
  }
};
WithdrawalRequest.prototype.save = async function (options) {
  assert.equal(options?.session, session);
  await this.validate();
  requests.push(this);
};
Transaction.prototype.save = async function (options) {
  await this.validate();
  assert.equal(options?.session, session);
  if (failReceipt) throw Error('Injected receipt failure.');
  receipts.push(this);
};

async function submit(amount) {
  const response = { status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
  await handler({ user: { id: userId }, body: { amount, payoutMethod: 'PayPal', payoutAddress: 'fixture@example.invalid' } }, response);
  return response;
}

async function main() {
  wallet = { usdBalance: 20, availableBalance: 20, pendingWithdrawals: 0, rtcBalance: 100000 };
  requests = []; receipts = []; failReceipt = false;
  assert.equal((await submit(5)).code, 200);
  assert.equal(receipts[0].currency, 'USD');
  assert.equal(wallet.usdBalance, 15);
  assert.equal(wallet.rtcBalance, 100000);
  assert.equal(wallet.pendingWithdrawals, 5);
  assert.equal(requests.length, 1);
  failReceipt = true;
  assert.equal((await submit(5)).code, 500);
  assert.equal(wallet.usdBalance, 15);
  assert.equal(wallet.pendingWithdrawals, 5);
  assert.equal(requests.length, 1);
  assert.equal(receipts.length, 1);
  assert.equal((await submit(20)).code, 400);
  assert.equal((await submit(Infinity)).code, 400);
  console.log('PASS withdrawal request, USD receipt, rollback and RTC isolation');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
