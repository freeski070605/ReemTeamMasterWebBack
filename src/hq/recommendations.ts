import { explainGrowthPlay, scoreGrowthPlay } from './scoring';
import { CampaignType, GrowthPlayType, SignalType } from './types';
import { Campaign, GameIntelligenceSignal, GrowthPlay, ContentDraft } from './models';

export const createGrowthPlayFromSignal = async (signalId: string, input: Partial<{ playType: GrowthPlayType; activeCampaign: CampaignType }>) => {
  const signal = await GameIntelligenceSignal.findById(signalId);
  if (!signal) throw new Error('Signal not found');
  const duplicate = await GrowthPlay.findOne({ sourceSignalIds: signal._id }).lean();
  if (duplicate) {
    await GameIntelligenceSignal.updateOne({ _id: signal._id }, { $set: { status: 'converted' } });
    return duplicate;
  }
  const similarCount = await GrowthPlay.countDocuments({
    playType: input.playType ?? inferPlayType(signal.signalType as SignalType),
    createdAt: { $gte: new Date(Date.now() - 24 * 60 * 60 * 1000) }
  });
  const activeCampaign = input.activeCampaign ?? (await Campaign.findOne({ status: 'active' }).sort({ priority: -1 }))?.campaignType;
  const playType = input.playType ?? inferPlayType(signal.signalType as SignalType);
  const score = scoreGrowthPlay({
    playType,
    signalTypes: [signal.signalType as SignalType],
    confidence: signal.confidence,
    occurredAt: signal.occurredAt,
    visibilitySafe: signal.visibilitySafe,
    activeCampaign: activeCampaign as CampaignType | undefined,
    recentSimilarCount: similarCount,
    hasRiskFlags: signal.signalType === 'suspicious_activity_detected'
  });
  const recommendedAction = recommendedActionFor(playType);
  const whyThis = explainGrowthPlay({
    signalTitles: [signal.title],
    scoreParts: score.scoreParts,
    activeCampaign: activeCampaign as CampaignType | undefined,
    recommendedAction,
    visibilitySafe: signal.visibilitySafe,
    riskFlags: signal.signalType === 'suspicious_activity_detected' ? ['suspicious_activity'] : []
  });
  const play = await GrowthPlay.create({
    title: signal.title,
    goal: goalFor(playType),
    playType,
    sourceSignalIds: [signal._id],
    targetUserId: signal.playerId,
    targetCribId: signal.cribId,
    targetTableId: signal.tableId,
    targetEventId: signal.eventId,
    recommendedAction,
    recommendedChannel: playType === 'risk_review' ? 'Support' : 'Content Studio',
    recommendedFormat: playType === 'risk_review' ? 'Admin alert' : 'IG Story',
    whyItMatters: signal.description,
    whyThis,
    urgency: score.urgency,
    confidence: signal.confidence,
    estimatedValue: score.finalScore * 10,
    scoreParts: score.scoreParts,
    finalScore: score.finalScore,
    riskFlags: signal.signalType === 'suspicious_activity_detected' ? ['suspicious_activity'] : [],
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000)
  });
  signal.status = 'converted';
  await signal.save();
  return play;
};

export const generateGrowthPlaysFromSignals = async () => {
  const signals = await GameIntelligenceSignal.find({ status: { $in: ['new', 'ranked'] } }).sort({ occurredAt: -1 }).limit(50);
  const created = [];
  for (const signal of signals) {
    created.push(await createGrowthPlayFromSignal(String(signal._id), {}));
  }
  return created;
};

export const buildContentDraft = async (growthPlayId: string) => {
  const play = await GrowthPlay.findById(growthPlayId);
  if (!play) throw new Error('Growth Play not found');
  const draft = await ContentDraft.findOneAndUpdate({ growthPlayId: play._id }, { $setOnInsert: {
    growthPlayId: play._id,
    title: play.title,
    format: play.recommendedFormat,
    channel: play.recommendedChannel,
    hook: play.title,
    caption: `${play.whyItMatters} ${play.recommendedAction}`,
    overlayText: play.title,
    cta: 'Join the action',
    status: 'needs_review'
  } }, { upsert: true, new: true, runValidators: true });
  play.status = 'approved';
  await play.save();
  return draft;
};

const inferPlayType = (signalType: SignalType): GrowthPlayType => {
  if (signalType === 'crib_heating_up_detected') return 'crib_promo';
  if (signalType === 'hot_table_detected' || signalType === 'dead_table_detected') return 'table_fill';
  if (signalType === 'referral_momentum_detected') return 'referral_push';
  if (signalType === 'inactive_player_segment_detected') return 'player_reactivation';
  if (signalType === 'suspicious_activity_detected') return 'risk_review';
  if (signalType === 'leaderboard_jump_detected') return 'leaderboard_story';
  return 'gameplay_highlight';
};

const recommendedActionFor = (playType: GrowthPlayType) =>
  ({
    gameplay_highlight: 'Create a highlight and feature it in the lobby.',
    crib_promo: 'Promote the crib and raise its lobby priority.',
    table_fill: 'Feature the table and send an in-app nudge.',
    event_promo: 'Boost the event and schedule a reminder.',
    leaderboard_story: 'Feature the leaderboard movement.',
    referral_push: 'Push the referral reward today.',
    player_reactivation: 'Send a reactivation message to the segment.',
    new_player_activation: 'Guide new players toward a low-stake table.',
    vip_highlight: 'Feature the VIP if content-safe.',
    support_alert: 'Alert support and link the issue to the player profile.',
    admin_alert: 'Notify operators for review.',
    content_recommendation: 'Build a Content Studio draft.',
    risk_review: 'Review suspicious behavior before public action.'
  })[playType];

const goalFor = (playType: GrowthPlayType) =>
  ({
    gameplay_highlight: 'Turn gameplay heat into table joins.',
    crib_promo: 'Drive players into the right crib.',
    table_fill: 'Fill a table that needs momentum.',
    event_promo: 'Increase event participation.',
    leaderboard_story: 'Create competition and social proof.',
    referral_push: 'Increase referral conversions.',
    player_reactivation: 'Bring inactive players back.',
    new_player_activation: 'Help new players reach their first good session.',
    vip_highlight: 'Reward and retain high-value players.',
    support_alert: 'Protect player trust.',
    admin_alert: 'Keep operators ahead of risk.',
    content_recommendation: 'Create a useful promotional asset.',
    risk_review: 'Protect ReemTeam before amplifying activity.'
  })[playType];
