import { Schema, model, HydratedDocument, InferSchemaType } from 'mongoose';
import { GameMode } from '../domain/gameMode';

export type CurrencyCode = 'USD' | 'RTC';
export type LedgerDirection = 'credit' | 'debit' | 'info';
export type LedgerStatus = 'pending' | 'completed' | 'failed';
export type LedgerEventType =
  | 'USD_DEPOSIT'
  | 'USD_WITHDRAWAL'
  | 'USD_CONTEST_ENTRY'
  | 'USD_CONTEST_REFUND'
  | 'USD_PAYOUT_CREDIT'
  | 'USD_PRIZE_POOL_LOCK'
  | 'USD_PRIVATE_TABLE_ENTRY'
  | 'USD_PRIVATE_TABLE_PENALTY'
  | 'USD_PRIVATE_TABLE_PAYOUT'
  | 'RTC_PURCHASE'
  | 'RTC_REFILL'
  | 'RTC_ANTE'
  | 'RTC_TOURNAMENT_ENTRY'
  | 'RTC_PRIZE_CREDIT'
  | 'RTC_BURN'
  | 'RTC_TICKET_ISSUED'
  | 'RTC_TICKET_REDEEMED'
  | 'SYSTEM_MINT'
  | 'SYSTEM_BURN';

const ledgerEntrySchema = new Schema({
  integrityVersion: { type: Number, default: 2, immutable: true },
  userId: {
    type: Schema.Types.ObjectId,
    ref: 'User',
    index: true,
  },
  currency: {
    type: String,
    enum: ['USD', 'RTC'],
    required: true,
    index: true,
  },
  mode: {
    type: String,
    enum: Object.values(GameMode),
    index: true,
  },
  eventType: {
    type: String,
    enum: [
      'USD_DEPOSIT',
      'USD_WITHDRAWAL',
      'USD_CONTEST_ENTRY',
      'USD_CONTEST_REFUND',
      'USD_PAYOUT_CREDIT',
      'USD_PRIZE_POOL_LOCK',
      'USD_PRIVATE_TABLE_ENTRY',
      'USD_PRIVATE_TABLE_PENALTY',
      'USD_PRIVATE_TABLE_PAYOUT',
      'RTC_PURCHASE',
      'RTC_REFILL',
      'RTC_ANTE',
      'RTC_TOURNAMENT_ENTRY',
      'RTC_PRIZE_CREDIT',
      'RTC_BURN',
      'RTC_TICKET_ISSUED',
      'RTC_TICKET_REDEEMED',
      'SYSTEM_MINT',
      'SYSTEM_BURN',
    ],
    required: true,
    index: true,
  },
  direction: {
    type: String,
    enum: ['credit', 'debit', 'info'],
    required: true,
  },
  amount: {
    type: Number,
    required: true,
    min: 0,
  },
  balanceAfter: {
    type: Number,
    min: 0,
  },
  status: {
    type: String,
    enum: ['pending', 'completed', 'failed'],
    required: true,
    default: 'completed',
    index: true,
  },
  referenceType: {
    type: String,
    trim: true,
  },
  referenceId: {
    type: String,
    trim: true,
  },
  metadata: {
    type: Schema.Types.Mixed,
  },
  occurredAt: {
    type: Date,
    required: true,
    default: Date.now,
    index: true,
  },
}, {
  timestamps: true,
});

ledgerEntrySchema.index({ userId: 1, occurredAt: -1 });
ledgerEntrySchema.index({ currency: 1, occurredAt: -1 });

// Provider deposit references must be globally unique, not merely per wallet.
ledgerEntrySchema.index(
  { referenceType: 1, referenceId: 1 },
  {
    name: 'unique_usd_deposit_reference_v2',
    unique: true,
    partialFilterExpression: {
      integrityVersion: 2,
      currency: 'USD',
      eventType: 'USD_DEPOSIT',
      referenceType: { $type: 'string' },
      referenceId: { $type: 'string' },
    },
  }
);

ledgerEntrySchema.index({referenceType:1,referenceId:1}, {
  name:'unique_rtc_square_payment_v2', unique:true,
  partialFilterExpression:{integrityVersion:2,currency:'RTC',eventType:'RTC_PURCHASE',referenceType:'square_payment',referenceId:{$type:'string'}}
});

ledgerEntrySchema.index({ referenceId: 1 }, { name: 'unique_square_receipt_v2', unique: true, partialFilterExpression: { integrityVersion: 2, referenceType: 'square_payment', referenceId: { $type: 'string' }, eventType: { $in: ['USD_DEPOSIT','RTC_PURCHASE'] } } });
ledgerEntrySchema.index({ userId: 1, eventType: 1, referenceType: 1, referenceId: 1 }, { name: 'unique_round_wallet_operation_v2', unique: true, partialFilterExpression: { integrityVersion: 2, referenceType: { $in: ['table_round','free_rtc_round_entry','free_rtc_penalty','free_rtc_round_result','rtc_mode_entry','rtc_tournament_round'] }, referenceId: { $type: 'string' } } });

export type ILedgerEntry = InferSchemaType<typeof ledgerEntrySchema>;
export type LedgerEntryDocument = HydratedDocument<ILedgerEntry>;

export default model<LedgerEntryDocument>('LedgerEntry', ledgerEntrySchema);
