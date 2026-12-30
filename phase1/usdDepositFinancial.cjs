'use strict';
// Offline synthetic route fixture, following phase1/withdrawalFinancial.cjs.
Object.assign(process.env, { SQUARE_ACCESS_TOKEN: 'fixture', SQUARE_LOCATION_ID: 'fixture', SQUARE_ENVIRONMENT: 'sandbox', SQUARE_WEBHOOK_SECRET: 'fixture', SQUARE_WEBHOOK_NOTIFICATION_URL: 'https://fixture.invalid/webhook', SQUARE_VIP_PLAN_ID: 'fixture', SQUARE_VIP_PRICE_CENTS: '499', USD_DEPOSIT_FEE_BPS: '330', USD_DEPOSIT_FEE_FIXED_CENTS: '30', USD_DEPOSIT_FEE_ENABLED: 'true' });
require('ts-node/register/transpile-only');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const mongoose = require('mongoose');
const { quoteUsdDeposit } = require('../src/config/usdDepositFee');
const square = require('../src/utils/squareApi');
const Checkout = require('../src/models/DepositCheckout').default;
const Transaction = require('../src/models/Transaction').default;
const Ledger = require('../src/models/LedgerEntry').default;
const User = require('../src/models/User').default;
const walletService = require('../src/services/walletProvisioningService');
const userId = new mongoose.Types.ObjectId().toString();
const user = { id: userId, username: 'Fixture' };
const session = {};
const orders = new Map();
let checkouts = [], receipts = [], ledger = [], lastRequest, sequence = 0, failReceipt = false;
const wallet = { usdBalance: 0, availableBalance: 0, lifetimeDeposits: 0, rtcBalance: 9000, $session() {
    }, async save(o) {
        assert.equal(o.session, session);
    } };
square.squareClient = {
    locations: { list: async () => ({ locations: [{ id: 'fixture', status: 'ACTIVE' }] }) },
    checkout: { paymentLinks: { create: async (request) => {
                lastRequest = request;
                const orderId = `fixture-${++sequence}`;
                orders.set(orderId, request.order);
                return { paymentLink: { orderId, url: 'https://fixture.invalid/checkout' } };
            } } },
    orders: { get: async ({ orderId }) => ({ order: orders.get(orderId) }) }
};
const paymentRouter = require('../src/routes/paymentRoutes').default;
const webhookRouter = require('../src/routes/webhookRoutes').default;
const vipRouter = require('../src/routes/vipRoutes').default;
const handler = (router, path) => router.stack.find(l => l.route?.path === path).route.stack.at(-1).handle;
const response = () => ({ code: 200, status(code) {
        this.code = code;
        return this;
    }, json(body) {
        this.body = body;
        return this;
    } });
const query = data => ({ lean: async () => data, session: async (s) => {
        assert.equal(s, session);
        return data;
    } });
Checkout.create = async (data) => {
    const doc = new Checkout(data);
    await doc.validate();
    checkouts.push(doc.toObject());
};
Checkout.findOne = async ({ orderId }) => checkouts.find(c => c.orderId === orderId);
Checkout.findById = id => query(checkouts.find(c => String(c._id) === String(id)));
Checkout.updateOne = async (filter, update, o) => {
    assert.equal(o.session, session);
    const c = checkouts.find(c => String(c._id) === String(filter._id) && !c.paymentId);
    if (!c)
        return { modifiedCount: 0 };
    c.paymentId = update.$set.paymentId;
    return { modifiedCount: 1 };
};
Transaction.findOne = f => query(receipts.find(r => r.details.paymentId === f['details.paymentId']));
Transaction.prototype.save = async function (o) {
    assert.equal(o.session, session);
    if (failReceipt)
        throw Error('injected receipt failure');
    await this.validate();
    receipts.push(this.toObject());
};
Transaction.updateOne = async (f, u, o) => {
    assert.equal(o.session, session);
    if (!receipts.some(r => r.details.paymentId === f['details.paymentId']))
        receipts.push(u.$setOnInsert);
};
Ledger.findOne = f => query(ledger.find(r => r.referenceId === f.referenceId && r.currency === f.currency));
Ledger.prototype.save = async function (o) {
    assert.equal(o.session, session);
    await this.validate();
    ledger.push(this.toObject());
};
walletService.ensureWalletForUser = async (id, s) => {
    assert.equal(id, userId);
    assert.equal(s, session);
    return wallet;
};
mongoose.connection.transaction = async (cb) => {
    const before = { ...wallet }, saved = checkouts.map(c => ({ ...c })), counts = [receipts.length, ledger.length];
    try {
        return await cb(session);
    }
    catch (e) {
        Object.assign(wallet, before);
        checkouts = saved;
        receipts.length = counts[0];
        ledger.length = counts[1];
        throw e;
    }
};
User.findById = async () => ({ _id: userId, username: 'Fixture', email: 'fixture@example.invalid', squareCustomerId: 'fixture' });
async function call(router, path, body) {
    const res = response();
    await handler(router, path)({ user, body }, res);
    return res;
}
async function payment(orderId, id, amount, extra = {}) {
    const body = JSON.stringify({ type: 'payment.updated', data: { object: { payment: { id, order_id: orderId, status: 'COMPLETED', amount_money: { amount, currency: 'USD' }, ...extra } } } });
    const signature = createHmac('sha256', 'fixture').update(process.env.SQUARE_WEBHOOK_NOTIFICATION_URL + body).digest('base64');
    const res = response();
    await handler(webhookRouter, '/square-webhook')({ body, headers: { 'x-square-hmacsha256-signature': signature }, header: () => undefined }, res);
    return res;
}
async function main() {
    for (const [amount, fee, total] of [[20, 96, 2096], [20.01, 96, 2097], [20.16, 97, 2113], [25, 113, 2613], [50, 195, 5195], [100, 360, 10360], [200, 690, 20690], [250, 855, 25855], [400, 1350, 41350]])
        assert.deepEqual(quoteUsdDeposit(amount), { principalCents: Math.round(amount * 100), feeCents: fee, totalCents: total });
    for (const v of [0, -1, Infinity, NaN, 0.01, 5, 10, 19.99, 19.999, 20.001, '25'])
        assert.equal(quoteUsdDeposit(v), null);
    for (const enabled of ['false', 'true']) {
        process.env.USD_DEPOSIT_FEE_ENABLED = enabled;
        for (const amount of [0, 5, 10, 19, 19.99, 19.999]) {
            assert.equal((await call(paymentRouter, '/deposit-quote', { amount })).code, 400);
            assert.equal((await call(paymentRouter, '/create-checkout', { amount })).code, 400);
        }
        const manipulated = { amount: 19.99, principalCents: 1999, feeCents: 96, totalCents: 2095 };
        assert.equal((await call(paymentRouter, '/create-checkout', manipulated)).code, 400);
        const minimum = await call(paymentRouter, '/deposit-quote', { amount: 20 });
        assert.equal(minimum.code, 200);
        assert.equal(minimum.body.totalCents, enabled === 'true' ? 2096 : 2000);
    }
    assert.equal(sequence, 0);
    console.log('PASS $20 principal minimum in both fee configurations; no checkout for smaller amounts');
    const quote = (await call(paymentRouter, '/deposit-quote', { amount: 25 })).body;
    for (const body of [{ amount: 25, ...quote, feeCents: 0 }, { amount: 25, ...quote, totalCents: 2500 }, { amount: 26, ...quote }])
        assert.equal((await call(paymentRouter, '/create-checkout', body)).code, 409);
    assert.equal(sequence, 0);
    assert.equal((await call(paymentRouter, '/create-checkout', { amount: 25, ...quote })).code, 200);
    assert.equal(lastRequest.order.lineItems[0].basePriceMoney.amount, 2613n);
    assert.equal((await payment('fixture-1', 'p1', 2500)).code, 400);
    assert.equal((await payment('fixture-1', 'p1', 2613, { total_money: { amount: 2713, currency: 'USD' } })).code, 400);
    assert.equal(wallet.usdBalance, 0);
    failReceipt = true;
    assert.equal((await payment('fixture-1', 'p1', 2613)).code, 500);
    assert.equal(wallet.usdBalance, 0);
    assert.equal(ledger.length, 0);
    assert.equal(checkouts[0].paymentId, undefined);
    failReceipt = false;
    process.env.USD_DEPOSIT_FEE_ENABLED = 'false';
    assert.equal((await call(paymentRouter, '/create-checkout', { amount: 25, ...quote })).code, 409);
    assert.equal((await payment('fixture-1', 'p1', 2613)).code, 200);
    assert.equal((await payment('fixture-1', 'p1', 2613)).code, 200);
    assert.equal((await payment('fixture-1', 'p2', 2613)).code, 500);
    assert.equal(wallet.usdBalance, 25);
    assert.equal(wallet.rtcBalance, 9000);
    assert.equal(receipts.length, 1);
    assert.equal(ledger.length, 1);
    assert.equal(receipts[0].amount, 25);
    assert.equal(receipts[0].details.feeCents, 113);
    assert.equal(ledger[0].metadata.totalCents, 2613);
    assert.deepEqual(quoteUsdDeposit(25), { principalCents: 2500, feeCents: 0, totalCents: 2500 });
    delete process.env.USD_DEPOSIT_FEE_ENABLED;
    assert.equal(quoteUsdDeposit(25).feeCents, 0);
    process.env.USD_DEPOSIT_FEE_ENABLED = 'false';
    assert.equal((await call(paymentRouter, '/create-checkout', { amount: 20 })).code, 200);
    assert.equal(lastRequest.order.lineItems[0].basePriceMoney.amount, 2000n);
    assert.equal((await payment('fixture-2', 'p3', 2000)).code, 200);
    orders.set('legacy', { metadata: { userId, purchaseType: 'usd_deposit' } });
    assert.equal((await payment('legacy', 'p4', 1000)).code, 200);
    assert.equal((await payment('legacy', 'p4', 1000)).code, 200);
    assert.equal(wallet.usdBalance, 55);
    assert.equal(receipts.length, 3);
    orders.set('missing', { metadata: { userId, purchaseType: 'usd_deposit_v2' } });
    assert.equal((await payment('missing', 'p5', 2613)).code, 500);
    assert.equal(wallet.usdBalance, 55);
    // A previously issued checkout below the new minimum must still reconcile.
    await Checkout.create({ orderId: 'old-checkout', userId, principalCents: 1000, feeCents: 63, totalCents: 1063 });
    assert.equal((await payment('old-checkout', 'p6', 1063)).code, 200);
    assert.equal((await payment('old-checkout', 'p6', 1063)).code, 200);
    assert.equal(wallet.usdBalance, 65);
    assert.equal(receipts.length, 4);
    process.env.USD_DEPOSIT_FEE_ENABLED = 'true';
    for (const [bundleId, cents] of [['bundle_4_99', 499n], ['bundle_9_99', 999n], ['bundle_19_99', 1999n]]) {
        assert.equal((await call(paymentRouter, '/create-rtc-checkout', { bundleId })).code, 200);
        assert.equal(lastRequest.order.lineItems[0].basePriceMoney.amount, cents);
    }
    assert.equal((await call(vipRouter, '/checkout', {})).code, 200);
    assert.equal(lastRequest.quickPay.priceMoney.amount, 499n);
    console.log('PASS USD quote, rounding, tampering, checkout, reconciliation, rollback, duplicate, legacy, RTC and VIP prices');
}
main().catch(e => {
    console.error(e);
    process.exitCode = 1;
});
