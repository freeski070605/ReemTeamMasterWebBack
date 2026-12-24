import User from '../models/User';
import { ITokenPayload } from './jwt';
import { resolveUserRole, roleAtLeast } from '../constants/roles';

export async function playerSession(claims: ITokenPayload | null) {
  if (!claims?.sid) return null;
  const user = await User.findById(claims.id)
    .select('username avatarUrl role isAdmin isFrozen isBanned refreshSessions');
  if (!user || user.isBanned || user.isFrozen || !user.refreshSessions.some(session =>
    session.expiresAt.getTime() > Date.now() &&
    session.tokenHash === claims.sid
  )) return null;
  const role = resolveUserRole(user.role, !!user.isAdmin);
  return { id: String(user._id), username: user.username, avatarUrl: user.avatarUrl,
    role, isAdmin: roleAtLeast(role, 'admin') };
}
