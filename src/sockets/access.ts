import type { Server, Socket } from 'socket.io';
import { verifyToken } from '../utils/jwt';
import { playerSession } from '../utils/playerSession';
import Table from '../models/Table';
import { getCardId, loadGameState, IGameState } from '../game/gameEngine';
import { snapshot } from '../game/views';
import type { Card } from '../game/deck';

export interface PlayerSocket extends Socket {
  userId?: string;
  username?: string;
  tableId?: string;
  spectatorTableId?: string;
  isSpectator?: boolean;
}

const identify = (socket: Socket) => playerSession(verifyToken(socket.handshake.auth.token));

export function authenticate(io: Server) {
  io.use(async (socket, next) => {
    try {
      const actor = await identify(socket);
      if (actor) {
        socket.data.actor = actor.id;
        return next();
      }
    } catch { /* fail closed */ }
    next(Error('Session expired'));
  });
}

async function member(socket: PlayerSocket, id: string) {
  const actor = await identify(socket);
  if (!actor || actor.id !== socket.data.actor) {
    socket.disconnect(true);
    return false;
  }
  if (!socket.rooms.has(id)) return false;
  const table = await Table.findById(id);
  if (!table) return false;
  const allowed = socket.isSpectator
    ? socket.spectatorTableId === id && table.isPromo && actor.isAdmin
    : !table.isPromo && socket.tableId === id && table.players.some(p => !p.isAI && String(p.userId) === actor.id);
  return allowed ? table : false;
}

const moves = new Set(['drawCard','discardCard','hit','spread','declare41','drop']);
export function guard(socket: PlayerSocket) {
  socket.use(async ([event, input], next) => {
    const deny = (message = 'Action unavailable.') => socket.emit('gameError', { message });
    try {
      const actor = await identify(socket);
      if (!actor || actor.id !== socket.data.actor) return socket.disconnect(true);
      if (event === 'leaveLobby') return next();
      if (!input || typeof input !== 'object' || Array.isArray(input) ||
          (input.userId !== undefined && input.userId !== actor.id)) return deny();
      Object.assign(input, { userId: actor.id, username: actor.username, avatarUrl: actor.avatarUrl });
      if (['joinLobby','leaveLobby','presenceHeartbeat'].includes(event)) return next();
      const id = input.tableId;
      if (typeof id !== 'string' || !/^[a-f0-9]{24}$/.test(id)) return deny();
      if (event === 'joinTable') {
        if (socket.data.joining || socket.tableId || socket.spectatorTableId ||
            (input.contestId != null && typeof input.contestId !== 'string')) return deny();
        socket.data.joining = true;
        return next();
      }
      if (!await member(socket, id)) return deny();
      if (event === 'requestInitialGameState') return next();
      if (socket.isSpectator) return deny();
      if (event === 'leaveTable' || event === 'requestLeaveTable') {
        const current = await loadGameState(id);
        if (current && current.revision !== input.expectedRevision) {
          socket.emit('initialGameState', snapshot(current, actor.id));
          return deny('State changed. Resync required.');
        }
        input.authority = current;
        return next();
      }
      const state = await loadGameState(id);
      const seat = state?.players.find(p => !p.isAI && p.userId === actor.id);
      if (!state || !seat) return deny();
      if (input.expectedRevision !== state.revision) {
        socket.emit('initialGameState', snapshot(state, actor.id));
        return deny('State changed. Resync required.');
      }
      if (event === 'putIn') {
        if (state.status !== 'round-end' || state.roundSettlementStatus !== 'settled' ||
            !state.roundReadyDeadline || state.roundReadyDeadline <= Date.now()) return deny();
      } else {
        if (state.status !== 'in-progress') return deny();
        if (event !== 'reorderHand' && (!moves.has(event) ||
            state.players[state.currentPlayerIndex] !== seat || Date.now() >= state.turnExpiresAt)) return deny();
      }
      const canonical = (c: Card) => {
        if (typeof c?.rank !== 'string' || typeof c.suit !== 'string') throw Error();
        const held = seat.hand.find(h => h.rank === c.rank && h.suit === c.suit);
        if (!held) throw Error();
        return held;
      };
      if (event === 'drawCard' && !['deck','discard'].includes(input.source)) return deny();
      if (event === 'hit' || event === 'discardCard') input.card = canonical(input.card);
      if (event === 'hit' && (!Number.isSafeInteger(input.targetSpreadIndex) ||
          !state.players.find(p => p.userId === input.targetPlayerId)?.spreads[input.targetSpreadIndex])) return deny();
      if (event === 'spread') {
        if (!Array.isArray(input.cards) || input.cards.length > seat.hand.length) return deny();
        input.cards = input.cards.map(canonical);
        if (new Set(input.cards.map(getCardId)).size !== input.cards.length) return deny();
      }
      if (event === 'reorderHand' && !Array.isArray(input.handOrder)) return deny();
      // Execute against exactly the version checked above, even if another worker commits now.
      input.authority = state;
      next();
    } catch { deny(); }
  });
}

export async function sendView(socket: PlayerSocket, id: string, event: string, payload: any) {
  try {
    const table = await member(socket, id);
    if (!table) return;
    const viewer = socket.isSpectator ? undefined : socket.data.actor;
    const bottom = table.players.find(p => p.seat === 0 && p.isAI);
    const project = (state: IGameState) => snapshot(state, viewer,
      table.isPromo && socket.isSpectator && bottom && state.players.length === 4 && state.players.every(p => p.isAI && table.players.some(seat => seat.isAI && String(seat.userId) === p.userId))
        ? { bottomUserId: String(bottom.userId), revealAll: !!table.promoRevealAll,
            cleanRecording: !!table.promoCleanRecording }
        : undefined);
    if (event === 'tableUpdate') {
      const { _id, name, stake, mode, isPrivate, isPromo, createdBy, hostNote, minPlayers,
        maxPlayers, currentPlayerCount, status, players } = payload.table;
      socket.emit(event, { message: payload.message,
        table: { _id, name, stake, mode, isPrivate, isPromo, createdBy, hostNote, minPlayers,
          maxPlayers, currentPlayerCount, status,
          players: players.map(({userId, seat, isAI}: any) => ({ userId, seat, isAI })) },
        gameState: payload.gameState ? project(payload.gameState) : undefined });
    } else if (event === 'walletBalanceUpdate') {
      if (viewer === payload.userId) socket.emit(event, payload);
    } else if (event === 'initialGameState' || event === 'gameStateUpdate') {
      socket.emit(event, project(payload));
    } else if (event === 'turnExpired') {
      const { type, userId, username, turn, message } = payload;
      socket.emit(event, { type, userId, username, turn, message });
    } else if (event === 'playerLeft') {
      socket.emit(event, { userId: payload.userId });
    } else if (event === 'gameError') {
      socket.emit(event, { message: 'Round settlement failed.' });
    } else if (event === 'roundResult') {
      const { mode, placements, dropperId, playerCount } = payload;
      socket.emit(event, { sessionId: id, mode, placements, dropperId, playerCount });
    }
  } catch { /* A failed lookup never falls back to a room broadcast. */ }
}

export async function publish(io: Server, id: string, event: string, payload: any) {
  const room = io.sockets.adapter.rooms.get(id);
  if (!room) return;
  await Promise.all([...room].map(key => {
    const socket = io.sockets.sockets.get(key);
    return socket && sendView(socket, id, event, payload);
  }));
}
