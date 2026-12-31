import { Schema, model } from 'mongoose';
import { signalTypes, growthPlayTypes, campaignTypes } from './types';

const objectId = Schema.Types.ObjectId;

const CribSchema = new Schema<any>(
  {
    cribName: { type: String, required: true, trim: true, unique: true },
    description: { type: String, default: '' },
    stakeTier: { type: String, required: true, index: true },
    theme: { type: String, default: 'classic' },
    status: { type: String, enum: ['active', 'paused', 'archived'], default: 'active', index: true },
    featured: { type: Boolean, default: false },
    growthPriority: { type: Number, default: 0 },
    eventEligible: { type: Boolean, default: true },
    visualStyle: { type: Schema.Types.Mixed, default: {} }
  },
  { timestamps: true, collection: 'integrated_hq_cribs' }
);
export const Crib = model<any>('IntegratedCrib', CribSchema);

const GameIntelligenceSignalSchema = new Schema<any>(
  {
    signalType: { type: String, enum: [...signalTypes], required: true, index: true },
    sourceType: { type: String, required: true, index: true },
    sourceId: { type: String, required: true, index: true },
    playerId: { type: objectId, ref: 'User' },
    tableId: { type: objectId, ref: 'Table' },
    cribId: { type: objectId, ref: 'Crib' },
    eventId: { type: objectId, ref: 'Event' },
    title: { type: String, required: true },
    description: { type: String, required: true },
    occurredAt: { type: Date, required: true, index: true },
    severity: { type: String, enum: ['low', 'medium', 'high', 'critical'], default: 'medium' },
    confidence: { type: Number, default: 50 },
    metadata: { type: Schema.Types.Mixed, default: {} },
    visibilitySafe: { type: Boolean, default: true },
    status: { type: String, enum: ['new', 'ranked', 'converted', 'dismissed'], default: 'new', index: true }
  },
  { timestamps: true, collection: 'integrated_hq_game_intelligence_signals' }
);
export const GameIntelligenceSignal = model<any>('IntegratedGameIntelligenceSignal', GameIntelligenceSignalSchema);

const GrowthPlaySchema = new Schema<any>(
  {
    title: { type: String, required: true },
    goal: { type: String, required: true },
    playType: { type: String, enum: [...growthPlayTypes], required: true },
    sourceSignalIds: { type: [objectId], ref: 'GameIntelligenceSignal', default: [] },
    targetUserId: { type: objectId, ref: 'User' },
    targetCribId: { type: objectId, ref: 'Crib' },
    targetTableId: { type: objectId, ref: 'Table' },
    targetEventId: { type: objectId, ref: 'Event' },
    recommendedAction: { type: String, required: true },
    recommendedChannel: { type: String, required: true },
    recommendedFormat: { type: String, required: true },
    whyItMatters: { type: String, required: true },
    whyThis: { type: Schema.Types.Mixed, required: true },
    urgency: { type: String, enum: ['low', 'medium', 'high', 'critical'], default: 'medium' },
    confidence: { type: Number, default: 50 },
    estimatedValue: { type: Number, default: 0 },
    scoreParts: { type: Schema.Types.Mixed, required: true },
    finalScore: { type: Number, default: 0, index: true },
    riskFlags: { type: [String], default: [] },
    status: { type: String, enum: ['open', 'approved', 'dismissed', 'executed', 'expired'], default: 'open', index: true },
    expiresAt: Date
  },
  { timestamps: true, collection: 'integrated_hq_growth_plays' }
);
GrowthPlaySchema.index({ sourceSignalIds: 1 }, { unique: true, partialFilterExpression: { 'sourceSignalIds.0': { $exists: true } } });
export const GrowthPlay = model<any>('IntegratedGrowthPlay', GrowthPlaySchema);

const CampaignSchema = new Schema<any>(
  {
    campaignName: { type: String, required: true },
    campaignType: { type: String, enum: [...campaignTypes], required: true },
    description: { type: String, default: '' },
    startTime: Date,
    endTime: Date,
    targetCribs: { type: [objectId], ref: 'Crib', default: [] },
    targetTables: { type: [objectId], ref: 'Table', default: [] },
    targetSegments: { type: [String], default: [] },
    priority: { type: Number, default: 0 },
    status: { type: String, enum: ['draft', 'active', 'paused', 'ended'], default: 'draft' },
    scoringBoosts: { type: Schema.Types.Mixed, default: {} }
  },
  { timestamps: true, collection: 'integrated_hq_campaigns' }
);
export const Campaign = model<any>('IntegratedCampaign', CampaignSchema);

const ContentDraftSchema = new Schema<any>(
  {
    growthPlayId: { type: objectId, ref: 'GrowthPlay' },
    title: { type: String, required: true },
    format: { type: String, required: true },
    channel: { type: String, required: true },
    caption: { type: String, default: '' },
    hook: { type: String, default: '' },
    overlayText: { type: String, default: '' },
    cta: { type: String, default: '' },
    selectedAssets: { type: [String], default: [] },
    previewUrl: String,
    status: { type: String, enum: ['draft', 'needs_review', 'approved', 'scheduled', 'published', 'archived'], default: 'draft' },
    scheduledFor: Date,
    publishedAt: Date,
    publishedDestination: String,
    publishMode: { type: String, enum: ['internal_record', 'external_adapter'], default: 'internal_record' },
    publishNotes: { type: String, default: 'Marked as published inside ReemTeamHQ. External channel adapters are not connected yet.' },
    performanceResultId: String
  },
  { timestamps: true, collection: 'integrated_hq_content_drafts' }
);
ContentDraftSchema.index({ growthPlayId: 1 }, { unique: true, sparse: true });
export const ContentDraft = model<any>('IntegratedContentDraft', ContentDraftSchema);

const ReferralSchema = new Schema<any>(
  {
    ownerUserId: { type: objectId, ref: 'User', required: true, index: true },
    code: { type: String, required: true, unique: true, trim: true, uppercase: true },
    invitedUserId: { type: objectId, ref: 'User' },
    status: { type: String, enum: ['active', 'converted', 'rewarded', 'flagged'], default: 'active', index: true },
    rewardAmount: { type: Number, default: 0 },
    abuseFlags: { type: [String], default: [] },
    metadata: { type: Schema.Types.Mixed, default: {} }
  },
  { timestamps: true, collection: 'integrated_hq_referrals' }
);
export const Referral = model<any>('IntegratedReferral', ReferralSchema);

const SupportIssueSchema = new Schema<any>(
  {
    userId: { type: objectId, ref: 'User' },
    title: { type: String, required: true },
    status: { type: String, enum: ['open', 'resolved'], default: 'open' },
    severity: { type: String, enum: ['low', 'medium', 'high'], default: 'medium' },
    notes: { type: [String], default: [] }
  },
  { timestamps: true, collection: 'integrated_hq_support_issues' }
);
export const SupportIssue = model<any>('IntegratedSupportIssue', SupportIssueSchema);

const PerformanceResultSchema = new Schema<any>(
  {
    contentDraftId: { type: objectId, ref: 'ContentDraft' },
    growthPlayId: { type: objectId, ref: 'GrowthPlay' },
    campaignId: { type: objectId, ref: 'Campaign' },
    channel: { type: String, required: true },
    format: { type: String, default: '' },
    metric: { type: String, required: true },
    value: { type: Number, required: true },
    learning: { type: String, required: true },
    metadata: { type: Schema.Types.Mixed, default: {} }
  },
  { timestamps: true, collection: 'integrated_hq_performance_results' }
);
export const PerformanceResult = model<any>('IntegratedPerformanceResult', PerformanceResultSchema);

const HQSettingSchema = new Schema<any>(
  {
    key: { type: String, required: true, unique: true, index: true },
    value: { type: Schema.Types.Mixed, default: {} },
    updatedBy: { type: String, default: '' }
  },
  { timestamps: true, collection: 'integrated_hq_hq_settings' }
);
export const HQSetting = model<any>('IntegratedHQSetting', HQSettingSchema);
