import { Router } from 'express';
import mongoose, { Model } from 'mongoose';
import { auditLogger } from '../middleware/auditLogger';
import { redisClient } from '../config/redis';
import User from '../models/User';
import Table from '../models/Table';
import Match from '../models/Match';
import { Campaign, ContentDraft, Crib, GameIntelligenceSignal, GrowthPlay, HQSetting, PerformanceResult, Referral, SupportIssue } from './models';
import { generateGrowthPlaysFromSignals, buildContentDraft } from './recommendations';

import { hqError } from './errors';
import { RtcEvent } from './rtcEvents';

const router = Router();
const resources: Record<string, { model: Model<any>; fields: string[] }> = {
  cribs: { model: Crib, fields: ['cribName','description','stakeTier','theme','status','featured','growthPriority','eventEligible'] },
  campaigns: { model: Campaign, fields: ['campaignName','campaignType','description','status','priority','startTime','endTime','targetCribs','targetTables','targetSegments'] },
  signals: { model: GameIntelligenceSignal, fields: ['title','description','signalType','sourceType','sourceId','occurredAt','severity','confidence','visibilitySafe','playerId','tableId','cribId','eventId'] },
  plays: { model: GrowthPlay, fields: ['status','recommendedAction','urgency'] },
  drafts: { model: ContentDraft, fields: ['title','channel','format','status','growthPlayId','hook','caption','overlayText','cta','scheduledFor','publishedDestination','previewUrl','selectedAssets'] },
  performance: { model: PerformanceResult, fields: ['learning','channel','format','metric','value','contentDraftId','growthPlayId','campaignId'] },
  referrals: { model: Referral, fields: ['code','ownerUserId','invitedUserId','status','rewardAmount','abuseFlags'] },
  support: { model: SupportIssue, fields: ['title','userId','severity','status','notes'] },
  settings: { model: HQSetting, fields: ['key','value'] },
};

router.get('/health', async (_req, res) => {
  await mongoose.connection.db!.command({ ping: 1 });
  res.json([{ component: 'API', status: 'Healthy' }, { component: 'MongoDB', status: 'Healthy' },
    { component: 'Redis', status: redisClient.isReady ? 'Ready' : 'Disconnected' }]);
});

router.get('/players/:id/stats', async (req, res) => {
  const id = new mongoose.Types.ObjectId(req.params.id);
  const user = await User.findById(id).select('tags adminNotes riskFlags contentSafe').lean();
  if (!user) return res.sendStatus(404);
  const base = { 'players.userId': id, status: 'completed' };
  const [played, wins, reems] = await Promise.all([Match.countDocuments(base),
    Match.countDocuments({ ...base, winner: id }), Match.countDocuments({ ...base, winner: id, winType: 'REEM' })]);
  res.json({ played, wins, reems, ...user });
});
router.patch('/players/:id/crm', auditLogger({action:'hq.player.crm', targetType:'user'}), async (req,res) => {
  const {note, tags, contentSafe} = req.body;
  if ((note !== undefined && (typeof note !== 'string' || !note.trim() || note.length > 500)) ||
      (tags !== undefined && (!Array.isArray(tags) || tags.length > 40 || tags.some(t => typeof t !== 'string' || t.length > 64))) ||
      (contentSafe !== undefined && typeof contentSafe !== 'boolean')) return res.sendStatus(400);
  const update: Record<string,unknown> = {};
  if (note) update.$push = {adminNotes: '[' + new Date().toISOString() + '][' + req.authUser!.username + '] ' + note.trim()};
  if (tags || contentSafe !== undefined) update.$set = { ...(tags ? {tags} : {}), ...(contentSafe !== undefined ? {contentSafe} : {}) };
  if (!Object.keys(update).length) return res.sendStatus(400);
  if (!await User.findByIdAndUpdate(req.params.id,update)) return res.sendStatus(404);
  res.sendStatus(204);
});

router.get('/summary', async (_req,res) => {
  const [plays, openSupport, activeCampaigns, events] = await Promise.all([
    GrowthPlay.find({status:'open'}).sort({finalScore:-1}).limit(5).select('title recommendedAction finalScore urgency').lean(),
    SupportIssue.countDocuments({status:'open'}), Campaign.countDocuments({status:'active'}), RtcEvent.countDocuments({status:'live'})]);
  res.json({plays, openSupport, activeCampaigns, events});
});

router.post('/signals/run', auditLogger({ action: 'hq.intelligence.run', targetType: 'signals' }), async (_req,res) => {
  const plays = await generateGrowthPlaysFromSignals();
  res.locals.auditAfterState = { playIds: plays.map(play => play._id) };
  res.json({ count: plays.length });
});
router.post('/plays/:id/draft', auditLogger({ action: 'hq.content.build', targetType: 'plays' }), async (req,res) => {
  if (!await GrowthPlay.exists({ _id: req.params.id })) return res.sendStatus(404);
  res.json(await buildContentDraft(String(req.params.id)));
});

const references: Record<string, Model<any>> = {
  userId: User, playerId: User, ownerUserId: User, invitedUserId: User, tableId: Table, targetTables: Table,
  eventId: RtcEvent, targetCribs: Crib, cribId: Crib, growthPlayId: GrowthPlay, contentDraftId: ContentDraft, campaignId: Campaign,
};

// Explicit resource registrations keep operational collections and privilege fields out of this editor.
for (const [name, {model, fields}] of Object.entries(resources)) {
  const path = '/' + name;
  router.get(path, async (_req,res) => {
    const rows = await model.find().sort(name === 'plays' ? { finalScore: -1 } : { createdAt: -1 }).lean();
    const form = fields.map(key => {
      const field = model.schema.path(key) as any;
      return { key, type: field.instance, options: field.enumValues, required: !!field.isRequired,
        defaultValue: typeof field.defaultValue === 'function' ? undefined : field.defaultValue };
    });
    res.json({ rows, form });
  });
  for (const create of [true,false]) {
    if (create && name === 'plays') continue;
    router[create ? 'post' : 'patch'](create ? path : path + '/:id',
      auditLogger({ action: 'hq.' + name + (create ? '.create' : '.update'), targetType: name }), async (req,res) => {
        const body = req.body;
        if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(k => !fields.includes(k))) {
          return res.status(400).json({ message: 'Unexpected record fields.' });
        }
        for (const [key, value] of Object.entries(body)) {
          const reference = references[key];
          if (!reference || value == null) continue;
          const ids = Array.isArray(value) ? value : [value];
          for (const id of ids) {
            if (!mongoose.isObjectIdOrHexString(id) || !await reference.exists({ _id: String(id) })) {
              return res.status(400).json({ message: 'Unknown reference for ' + key });
            }
          }
        }
        if (name === 'settings') body.updatedBy = req.authUser!.id;
        if (name === 'drafts' && body.status === 'published') {
          body.publishMode = 'internal_record';
          body.publishedAt = new Date();
        }
        const row = create ? await model.create(body) : await model.findByIdAndUpdate(req.params.id, { $set: body }, { new: true, runValidators: true });
        if (!row) return res.sendStatus(404);
        res.locals.auditTargetId = row._id;
        res.locals.auditAfterState = { fields: Object.keys(body) };
        res.status(create ? 201 : 200).json(row);
      });
  }
}

router.use(hqError);
export default router;
