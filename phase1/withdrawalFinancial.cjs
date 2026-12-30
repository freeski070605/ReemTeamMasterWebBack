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
const LedgerEntry = require('../src/models/LedgerEntry').default;
const adminRouter = require('../src/routes/adminRoutes').default;

const handler = router.stack.find(layer => layer.route?.path === '/request-withdrawal').route.stack.at(-1).handle;
const userId = new mongoose.Types.ObjectId().toString();
const session = {};
let wallet, requests, receipts, failReceipt, failLedger;
const ledger = [];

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
  const requestSnapshots = requests.map(request => request.toObject());
  const receiptSnapshots = receipts.map(receipt => receipt.toObject());
  const ledgerCount = ledger.length;
  try { return await callback(session); }
  catch (error) {
    wallet = before;
    requests = requestSnapshots.map(snapshot => new WithdrawalRequest(snapshot));
    receipts = receiptSnapshots.map(snapshot => new Transaction(snapshot));
    ledger.length = ledgerCount;
    throw error;
  }
};
WithdrawalRequest.prototype.save = async function (options) {
  assert.equal(options?.session, session);
  await this.validate();
  if (!requests.some(request => request.id === this.id)) requests.push(this);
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

WithdrawalRequest.findById = id => ({ session: async outerSession => {
  assert.equal(outerSession, session);
  return requests.find(request => request.id === id);
} });
Transaction.findOneAndUpdate = async (filter, update, options) => {
  assert.equal(options.session, session);
  const receipt = receipts.find(item => String(item.details.withdrawalRequestId) === String(filter['details.withdrawalRequestId']));
  receipt.status = update.status;
};
LedgerEntry.prototype.save = async function (options) {
  assert.equal(options.session, session);
  if (failLedger) throw Error('Injected ledger failure.');
  await this.validate();
  ledger.push(this);
};
async function resolveWithdrawal(action, id) {
  const route = adminRouter.stack.find(layer => layer.route?.path === `/withdrawals/:id/${action}`).route.stack.at(-1).handle;
  const response = { locals: {}, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
  await route({ authUser: { id: userId }, params: { id }, body: {} }, response);
  return response;
}

async function main() {
  wallet = { usdBalance: 20, availableBalance: 20, pendingWithdrawals: 0, lifetimeWithdrawals: 0, save: async options => assert.equal(options.session, session), rtcBalance: 100000 };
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
  failReceipt = false;
  const approvedId = requests[0].id;
  assert.equal((await resolveWithdrawal('approve', approvedId)).code, 200);
  assert.equal(wallet.usdBalance, 15);
  assert.equal(wallet.pendingWithdrawals, 0);
  assert.equal(wallet.lifetimeWithdrawals, 5);
  assert.equal((await resolveWithdrawal('approve', approvedId)).code, 400);
  assert.equal((await resolveWithdrawal('reject', approvedId)).code, 400);
  assert.equal((await submit(5)).code, 200);
  const rejectedId = requests[1].id;
  failLedger = true;
  assert.equal((await resolveWithdrawal('reject', rejectedId)).code, 500);
  assert.equal(wallet.usdBalance, 10);
  assert.equal(wallet.pendingWithdrawals, 5);
  assert.equal(requests[1].status, 'pending');
  failLedger = false;
  assert.equal((await resolveWithdrawal('reject', rejectedId)).code, 200);
  assert.equal((await resolveWithdrawal('reject', rejectedId)).code, 400);
  assert.equal((await resolveWithdrawal('approve', rejectedId)).code, 400);
  assert.equal(wallet.usdBalance, 15);
  assert.equal(wallet.pendingWithdrawals, 0);
  assert.equal(wallet.lifetimeWithdrawals, 5);
  assert.equal(wallet.rtcBalance, 100000);
  assert.equal(ledger.length, 2);
  console.log('PASS manual completion, rejection, retries and settlement rollback');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
