import { Router, Request, Response } from 'express';
import { WebhooksHelper } from 'square';
import dotenv from 'dotenv';
import Transaction from '../models/Transaction';
import DepositCheckout from '../models/DepositCheckout';
import mongoose from 'mongoose';
import { FinancialService } from '../services/financialService';
import { ApiError, squareClient } from '../utils/squareApi';
import LedgerEntry from '../models/LedgerEntry';
import { RTC_PURCHASE_BUNDLES } from '../config/economy';
import { RtcEconomyService } from '../services/rtcEconomyService';
import User from '../models/User';
import { normalizeVipStatus, resolveVipExpiry } from '../utils/vip';
import {
  buildSquareCustomerLookupQuery,
  setSquareCustomerIdForCurrentEnv,
  setVipSubscriptionIdForCurrentEnv,
} from '../utils/squareState';

dotenv.config();

const router = Router();

const SQUARE_WEBHOOK_SECRET = (process.env.SQUARE_WEBHOOK_SECRET || '').trim();
const SQUARE_WEBHOOK_SECRETS = (() => {
  const combined = new Set<string>();
  const addSecretsFromRaw = (raw: string | undefined) => {
    if (!raw) {
      return;
    }
    raw
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0)
      .forEach((entry) => combined.add(entry));
  };

  addSecretsFromRaw(process.env.SQUARE_WEBHOOK_SECRETS);
  addSecretsFromRaw(SQUARE_WEBHOOK_SECRET);
  return Array.from(combined);
})();
const BACKEND_URL = (process.env.BACKEND_URL || 'http://localhost:5000').replace(/\/$/, '');
const SQUARE_WEBHOOK_NOTIFICATION_URL = (
  process.env.SQUARE_WEBHOOK_NOTIFICATION_URL || `${BACKEND_URL}/api/webhook/square-webhook`
).trim();

interface SquareOrderContext {
  userId: string | null;
  purchaseType: string | null;
  bundleId: string | null;
}

const EMPTY_ORDER_CONTEXT: SquareOrderContext = {
  userId: null,
  purchaseType: null,
  bundleId: null,
};

const PAYMENT_COMPLETION_EVENTS = new Set(['payment.updated', 'payment.created']);
const VIP_PLAN_VARIATION_ID = (process.env.SQUARE_VIP_PLAN_ID || '').trim();

const readMetadataString = (value: unknown): string | null => {
  if (typeof value !== 'string') {
    return null;
  }

  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
};

const normalizeWebhookUrlCandidate = (value: string): string => {
  return value.trim().replace(/\/$/, '');
};

const buildWebhookUrlCandidates = (req: Request): string[] => {
  const candidates = new Set<string>();
  const addCandidate = (value: string | null | undefined) => {
    if (!value) {
      return;
    }
    const trimmed = value.trim();
    if (trimmed) {
      candidates.add(trimmed);
    }
    const normalized = normalizeWebhookUrlCandidate(trimmed);
    if (normalized && normalized !== trimmed) {
      candidates.add(normalized);
    }
  };

  addCandidate(SQUARE_WEBHOOK_NOTIFICATION_URL);

  const forwardedHostHeader = readMetadataString(req.header('x-forwarded-host'));
  const forwardedHost = forwardedHostHeader?.split(',')[0]?.trim() || null;
  const host = forwardedHost || readMetadataString(req.header('host'));
  const forwardedProtoHeader = readMetadataString(req.header('x-forwarded-proto'));
  const forwardedProto = forwardedProtoHeader ? forwardedProtoHeader.split(',')[0]?.trim() : null;
  const protocolCandidates = [forwardedProto, req.protocol, 'https', 'http'];

  if (host) {
    for (const protocol of protocolCandidates) {
      if (!protocol) {
        continue;
      }
      addCandidate(`${protocol}://${host}${req.originalUrl}`);
    }
  }

  return Array.from(candidates);
};

const parsePaymentNoteContext = (rawNote: string | null): SquareOrderContext => {
  if (!rawNote) {
    return EMPTY_ORDER_CONTEXT;
  }

  const note = rawNote.trim();

  const compactRtcMatch = note.match(/^rtc_bundle:([a-z0-9_]+):([a-f\d]{24})$/i);
  if (compactRtcMatch?.[1] && compactRtcMatch?.[2]) {
    return {
      userId: compactRtcMatch[2].toLowerCase(),
      purchaseType: 'rtc_bundle',
      bundleId: compactRtcMatch[1],
    };
  }

  const versionedUsdMatch = note.match(/^usd_deposit_v2:([a-f\d]{24})$/i);
  if (versionedUsdMatch) {
    return { userId: versionedUsdMatch[1], purchaseType: 'usd_deposit_v2', bundleId: null };
  }

  const compactUsdMatch = note.match(/^(?:wallet_deposit|usd_deposit):([a-f\d]{24})$/i);
  if (compactUsdMatch?.[1]) {
    return {
      userId: compactUsdMatch[1].toLowerCase(),
      purchaseType: 'usd_deposit',
      bundleId: null,
    };
  }

  const rtcMatch = note.match(/rtc\s+bundle\s+([a-z0-9_]+)\s+purchase\s+for\s+user\s+([a-f\d]{24})/i);
  if (rtcMatch?.[1] && rtcMatch?.[2]) {
    return {
      userId: rtcMatch[2].toLowerCase(),
      purchaseType: 'rtc_bundle',
      bundleId: rtcMatch[1],
    };
  }

  const usdMatch = note.match(/wallet\s+deposit\s+for\s+user\s+([a-f\d]{24})/i);
  if (usdMatch?.[1]) {
    return {
      userId: usdMatch[1].toLowerCase(),
      purchaseType: 'usd_deposit',
      bundleId: null,
    };
  }

  return EMPTY_ORDER_CONTEXT;
};

const toUpperCaseOrNull = (value: string | null): string | null => {
  if (!value) {
    return null;
  }
  return value.toUpperCase();
};

const resolveSubscriptionPayload = (payload: any) => {
  const rawObject = payload?.data?.object;
  if (!rawObject) return null;

  const candidate = rawObject.subscription ?? rawObject;
  const planVariationId = candidate?.planVariationId ?? candidate?.plan_variation_id;
  const customerId = candidate?.customerId ?? candidate?.customer_id;
  if (!planVariationId || !customerId) {
    return null;
  }

  return {
    subscriptionId: candidate?.id ?? candidate?.subscriptionId ?? null,
    planVariationId: String(planVariationId),
    customerId: String(customerId),
    status: candidate?.status ?? null,
    chargedThroughDate: candidate?.chargedThroughDate ?? candidate?.charged_through_date ?? null,
  };
};

const getOrderContext = async (orderId: string): Promise<SquareOrderContext> => {
  try {
    const orderResponse = await squareClient.orders.get({ orderId });
    if (!orderResponse.order) throw new Error('Square order missing.');
    const metadata = orderResponse.order.metadata ?? {};

    const metadataUserId = readMetadataString(metadata.userId);
    const referenceId = orderResponse.order.referenceId;
    const purchaseType = referenceId?.startsWith('usd_v2:')
      ? 'usd_deposit_v2' : readMetadataString(metadata.purchaseType);
    const bundleId = readMetadataString(metadata.bundleId);

    if (metadataUserId) {
      return {
        userId: metadataUserId,
        purchaseType,
        bundleId,
      };
    }

    if (typeof referenceId === 'string') {
      const match = referenceId.match(/^(?:wallet_deposit|rtc_purchase|usd_v2):([a-f\d]{24})(?::|$)/i);
      if (match?.[1]) {
        return {
          userId: match[1],
          purchaseType,
          bundleId,
        };
      }
    }
    return { userId: null, purchaseType, bundleId };
  } catch (error) {
    if (error instanceof ApiError) {
      console.warn(`Square Webhook: Failed to load order ${orderId} for metadata lookup.`, error.errors);
    } else {
      console.warn(`Square Webhook: Unexpected error loading order ${orderId} for metadata lookup.`, error);
    }
    throw error;
  }

};

const handleSquareWebhook = async (req: Request, res: Response) => {
  const signatureHeaderValue = req.headers['x-square-hmacsha256-signature']
    ?? req.headers['x-square-signature'];
  const signatureHeader = Array.isArray(signatureHeaderValue)
    ? signatureHeaderValue[0]
    : signatureHeaderValue;

  if (typeof signatureHeader !== 'string' || signatureHeader.length === 0) {
    console.warn('Square Webhook: Missing signature header.');
    return res.status(401).json({ message: 'Unauthorized: Missing webhook signature.' });
  }

  if (SQUARE_WEBHOOK_SECRETS.length === 0) {
    console.error('Square webhook secret is not configured.');
    return res.status(500).json({ message: 'Webhook secret not configured.' });
  }

  const requestBody = Buffer.isBuffer(req.body)
    ? req.body.toString('utf8')
    : typeof req.body === 'string'
      ? req.body
      : JSON.stringify(req.body ?? {});

  let signatureIsValid = false;
  let matchedNotificationUrl: string | null = null;
  let matchedSecretIndex: number | null = null;
  const webhookUrlCandidates = buildWebhookUrlCandidates(req);

  for (let secretIndex = 0; secretIndex < SQUARE_WEBHOOK_SECRETS.length; secretIndex += 1) {
    const signatureKey = SQUARE_WEBHOOK_SECRETS[secretIndex];
    for (const notificationUrl of webhookUrlCandidates) {
      try {
        const candidateValid = await WebhooksHelper.verifySignature({
          requestBody,
          signatureHeader,
          signatureKey,
          notificationUrl,
        });

        if (candidateValid) {
          signatureIsValid = true;
          matchedNotificationUrl = notificationUrl;
          matchedSecretIndex = secretIndex;
          break;
        }
      } catch (signatureError) {
        console.warn(
          `Square Webhook: Signature verification error for candidate URL ${notificationUrl}.`,
          signatureError
        );
      }
    }

    if (signatureIsValid) {
      break;
    }
  }

  if (!signatureIsValid) {
    console.warn(
      `Square Webhook: Invalid signature after trying ${SQUARE_WEBHOOK_SECRETS.length} secret(s) and ${webhookUrlCandidates.length} URL candidate(s).`
    );
    return res.status(401).json({ message: 'Unauthorized: Invalid webhook signature.' });
  }

  if (matchedSecretIndex !== null && matchedSecretIndex > 0) {
    console.warn(`Square Webhook: Signature matched a fallback secret at index ${matchedSecretIndex}.`);
  }

  if (matchedNotificationUrl && normalizeWebhookUrlCandidate(SQUARE_WEBHOOK_NOTIFICATION_URL) !== matchedNotificationUrl) {
    console.warn(
      `Square Webhook: Signature matched alternate URL ${matchedNotificationUrl}. Verify SQUARE_WEBHOOK_NOTIFICATION_URL value.`
    );
  }

  let payload: any;
  try {
    payload = JSON.parse(requestBody);
  } catch (parseError) {
    console.error('Square Webhook: Invalid JSON payload.', parseError);
    return res.status(400).json({ message: 'Invalid JSON payload.' });
  }

  const type = payload?.type;
  const payment = payload?.data?.object?.payment;
  const paymentStatus = toUpperCaseOrNull(readMetadataString(payment?.status));
  const isPaymentCompletionEvent = PAYMENT_COMPLETION_EVENTS.has(type) && paymentStatus === 'COMPLETED';

  if (isPaymentCompletionEvent) {
    const paymentId = readMetadataString(payment?.id) || '';
    const orderId = readMetadataString(payment?.order_id ?? payment?.orderId) || '';
    const amountMinor = Number(payment?.amount_money?.amount ?? payment?.amountMoney?.amount);
    const currency = readMetadataString(payment?.amount_money?.currency ?? payment?.amountMoney?.currency);
    const noteContext = parsePaymentNoteContext(
      readMetadataString(payment?.note ?? payment?.payment_note ?? payment?.paymentNote)
    );

    if (!paymentId || !Number.isSafeInteger(amountMinor) || amountMinor <= 0 || currency !== 'USD') {
      console.error(`Square Webhook: Missing payment id or amount in ${type} completion event.`);
      return res.status(400).json({ message: 'Missing payment amount information.' });
    }

    const amount = amountMinor / 100;
    console.log(`Square Webhook: Payment completed for order ${orderId || 'N/A'}. Amount: ${amount} ${currency || ''}`);

    // A persisted checkout is authoritative even if fee configuration has changed.
    try {
      const checkout = orderId ? await DepositCheckout.findOne({ orderId }) : null;
      if (checkout) {
        const { principalCents, feeCents, totalCents } = checkout;
        const totalMoney = payment.total_money ?? payment.totalMoney;
        const tipMoney = payment.tip_money ?? payment.tipMoney;
        if (!Number.isSafeInteger(principalCents) || principalCents <= 0 ||
          !Number.isSafeInteger(feeCents) || feeCents < 0 ||
          totalCents !== principalCents + feeCents || totalCents !== amountMinor ||
          (totalMoney && (Number(totalMoney.amount) !== totalCents || totalMoney.currency !== 'USD')) ||
          (tipMoney && Number(tipMoney.amount) !== 0)) {
          return res.status(400).json({ message: 'Deposit payment amount does not match checkout.' });
        }
        const details = { paymentId, orderId, principalCents, feeCents, totalCents };
        await mongoose.connection.transaction(async (session) => {
          const claimed = await DepositCheckout.updateOne(
            { _id: checkout._id, paymentId: { $exists: false } },
            { $set: { paymentId } }, { session }
          );
          if (!claimed.modifiedCount) {
            const current = await DepositCheckout.findById(checkout._id).session(session);
            if (current?.paymentId === paymentId) return;
            throw new Error('Deposit checkout already reconciled to another payment.');
          }
          const existing = await Transaction.findOne({ type: 'Deposit', status: 'Completed', 'details.paymentId': paymentId }).session(session);
          if (existing) throw new Error('Deposit payment already recorded for another checkout.');
          await FinancialService.deposit(String(checkout.userId), principalCents / 100, {
            referenceType: 'square_payment', referenceId: paymentId,
            metadata: { ...details, currency, purchaseType: 'usd_deposit_v2' },
          }, session);
          await new Transaction({ userId: checkout.userId, type: 'Deposit', amount: principalCents / 100,
            currency: 'USD', status: 'Completed', details }).save({ session });
        });
        return res.status(200).json({ message: 'Deposit payment reconciled.' });
      }
    } catch (error) {
      console.error('Square deposit reconciliation failed:', error);
      return res.status(500).json({ message: 'Deposit reconciliation failed.' });
    }

    let orderContext: SquareOrderContext;
    try {
      orderContext = orderId ? await getOrderContext(orderId) : EMPTY_ORDER_CONTEXT;
    } catch {
      return res.status(500).json({ message: 'Square order lookup failed; retry required.' });
    }
    if ([orderContext.purchaseType, noteContext.purchaseType, payment.metadata?.purchaseType].includes('usd_deposit_v2')) {
      return res.status(500).json({ message: 'Original deposit checkout unavailable; retry required.' });
    }
    const userIdFromPayment = readMetadataString(payment.metadata?.userId);
    const purchaseTypeFromPayment = readMetadataString(payment.metadata?.purchaseType);
    const bundleIdFromPayment = readMetadataString(payment.metadata?.bundleId);
    const resolvedBundleId = bundleIdFromPayment || orderContext.bundleId || noteContext.bundleId || '';
    const purchaseType = purchaseTypeFromPayment
      || orderContext.purchaseType
      || noteContext.purchaseType
      || (resolvedBundleId ? 'rtc_bundle' : 'usd_deposit');
    const userIdFromMetadata = userIdFromPayment || orderContext.userId || noteContext.userId || '';
    const bundleId = resolvedBundleId;

    if (purchaseType === 'rtc_bundle') {
      if (!bundleId) {
        console.warn('Square Webhook: RTC payment missing bundleId metadata.');
        return res.status(200).json({ message: 'Payment processed, but RTC wallet not credited due to missing bundleId metadata.' });
      }

      if (!userIdFromMetadata) {
        console.warn('Square Webhook: RTC payment missing userId metadata.');
        return res.status(200).json({ message: 'Payment processed, but RTC wallet not credited due to missing userId metadata.' });
      }

      if (!mongoose.Types.ObjectId.isValid(userIdFromMetadata)) {
        console.warn(`Square Webhook: Invalid RTC metadata userId ${userIdFromMetadata}.`);
        return res.status(200).json({ message: 'Payment processed, but RTC wallet not credited due to invalid userId metadata.' });
      }

      const bundle = RTC_PURCHASE_BUNDLES.find((item) => item.id === bundleId);
      if (!bundle) {
        console.warn(`Square Webhook: Unknown RTC bundle ${bundleId}.`);
        return res.status(200).json({ message: 'Payment processed, but RTC wallet not credited due to unknown bundle.' });
      }

      const expectedAmountMinor = Math.round(bundle.usdPrice * 100);
      if (amountMinor !== expectedAmountMinor) {
        console.warn(
          `Square Webhook: RTC amount mismatch for bundle ${bundleId}. expected=${expectedAmountMinor}, actual=${amountMinor}.`
        );
        return res.status(200).json({ message: 'Payment processed, but RTC wallet not credited due to amount mismatch.' });
      }

      const existingRtcCredit = await LedgerEntry.findOne({
        currency: 'RTC',
        eventType: 'RTC_PURCHASE',
        referenceType: 'square_payment',
        referenceId: paymentId,
      }).lean();

      if (existingRtcCredit) {
        return res.status(200).json({ message: 'Duplicate RTC payment event ignored.' });
      }

      try {
        await RtcEconomyService.rtcPurchase(userIdFromMetadata, bundleId, {
          referenceType: 'square_payment',
          referenceId: paymentId,
          metadata: {
            orderId: orderId || undefined,
            currency,
            amountMinor,
            purchaseType,
          },
        });

        console.log(
          `RTC wallet for user ${userIdFromMetadata} credited with ${bundle.rtcAmount} RTC from payment ${paymentId}.`
        );
      } catch (dbError: unknown) {
        console.error('Square Webhook: Database error updating RTC wallet:', dbError);
        return res.status(500).json({ message: 'Internal server error during RTC wallet update.' });
      }

      return res.status(200).json({ message: 'RTC payment webhook processed successfully.' });
    }

    const existingTransaction = await Transaction.findOne({
      type: 'Deposit',
      status: 'Completed',
      'details.paymentId': paymentId,
    }).lean();

    if (existingTransaction) {
      return res.status(200).json({ message: 'Duplicate payment event ignored.' });
    }

    if (!userIdFromMetadata) {
      console.warn('Square Webhook: No userId in payment or order metadata. Cannot credit wallet automatically.');
      return res.status(200).json({ message: 'Payment processed, but user wallet not credited due to missing userId metadata.' });
    }

    if (!mongoose.Types.ObjectId.isValid(userIdFromMetadata)) {
      console.warn(`Square Webhook: Invalid metadata userId ${userIdFromMetadata}.`);
      return res.status(200).json({ message: 'Payment processed, but user wallet not credited due to invalid userId metadata.' });
    }

    try {
      const userObjectId = new mongoose.Types.ObjectId(userIdFromMetadata);
      await mongoose.connection.transaction(async (session) => {
        await FinancialService.deposit(userIdFromMetadata, amount, {
          referenceType: 'square_payment',
          referenceId: paymentId,
          metadata: { orderId: orderId || undefined, currency, purchaseType },
        }, session);
        await Transaction.updateOne(
          { type: 'Deposit', status: 'Completed', 'details.paymentId': paymentId },
          { $setOnInsert: { userId: userObjectId, type: 'Deposit', amount, currency: 'USD', status: 'Completed', details: { paymentId } } },
          { upsert: true, session }
        );
      });

      console.log(`Wallet for user ${userIdFromMetadata} credited with ${amount} ${currency || ''}.`);
    } catch (dbError: unknown) { // Explicitly type dbError as unknown
      console.error('Square Webhook: Database error updating wallet:', dbError);
      return res.status(500).json({ message: 'Internal server error during wallet update.' });
    }
  }

  const isSubscriptionEvent = typeof type === 'string' && type.toLowerCase().startsWith('subscription.');
  if (isSubscriptionEvent && VIP_PLAN_VARIATION_ID) {
    const subscription = resolveSubscriptionPayload(payload);
    if (subscription && subscription.planVariationId === VIP_PLAN_VARIATION_ID) {
      try {
        let user = await User.findOne(buildSquareCustomerLookupQuery(subscription.customerId));
        if (!user) {
          try {
            const customerResponse = await squareClient.customers.get({ customerId: subscription.customerId });
            const email = customerResponse.customer?.emailAddress?.toLowerCase();
            if (email) {
              user = await User.findOne({ email });
              if (user) {
                setSquareCustomerIdForCurrentEnv(user, subscription.customerId);
              }
            }
          } catch (lookupError) {
            console.warn('Square Webhook: Failed to resolve customer for subscription webhook.', lookupError);
          }
        }

        if (user) {
          setSquareCustomerIdForCurrentEnv(user, subscription.customerId);
          const status = normalizeVipStatus(subscription.status);
          user.vipStatus = status;
          if (subscription.subscriptionId) {
            setVipSubscriptionIdForCurrentEnv(user, subscription.subscriptionId);
          }

          const resolvedExpiry = resolveVipExpiry(subscription.chargedThroughDate);
          if (resolvedExpiry) {
            user.vipExpiresAt = resolvedExpiry;
          }
          if (status === 'ACTIVE' && !user.vipSince) {
            user.vipSince = new Date();
          }

          await user.save();
          return res.status(200).json({ message: 'VIP subscription webhook processed.' });
        }
      } catch (error) {
        console.error('Square Webhook: Failed to update VIP subscription status.', error);
        return res.status(500).json({ message: 'Failed to update VIP subscription status.' });
      }
    }
  }

  res.status(200).json({ message: 'Webhook received and processed.' });
};

router.post('/square-webhook', handleSquareWebhook);
router.post('/square', handleSquareWebhook);

export default router;
