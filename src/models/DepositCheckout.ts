import { Schema, model } from 'mongoose';

const depositCheckoutSchema = new Schema({
  orderId: { type: String, required: true, unique: true, immutable: true },
  userId: { type: Schema.Types.ObjectId, required: true, immutable: true },
  principalCents: { type: Number, required: true, immutable: true },
  feeCents: { type: Number, required: true, immutable: true },
  totalCents: { type: Number, required: true, immutable: true },
  paymentId: { type: String },
}, { timestamps: true });

export default model('DepositCheckout', depositCheckoutSchema);
