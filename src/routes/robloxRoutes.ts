import { Router, Request, Response } from 'express';
import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import authMiddleware from '../middleware/auth';
import User from '../models/User';
import RobloxLinkCode from '../models/RobloxLinkCode';
import { ensureWalletForUser } from '../services/walletProvisioningService';

const router = Router();
const LINK_CODE_TTL_MS = 10 * 60 * 1000;

const hashCode = (code: string) => createHash('sha256').update(code).digest('hex');

const isRobloxServerRequest = (req: Request): boolean => {
  const configuredKey = process.env.ROBLOX_SERVER_API_KEY || '';
  const suppliedKey = req.header('x-reemteam-roblox-key') || '';
  if (!configuredKey || !suppliedKey) return false;

  const expected = Buffer.from(configuredKey);
  const actual = Buffer.from(suppliedKey);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
};

const getRobloxIdentity = (body: any) => {
  const robloxUserId = typeof body?.robloxUserId === 'string'
    ? body.robloxUserId.trim()
    : String(body?.robloxUserId ?? '').trim();
  const robloxUsername = typeof body?.robloxUsername === 'string'
    ? body.robloxUsername.trim().slice(0, 64)
    : '';

  if (!/^\\d{1,20}$/.test(robloxUserId) || !robloxUsername) return null;
  return { robloxUserId, robloxUsername };
};

const publicIdentity = (user: any, created: boolean) => ({
  created,
  reemTeamUserId: user._id.toString(),
  username: user.username,
  avatarUrl: user.avatarUrl,
  role: user.role,
  robloxUserId: user.robloxUserId,
  robloxUsername: user.robloxUsername,
});

// Existing signed-in ReemTeam members generate a short-lived code on the website,
// then enter it in the Roblox experience to link the accounts.
router.post('/link/start', authMiddleware, async (req: Request, res: Response) => {
  try {
    const userId = String((req.user as any)?.id || '');
    if (!userId) return res.status(401).json({ message: 'Authentication required.' });

    const user = await User.findById(userId).select('_id robloxUserId');
    if (!user) return res.status(404).json({ message: 'ReemTeam account not found.' });
    if (user.robloxUserId) {
      return res.status(409).json({ message: 'This ReemTeam account is already linked to Roblox.' });
    }

    const code = randomBytes(5).toString('hex').toUpperCase();
    await RobloxLinkCode.deleteMany({ userId: user._id });
    await RobloxLinkCode.create({
      userId: user._id,
      codeHash: hashCode(code),
      expiresAt: new Date(Date.now() + LINK_CODE_TTL_MS),
    });

    return res.status(200).json({
      code,
      expiresInSeconds: LINK_CODE_TTL_MS / 1000,
      message: 'Enter this one-time code in the ReemTeam Roblox experience.',
    });
  } catch (error) {
    console.error('Roblox link code creation failed:', error);
    return res.status(500).json({ message: 'Unable to create a Roblox link code.' });
  }
});

// Called only by a Roblox game server. Never call this from a LocalScript/client.
router.post('/auth', async (req: Request, res: Response) => {
  if (!isRobloxServerRequest(req)) {
    return res.status(401).json({ message: 'Unauthorized Roblox server request.' });
  }

  const identity = getRobloxIdentity(req.body);
  if (!identity) {
    return res.status(400).json({ message: 'A valid Roblox UserId and username are required.' });
  }

  const { robloxUserId, robloxUsername } = identity;
  const rawLinkCode = typeof req.body?.linkCode === 'string'
    ? req.body.linkCode.trim().toUpperCase()
    : '';

  try {
    if (rawLinkCode) {
      const linkCode = await RobloxLinkCode.findOne({
        codeHash: hashCode(rawLinkCode),
        expiresAt: { $gt: new Date() },
      });

      if (!linkCode) {
        return res.status(400).json({ message: 'Link code is invalid or expired.' });
      }

      const linkedElsewhere = await User.findOne({
        robloxUserId,
        _id: { $ne: linkCode.userId },
      }).select('_id');

      if (linkedElsewhere) {
        return res.status(409).json({ message: 'This Roblox account is already connected to another ReemTeam account.' });
      }

      const user = await User.findById(linkCode.userId);
      if (!user) {
        await RobloxLinkCode.deleteOne({ _id: linkCode._id });
        return res.status(404).json({ message: 'ReemTeam account for this link code no longer exists.' });
      }

      if (user.robloxUserId && user.robloxUserId !== robloxUserId) {
        return res.status(409).json({ message: 'This ReemTeam account is already connected to a different Roblox account.' });
      }

      user.robloxUserId = robloxUserId;
      user.robloxUsername = robloxUsername;
      await user.save();
      await RobloxLinkCode.deleteOne({ _id: linkCode._id });
      await ensureWalletForUser(user._id);

      return res.status(200).json(publicIdentity(user, false));
    }

    let user = await User.findOne({ robloxUserId });
    if (user) {
      if (user.robloxUsername !== robloxUsername) {
        user.robloxUsername = robloxUsername;
        await user.save();
      }
      await ensureWalletForUser(user._id);
      return res.status(200).json(publicIdentity(user, false));
    }

    // New Roblox players get a ReemTeam identity automatically. The .invalid
    // address is an internal placeholder and cannot receive email.
    user = new User({
      username: `roblox_${robloxUserId}`,
      email: `roblox_${robloxUserId}@accounts.reemteam.invalid`,
      robloxUserId,
      robloxUsername,
      role: 'user',
    });

    await user.save();
    await ensureWalletForUser(user._id);
    return res.status(201).json(publicIdentity(user, true));
  } catch (error: any) {
    // Handles simultaneous first joins where two Roblox servers race to create
    // the same identity. The unique index makes one request the winner.
    if (error?.code === 11000) {
      const existing = await User.findOne({ robloxUserId });
      if (existing) return res.status(200).json(publicIdentity(existing, false));
    }

    console.error('Roblox account authentication failed:', error);
    return res.status(500).json({ message: 'Unable to authenticate Roblox identity.' });
  }
});

export default router;
