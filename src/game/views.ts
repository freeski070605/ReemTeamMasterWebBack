import type { IGameState } from './gameEngine';
import type { Card } from './deck';

const card = ({ rank, suit, value }: Card) => ({ rank, suit, value });

function publicSeat(p: IGameState['players'][number]) {
  return {
    userId: p.userId, username: p.username, avatarUrl: p.avatarUrl, isAI: p.isAI,
    handCount: p.hand.length, spreads: p.spreads.map(group => group.map(card)),
    isHitLocked: p.isHitLocked, hitLockCounter: p.hitLockCounter,
    lastHitAppliedOnTurn: p.lastHitAppliedOnTurn, hasDrawnThisTurn: p.hasDrawnThisTurn,
    hasDiscardedThisTurn: p.hasDiscardedThisTurn, hasTakenActionThisTurn: p.hasTakenActionThisTurn,
    hasDrawnAnyCard: p.hasDrawnAnyCard, currentBuyIn: p.currentBuyIn,
  };
}

export function observeAI(s: IGameState, actor: string) {
  return {
    turn: s.turn, currentPlayerIndex: s.currentPlayerIndex, discardPile: s.discardPile.map(card),
    players: s.players.map(p => {
      const own = p.isAI && p.userId === actor;
      return { ...publicSeat(p), hand: own ? p.hand.map(card) : [],
        startingHandValue: own ? p.startingHandValue : undefined,
        restrictedDiscardCard: own ? p.restrictedDiscardCard : undefined };
    })
  };
}

type PromoView = { bottomUserId: string; revealAll: boolean; cleanRecording: boolean };

export function snapshot(s: IGameState, actor?: string, promo?: PromoView) {
  const ended = s.status === 'round-end' || s.status === 'game-end';
  const a = s.lastAction;
  const data = a?.payload ?? {};
  return {
    tableId: s.tableId, roundId: s.roundId, revision: s.revision ?? 0, mode: s.mode, contestId: s.contestId,
    ...(promo ? { promo } : {}),
    status: s.status, currentDealerIndex: s.currentDealerIndex, currentPlayerIndex: s.currentPlayerIndex,
    turn: s.turn, turnStartTime: s.turnStartTime, turnDurationMs: s.turnDurationMs,
    turnExpiresAt: s.turnExpiresAt, deckCount: s.deck.length, discardPile: s.discardPile.map(card),
    pot: s.pot, baseStake: s.baseStake, roundWins: s.roundWins, lockedAntes: s.lockedAntes,
    lastAction: a && { type: a.type, timestamp: a.timestamp, payload: {
      userId: data.userId, hittingPlayerId: data.hittingPlayerId, targetPlayerId: data.targetPlayerId,
      source: data.source, caught: data.caught, winnerId: data.winnerId,
      card: a.type === 'discardCard' && data.card ? card(data.card) : undefined
    }},
    players: s.players.map(p => ({
      ...publicSeat(p),
      ...(actor === p.userId && !p.isAI ? { hand: p.hand.map(card), handOrder: p.handOrder,
        handOrderCustomized: p.handOrderCustomized, restrictedDiscardCard: p.restrictedDiscardCard,
        startingHandValue: p.startingHandValue } : {}),
      ...((promo ? p.isAI && (promo.revealAll || p.userId === promo.bottomUserId)
        : ended && p.userId === s.roundWinnerId) ? { hand: p.hand.map(card) } : {})
    })),
    ...(ended ? {
      roundEndedBy: s.roundEndedBy, roundWinnerId: s.roundWinnerId, roundLoserId: s.roundLoserId,
      dropperId: s.dropperId, caughtDroppingPlayerId: s.caughtDroppingPlayerId,
      handScores: s.handScores, payouts: s.payouts,
      placements: s.placements?.map(({ userId, rank, winType }) => ({ userId, rank, winType })),
      roundSettlementStatus: s.roundSettlementStatus, roundReadyPlayerIds: s.roundReadyPlayerIds,
      roundReadyDeadline: s.roundReadyDeadline
    } : {})
  };
}
