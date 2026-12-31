import { Router } from 'express';
import { Schema, model } from 'mongoose';
import { Types } from 'mongoose';
import auth from '../middleware/auth';
import { auditLogger } from '../middleware/auditLogger';
import User from '../models/User';
import { hqError } from './errors';

const statuses = ['draft','scheduled','registration_open','live','paused','completed','canceled'];
const positiveInteger = { type: Number, min: 1, max: 1000000000, validate: Number.isSafeInteger, required: true };
const schema = new Schema<any>({
  id: { type: String, unique: true, required: true },
  name: { type: String, trim: true, required: true, maxlength: 160 },
  slug: { type: String, unique: true, required: true, match: /^[a-z0-9-]{1,64}$/ },
  inviteCode: { type: String, unique: true, required: true, match: /^[A-Z0-9-]{3,64}$/ },
  eventType: { type: String, required: true, enum: ['quick_smoke','friday_night_reem','crown_room','custom'] },
  status: { type: String, enum: statuses, required: true }, cribName: { type: String, required: true },
  isPublic: {type: Boolean, required: true}, isPrivate: Boolean, handLimit: positiveInteger,
  startingStackRtc: positiveInteger, stakeRtc: positiveInteger, maxPlayers: positiveInteger, maxTables: positiveInteger,
  startTime: Date, registrationOpenAt: Date, registrationCloseAt: Date,
  prizeLabel: String, rewardText: String, winnerBadgeLabel: String, crownDurationText: String, tagline: String,
  winnerRule: { type: String, default: 'net_rtc_profit' },
  tiebreakers: { type: [String], default: ['most_hands_won','most_reems','lowest_final_hand_score','sudden_death_or_shared_crown'] },
  createdBy: String, adminId: String, registeredPlayers: [Schema.Types.Mixed], sessions: [Schema.Types.Mixed], receipts: [Schema.Types.Mixed],
}, { timestamps: true, id: false, collection: 'integrated_hq_rtc_events' });
export const RtcEvent = model<any>('IntegratedRtcEvent', schema);
export const adminEvents = Router();
export const publicEvents = Router();

const editable = ['name','slug','inviteCode','eventType','status','cribName','isPublic','handLimit','startingStackRtc',
  'stakeRtc','maxPlayers','maxTables','startTime','registrationOpenAt','registrationCloseAt','prizeLabel','rewardText',
  'winnerBadgeLabel','crownDurationText','tagline'];
const optionalDateFields = ['startTime','registrationOpenAt','registrationCloseAt'] as const;
const normalizeEventDates = (data: Record<string, any>) => {
  for (const field of optionalDateFields) {
    const value = data[field];
    if (value === undefined || value === null || value === '') {
      data[field] = undefined;
      continue;
    }

    if (typeof value !== 'string') {
      throw Object.assign(new Error(`${field} must be a valid date.`), { status: 400 });
    }
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      throw Object.assign(new Error(`${field} must be a valid date.`), { status: 400 });
    }
    data[field] = date;
  }

  if (data.registrationOpenAt && data.registrationCloseAt
    && data.registrationCloseAt < data.registrationOpenAt) {
    throw Object.assign(new Error('Registration close must be after registration opens.'), { status: 400 });
  }
  return data;
};
const respondEventError = (res: import('express').Response, error: any, operation: string) => {
  if (error?.code === 11000) {
    const field = Object.keys(error.keyPattern ?? error.keyValue ?? {})[0];
    const label = field === 'inviteCode' ? 'Invite code' : field === 'slug' ? 'Invite slug' : 'Event identifier';
    return res.status(409).json({ message: `${label} is already in use.` });
  }
  if (error?.status === 400) return res.status(400).json({ message: error.message });
  if (error?.name === 'ValidationError') {
    const message = Object.values(error.errors ?? {}).map((item: any) => item.message).join(' ');
    return res.status(400).json({ message: message || 'Invalid event data.' });
  }
  if (error?.name === 'CastError') {
    return res.status(400).json({ message: `${error.path} has an invalid value.` });
  }

  console.error(`RTC event ${operation} failed:`, error);
  return res.status(500).json({ message: `Unable to ${operation} RTC event. Try again.` });
};
const publicLookup = (key: string) => ({ status: { $ne: 'draft' }, $or: [{ isPublic: true, slug: key }, { inviteCode: key }] });
adminEvents.get('/', async (_req,res) => res.json(await RtcEvent.find().sort({ createdAt: -1 }).lean()));
adminEvents.get('/:id', async (req,res) => {
  const event = await RtcEvent.findOne({ id: req.params.id }).lean();
  if (!event) return res.sendStatus(404);
  res.json(event);
});
adminEvents.post('/', auditLogger({ action: 'rtc.create', targetType: 'rtc_event' }), async (req,res) => {
  try {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      return res.status(400).json({ message: 'Event data must be an object.' });
    }
    const data = normalizeEventDates(Object.fromEntries(editable.map(key => [key,req.body?.[key]])));
    const id = new Types.ObjectId().toString();
    const event = await RtcEvent.create({ ...data, _id: id, id, isPrivate: !data.isPublic, createdBy: req.authUser!.id, adminId: req.authUser!.id });
    res.locals.auditTargetId = id;
    return res.status(201).json(event);
  } catch (error) {
    return respondEventError(res, error, 'create');
  }
});
adminEvents.patch('/:id', auditLogger({ action: 'rtc.update', targetType: 'rtc_event' }), async (req,res) => {
  try {
    const event = await RtcEvent.findOne({ id: req.params.id });
    if (!event) return res.sendStatus(404);
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      return res.status(400).json({ message: 'Event data must be an object.' });
    }
    if (event.updatedAt.toISOString() !== req.body.updatedAt) return res.status(409).json({message: 'Event changed. Refresh before editing.'});
    const data = normalizeEventDates(Object.fromEntries(optionalDateFields
      .filter(field => field in req.body)
      .map(field => [field, req.body[field]])));
    for (const key of editable) if (key in req.body) event.set(key,data[key] === undefined && optionalDateFields.includes(key as typeof optionalDateFields[number]) ? undefined : req.body[key]);
    event.isPrivate = !event.isPublic;
    if (event.registrationOpenAt && event.registrationCloseAt && event.registrationCloseAt < event.registrationOpenAt) {
      return res.status(400).json({ message: 'Registration close must be after registration opens.' });
    }
    if (event.registeredPlayers.length && (event.isModified('startingStackRtc') || event.registeredPlayers.length > event.maxPlayers * event.maxTables)) {
      return res.status(409).json({message: 'Registered players require the existing stack and enough seats.'});
    }
    await event.validate();
    event.$where = { updatedAt: event.updatedAt };
    await event.save();
    return res.json(event);
  } catch (error) {
    return respondEventError(res, error, 'update');
  }
});
publicEvents.get('/', async (_req,res) => {
  res.json(await RtcEvent.find({ isPublic: true, status: { $in: ['scheduled','registration_open'] },
    $or: [{startTime: null},{startTime: {$gte: new Date()}}] })
    .select('id name eventType slug status startTime cribName handLimit isPublic isPrivate tagline').sort({startTime:1}).lean());
});
publicEvents.get('/:key', async (req,res) => {
  const event = await RtcEvent.findOne(publicLookup(req.params.key)).select('-adminId -createdBy -__v').lean();
  if (!event) return res.sendStatus(404);
  res.json(event);
});
publicEvents.post('/:key/register', auth, async (req,res) => {
  const user = await User.findById(req.user!.id).select('username isBanned isFrozen');
  if (!user || user.isBanned || user.isFrozen) return res.sendStatus(403);
  const lookup = publicLookup(String(req.params.key));
  const event = await RtcEvent.findOne(lookup);
  if (!event) return res.sendStatus(404);
  const playerId = String(user._id);
  const now = new Date();
  if (event.registeredPlayers.some((p: any) => p.playerId === playerId)) return res.json(event);
  const updated = await RtcEvent.findOneAndUpdate({ ...lookup, _id: event._id, startingStackRtc: event.startingStackRtc,
    status: { $in: ['registration_open','live'] }, 'registeredPlayers.playerId': { $ne: playerId },
    $and: [{ $or: [{registrationOpenAt: null},{registrationOpenAt: {$lte: now}}] },
      { $or: [{registrationCloseAt: null},{registrationCloseAt: {$gte: now}}] }],
    $expr: { $lt: [{ $size: '$registeredPlayers' }, { $multiply: ['$maxPlayers','$maxTables'] }] }
  }, { $push: { registeredPlayers: { playerId, playerName: user.username, startingStackRtc: event.startingStackRtc,
    currentStackRtc: event.startingStackRtc, netRtc: 0, handsWon: 0, reems: 0, successfulDrops: 0, failedDrops: 0, biggestPayoutRtc: 0 } } }, {new:true});
  if (!updated) {
    const existing = await RtcEvent.findOne({ ...lookup, _id: event._id, 'registeredPlayers.playerId': playerId });
    if (existing) return res.json(existing);
    return res.status(409).json({message:'Registration is closed or the event is full.'});
  }
  res.json(updated);
});
adminEvents.use(hqError);
publicEvents.use(hqError);
