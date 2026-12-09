import { Schema, model, Types, HydratedDocument, InferSchemaType } from 'mongoose';

const robloxLinkCodeSchema = new Schema({
  userId: {
    type: Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true,
  },
  codeHash: {
    type: String,
    required: true,
    unique: true,
  },
  expiresAt: {
    type: Date,
    required: true,
    index: { expires: 0 },
  },
}, { timestamps: true });

export type IRobloxLinkCode = InferSchemaType<typeof robloxLinkCodeSchema>;
export type RobloxLinkCodeDocument = HydratedDocument<IRobloxLinkCode>;

export default model<RobloxLinkCodeDocument>('RobloxLinkCode', robloxLinkCodeSchema);
