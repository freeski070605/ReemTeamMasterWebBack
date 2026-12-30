import { Schema, model, Types } from 'mongoose';

export interface ITransaction {
  integrityVersion?: number;
  userId: Types.ObjectId;
  type: 'Deposit' | 'Withdrawal' | 'Win' | 'Loss' | 'RtcPurchase' | 'RtcRefill' | 'RtcAnte' | 'RtcWin' | 'RtcEntry';
  amount: number;
  currency: 'USD' | 'RTC';
  status: 'Completed' | 'Pending' | 'Failed';
  date: Date;
  details?: {
    matchId?: Types.ObjectId;
    withdrawalRequestId?: Types.ObjectId;
    paymentId?: string;
    orderId?: string;
    principalCents?: number;
    feeCents?: number;
    totalCents?: number;
    bundleId?: string;
    contestId?: string;
    reason?: string;
  };
}

const transactionSchema = new Schema<ITransaction>({
  integrityVersion: { type: Number, default: 2, immutable: true },
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  type: { type: String, enum: ['Deposit', 'Withdrawal', 'Win', 'Loss', 'RtcPurchase', 'RtcRefill', 'RtcAnte', 'RtcWin', 'RtcEntry'], required: true },
  amount: { type: Number, required: true },
  currency: { type: String, enum: ['USD', 'RTC'], required: true },
  status: { type: String, enum: ['Completed', 'Pending', 'Failed'], required: true },
  date: { type: Date, default: Date.now },
  details: { type: Schema.Types.Mixed },
}, {
  timestamps: true,
});

transactionSchema.index({ 'details.paymentId': 1 }, { name: 'unique_completed_deposit_v2', unique: true, partialFilterExpression: { integrityVersion: 2, type: 'Deposit', status: 'Completed', 'details.paymentId': { $type: 'string' } } });

export default model<ITransaction>('Transaction', transactionSchema);
