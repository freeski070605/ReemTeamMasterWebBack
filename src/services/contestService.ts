import mongoose from 'mongoose';
import Contest, { ContestDocument } from '../models/Contest';
import LedgerEntry from '../models/LedgerEntry';
import Table from '../models/Table';
import Transaction from '../models/Transaction';
import TournamentTicket, { TournamentTicketDocument } from '../models/TournamentTicket';
import { FinancialService } from './financialService';
import { logLedgerEntry } from './ledgerService';
import { GameMode } from '../domain/gameMode';

export interface ContestPlacementInput {
  userId: string;
  rank: number;
  winType?: string;
}

export const PUBLIC_CONTEST_STATUSES = ['open', 'locked', 'in-progress', 'completed', 'cancelled'] as const;

interface CreateContestInput {
  entryFee: number;
  playerCount: number;
  platformFee?: number;
  payoutStructure?: Array<{ rank: number; amount?: number; percentage?: number }>;
  status?: AdminMutableContestStatus;
}

type ContestPayoutInput = Array<{ rank: number; amount?: number; percentage?: number }>;

export const ADMIN_MUTABLE_CONTEST_STATUSES = ['draft', 'open', 'locked', 'cancelled'] as const;
export type AdminMutableContestStatus = typeof ADMIN_MUTABLE_CONTEST_STATUSES[number];

interface RefundContestEntriesOptions {
  refundedBy?: string;
  reason?: string;
  deleteAfterRefund?: boolean;
}

const roundCurrency = (value: number): number => {
  return Math.round(value * 100) / 100;
};

const assertPositive = (value: number, field: string) => {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${field} must be a positive number.`);
  }
};

const normalizePlayerCount = (value: number): number => {
  if (!Number.isInteger(value) || value < 2 || value > 4) {
    throw new Error('playerCount must be an integer between 2 and 4.');
  }
  return value;
};

const normalizePlatformFee = (platformFee: number | undefined, totalCollected: number): number => {
  const fee = platformFee ?? 0;
  if (!Number.isFinite(fee) || fee < 0) {
    throw new Error('platformFee must be a non-negative number.');
  }
  if (fee > totalCollected) {
    throw new Error('platformFee cannot exceed total contest collection.');
  }
  return roundCurrency(fee);
};

const normalizeAdminMutableContestStatus = (
  status: unknown,
  defaultStatus: AdminMutableContestStatus
): AdminMutableContestStatus => {
  if (status === undefined || status === null || status === '') {
    return defaultStatus;
  }
  if (typeof status !== 'string' || !ADMIN_MUTABLE_CONTEST_STATUSES.includes(status as AdminMutableContestStatus)) {
    throw new Error(`status must be one of: ${ADMIN_MUTABLE_CONTEST_STATUSES.join(', ')}.`);
  }
  return status as AdminMutableContestStatus;
};

const findContest = async (contestIdOrDbId: string, session?: mongoose.ClientSession): Promise<ContestDocument | null> => {
  const byContestId = await Contest.findOne({ contestId: contestIdOrDbId }).session(session ?? null);
  if (byContestId) return byContestId;

  if (mongoose.Types.ObjectId.isValid(contestIdOrDbId)) {
    return Contest.findById(contestIdOrDbId).session(session ?? null);
  }

  return null;
};

const findTicketForUser = async (
  ticketIdOrDbId: string,
  userId: string, session?: mongoose.ClientSession
): Promise<TournamentTicketDocument | null> => {
  let ticket: TournamentTicketDocument | null = null;

  if (mongoose.Types.ObjectId.isValid(ticketIdOrDbId)) {
    ticket = await TournamentTicket.findById(ticketIdOrDbId).session(session ?? null);
  }

  if (!ticket) {
    ticket = await TournamentTicket.findOne({
      _id: ticketIdOrDbId,
      userId: new mongoose.Types.ObjectId(userId),
    }).session(session ?? null);
  }

  if (!ticket) {
    return null;
  }

  if (ticket.userId.toString() !== userId) {
    return null;
  }

  return ticket;
};

const sanitizePayoutRules = (
  payoutStructure: ContestPayoutInput | undefined,
  prizePool: number
): Array<{ rank: number; amount: number; percentage?: number }> => {
  if (!payoutStructure || payoutStructure.length === 0) {
    return [];
  }

  const normalized = payoutStructure
    .map((rule) => {
      if (!Number.isInteger(rule.rank) || rule.rank < 1) {
        throw new Error('Each payout rule rank must be an integer >= 1.');
      }
      const amount = rule.amount ?? 0;
      const percentage = rule.percentage;
      if (amount < 0) {
        throw new Error('Payout amount must be >= 0.');
      }
      if (percentage !== undefined && (percentage < 0 || percentage > 100)) {
        throw new Error('Payout percentage must be between 0 and 100.');
      }

      let resolvedAmount = amount;
      if (resolvedAmount === 0 && percentage !== undefined) {
        resolvedAmount = roundCurrency(prizePool * (percentage / 100));
      }

      return {
        rank: rule.rank,
        amount: roundCurrency(Math.max(0, resolvedAmount)),
        percentage,
      };
    })
    .sort((a, b) => a.rank - b.rank);

  const total = normalized.reduce((sum, rule) => sum + rule.amount, 0);
  if (total === 0) {
    return [];
  }

  if (total <= prizePool) {
    return normalized;
  }

  const scale = prizePool / total;
  return normalized.map((rule) => ({
    ...rule,
    amount: roundCurrency(rule.amount * scale),
  }));
};

const buildContestConfig = (input: {
  entryFee: number;
  playerCount: number;
  platformFee?: number;
  payoutStructure?: ContestPayoutInput;
}) => {
  const entryFee = roundCurrency(input.entryFee);
  assertPositive(entryFee, 'entryFee');
  const playerCount = normalizePlayerCount(input.playerCount);
  const totalCollected = roundCurrency(entryFee * playerCount);
  const platformFee = normalizePlatformFee(input.platformFee, totalCollected);
  const prizePool = roundCurrency(totalCollected - platformFee);
  const payoutStructure = sanitizePayoutRules(input.payoutStructure, prizePool);

  return {
    entryFee,
    playerCount,
    platformFee,
    prizePool,
    payoutStructure,
  };
};

const arePayoutStructuresEqual = (
  left: Array<{ rank: number; amount: number; percentage?: number }>,
  right: Array<{ rank: number; amount: number; percentage?: number }>
) => {
  if (left.length !== right.length) {
    return false;
  }

  return left.every((rule, index) => {
    const other = right[index];
    return (
      rule.rank === other.rank &&
      roundCurrency(rule.amount) === roundCurrency(other.amount) &&
      (rule.percentage ?? null) === (other.percentage ?? null)
    );
  });
};

const computePayoutMap = (
  contest: ContestDocument,
  placements: ContestPlacementInput[]
): { [userId: string]: number } => {
  const ranked = [...placements].sort((a, b) => a.rank - b.rank);
  const payoutMap: { [userId: string]: number } = {};
  const prizePool = contest.prizePool;

  if (!contest.payoutStructure || contest.payoutStructure.length === 0) {
    const winner = ranked.find((p) => p.rank === 1);
    if (winner) {
      payoutMap[winner.userId] = roundCurrency(prizePool);
    }
    return payoutMap;
  }

  const payoutRules = contest.payoutStructure
    .map((rule: any) => ({ rank: rule.rank, amount: rule.amount }))
    .filter((rule: any) => rule.amount > 0)
    .sort((a: any, b: any) => a.rank - b.rank);

  let remaining = prizePool;
  for (const rule of payoutRules) {
    const recipient = ranked.find((p) => p.rank === rule.rank);
    if (!recipient) continue;
    const amount = Math.min(remaining, roundCurrency(rule.amount));
    if (amount <= 0) continue;
    payoutMap[recipient.userId] = (payoutMap[recipient.userId] ?? 0) + amount;
    remaining = roundCurrency(remaining - amount);
  }

  if (remaining > 0) {
    const winner = ranked.find((p) => p.rank === 1);
    if (winner) {
      payoutMap[winner.userId] = roundCurrency((payoutMap[winner.userId] ?? 0) + remaining);
    }
  }

  return payoutMap;
};

export class ContestService {
  static async listContests(params?: { status?: string; mode?: GameMode }) {
    const query: Record<string, unknown> = {
      status: params?.status ?? { $in: PUBLIC_CONTEST_STATUSES },
    };
    if (params?.mode) {
      query.mode = params.mode;
    }

    return Contest.find(query).sort({ createdAt: -1 });
  }

  static async createContest(input: CreateContestInput) {
    const { entryFee, playerCount, platformFee, prizePool, payoutStructure } = buildContestConfig(input);
    const contest = new Contest({
      mode: GameMode.USD_CONTEST,
      entryFee,
      playerCount,
      prizePool,
      platformFee,
      status: normalizeAdminMutableContestStatus(input.status, 'open'),
      payoutStructure,
      participants: [],
    });

    await contest.save();
    return contest;
  }

  static async updateContest(
    contestId: string,
    input: {
      entryFee: number;
      playerCount: number;
      platformFee?: number;
      payoutStructure?: ContestPayoutInput;
      status?: AdminMutableContestStatus;
    }
  ) {
    return mongoose.connection.transaction(async (session) => {
    const contest = await findContest(contestId, session);
    if (!contest) {
      throw new Error('Contest not found.');
    }
    if (contest.status === 'in-progress' || contest.status === 'completed') {
      throw new Error(`Contest cannot be edited from status "${contest.status}".`);
    }

    const nextConfig = buildContestConfig(input);
    const nextStatus = normalizeAdminMutableContestStatus(input.status, contest.status as AdminMutableContestStatus);
    const participantCount = contest.participants.length;
    const economicsChanged =
      roundCurrency(contest.entryFee) !== nextConfig.entryFee ||
      contest.playerCount !== nextConfig.playerCount ||
      roundCurrency(contest.platformFee) !== nextConfig.platformFee ||
      roundCurrency(contest.prizePool) !== nextConfig.prizePool ||
      !arePayoutStructuresEqual(
        (contest.payoutStructure || []).map((rule: any) => ({
          rank: rule.rank,
          amount: roundCurrency(rule.amount),
          percentage: rule.percentage,
        })),
        nextConfig.payoutStructure
      );

    if (participantCount > 0 && economicsChanged) {
      throw new Error('Contest economics cannot be changed after players have joined.');
    }

    if (participantCount > 0 && nextStatus !== 'open' && nextStatus !== 'locked') {
      throw new Error('Contests with participants can only move between open and locked.');
    }

    if (participantCount >= nextConfig.playerCount && nextStatus === 'open') {
      throw new Error('Full contests cannot be reopened to open status.');
    }

    contest.entryFee = nextConfig.entryFee;
    contest.playerCount = nextConfig.playerCount;
    contest.platformFee = nextConfig.platformFee;
    contest.prizePool = nextConfig.prizePool;
    contest.payoutStructure = nextConfig.payoutStructure as any;
    contest.status = nextStatus;
    contest.startedAt = undefined;
    contest.endedAt = undefined;

    await contest.save({ session });
    return contest;
    });
  }

  static async deleteContest(contestId: string) {
    return mongoose.connection.transaction(async (session) => {
    const contest = await findContest(contestId, session);
    if (!contest) {
      throw new Error('Contest not found.');
    }
    if (contest.status === 'in-progress' || contest.status === 'completed') {
      throw new Error(`Contest cannot be deleted from status "${contest.status}".`);
    }
    if (contest.participants.length > 0) {
      throw new Error('Contest cannot be deleted after players have joined.');
    }

    await Table.updateMany(
      { activeContestId: contest.contestId },
      { $unset: { activeContestId: 1 } }, { session }
    );
    await contest.deleteOne({ session });

    return {
      contestId: contest.contestId,
    };
    });
  }

  static async refundContestEntries(contestId: string, options: RefundContestEntriesOptions = {}) {
    return mongoose.connection.transaction(async (session) => {
    const contest = await findContest(contestId, session);
    if (!contest) {
      throw new Error('Contest not found.');
    }
    if (contest.status === 'completed') {
      throw new Error('Completed contests cannot be refunded automatically.');
    }

    const entryLogs = await
      LedgerEntry.find({
        eventType: 'USD_CONTEST_ENTRY',
        referenceType: 'contest',
        referenceId: contest.contestId,
        status: 'completed',
      }).sort({ occurredAt: 1, createdAt: 1 }).session(session);
    const refundLogs = await
      LedgerEntry.find({
        eventType: 'USD_CONTEST_REFUND',
        referenceType: 'contest',
        referenceId: contest.contestId,
        status: 'completed',
      }).session(session);
    const redeemedTickets = await
      TournamentTicket.find({
        used: true,
        'metadata.redeemedContestId': contest.contestId,
      }).session(session);

    const paidEntriesByUser = new Map<string, any>();
    for (const entry of entryLogs) {
      const userId = entry.userId?.toString();
      if (userId && !paidEntriesByUser.has(userId)) {
        paidEntriesByUser.set(userId, entry);
      }
    }

    const refundedUserIds = new Set(
      refundLogs
        .map((entry) => entry.userId?.toString())
        .filter((value): value is string => !!value)
    );

    const refundableEntries = [...paidEntriesByUser.entries()].filter(
      ([userId]) => !refundedUserIds.has(userId)
    );

    const refundedUsers: Array<{ userId: string; amount: number }> = [];
    let refundedAmount = 0;

    for (const [userId, entry] of refundableEntries) {
      const amount = roundCurrency(
        typeof entry.amount === 'number' && entry.amount > 0 ? entry.amount : contest.entryFee
      );

      await FinancialService.refundContestEntry(userId, amount, contest.contestId, {
        adminUserId: options.refundedBy,
        reason: options.reason || 'Admin tournament cancellation',
        originalLedgerEntryId: entry._id.toString(),
      }, session);

      const transaction = new Transaction({
        userId: new mongoose.Types.ObjectId(userId),
        type: 'Deposit',
        amount,
        currency: 'USD',
        status: 'Completed',
        details: {
          contestId: contest.contestId,
          refundType: 'ADMIN_CONTEST_REFUND',
          adminUserId: options.refundedBy,
          reason: options.reason || 'Admin tournament cancellation',
          originalLedgerEntryId: entry._id.toString(),
        },
      });
      await transaction.save({ session });

      refundedUsers.push({ userId, amount });
      refundedAmount = roundCurrency(refundedAmount + amount);
    }

    const restoredTickets: Array<{ ticketId: string; userId: string }> = [];
    for (const ticket of redeemedTickets) {
      const previousUsedAt = ticket.usedAt ?? null;
      const nextMetadata: Record<string, unknown> = {
        ...(ticket.metadata || {}),
        previouslyRedeemedContestId:
          (ticket.metadata as Record<string, unknown> | undefined)?.redeemedContestId ?? contest.contestId,
        previouslyRedeemedAt:
          (ticket.metadata as Record<string, unknown> | undefined)?.redeemedAt ?? previousUsedAt,
        restoredFromCancelledContestId: contest.contestId,
        restoredAt: new Date(),
        restoredByAdminUserId: options.refundedBy ?? null,
      };
      delete nextMetadata.redeemedContestId;
      delete nextMetadata.redeemedAt;

      ticket.used = false;
      ticket.usedAt = undefined;
      ticket.metadata = nextMetadata;
      await ticket.save({ session });

      await logLedgerEntry({
        userId: ticket.userId,
        currency: 'RTC',
        mode: GameMode.USD_CONTEST,
        eventType: 'RTC_TICKET_ISSUED',
        direction: 'info',
        amount: 0,
        referenceType: 'contest',
        referenceId: contest.contestId,
        metadata: {
          ticketId: ticket._id.toString(),
          action: 'restore_after_cancel',
          adminUserId: options.refundedBy,
        },
      }, session);

      restoredTickets.push({
        ticketId: ticket._id.toString(),
        userId: ticket.userId.toString(),
      });
    }

    await Table.updateMany(
      { activeContestId: contest.contestId },
      { $unset: { activeContestId: 1 } }, { session }
    );

    const endedAt = new Date();
    let deleted = false;
    let persistedContest: ContestDocument | null = contest;

    if (options.deleteAfterRefund) {
      await contest.deleteOne({ session });
      deleted = true;
      persistedContest = null;
    } else {
      contest.participants = [];
      contest.status = 'cancelled';
      contest.endedAt = endedAt;
      await contest.save({ session });
      persistedContest = contest;
    }

    return {
      contestId: contest.contestId,
      deleted,
      refundedAmount,
      paidEntryCount: paidEntriesByUser.size,
      refundedEntryCount: refundedUsers.length,
      restoredTicketCount: restoredTickets.length,
      alreadyRefundedCount: refundedUserIds.size,
      contest: persistedContest,
      refundedUsers,
      restoredTickets,
    };
    });
  }

  static async joinContestWithUsd(contestId: string, userId: string) {
    return mongoose.connection.transaction(async (session) => {
    const contest = await findContest(contestId, session);
    if (!contest) {
      throw new Error('Contest not found.');
    }
    if (contest.mode !== GameMode.USD_CONTEST) {
      throw new Error('Only USD_CONTEST is currently supported by this endpoint.');
    }
    if (contest.status !== 'open') {
      throw new Error(`Contest is not joinable in status "${contest.status}".`);
    }

    const alreadyJoined = contest.participants.some((participant) => participant.toString() === userId);
    if (alreadyJoined) {
      return { contest, alreadyJoined: true };
    }

    if (contest.participants.length >= contest.playerCount) {
      throw new Error('Contest is full.');
    }

    await FinancialService.contestEntry(userId, contest.entryFee, contest.contestId, {
      joinMethod: 'usd',
    }, session);

    contest.participants.push(new mongoose.Types.ObjectId(userId));
    if (contest.participants.length >= contest.playerCount && contest.status === 'open') {
      contest.status = 'locked';
      await FinancialService.logPrizePoolLock({
        contestId: contest.contestId,
        prizePool: contest.prizePool,
        entryFee: contest.entryFee,
        platformFee: contest.platformFee,
        playerCount: contest.playerCount,
      }, session);
    }

    await contest.save({ session });
    return { contest, alreadyJoined: false };
    });
  }

  static async redeemTicketAndJoinContest(params: {
    contestId: string;
    userId: string;
    ticketId: string;
  }) {
    return mongoose.connection.transaction(async (session) => {
    const contest = await findContest(params.contestId, session);
    if (!contest) {
      throw new Error('Contest not found.');
    }
    if (contest.mode !== GameMode.USD_CONTEST) {
      throw new Error('Ticket redemption only supports USD contests.');
    }
    if (contest.status !== 'open') {
      throw new Error(`Contest is not joinable in status "${contest.status}".`);
    }
    if (contest.participants.length >= contest.playerCount) {
      throw new Error('Contest is full.');
    }

    const ticket = await findTicketForUser(params.ticketId, params.userId, session);
    if (!ticket) {
      throw new Error('Ticket not found for user.');
    }
    if (ticket.used) {
      throw new Error('Ticket has already been used.');
    }
    if (ticket.targetMode !== GameMode.USD_CONTEST) {
      throw new Error('Ticket is not valid for USD contest mode.');
    }
    if (ticket.expiresAt.getTime() < Date.now()) {
      throw new Error('Ticket has expired.');
    }

    const alreadyJoined = contest.participants.some((participant) => participant.toString() === params.userId);
    if (alreadyJoined) throw new Error("Participant already registered.");
    if (!alreadyJoined) {
      contest.participants.push(new mongoose.Types.ObjectId(params.userId));
    }

    ticket.used = true;
    ticket.usedAt = new Date();
    ticket.metadata = {
      ...(ticket.metadata || {}),
      redeemedContestId: contest.contestId,
      redeemedAt: ticket.usedAt,
    };

    if (contest.participants.length >= contest.playerCount && contest.status === 'open') {
      contest.status = 'locked';
      await FinancialService.logPrizePoolLock({
        contestId: contest.contestId,
        prizePool: contest.prizePool,
        entryFee: contest.entryFee,
        platformFee: contest.platformFee,
        playerCount: contest.playerCount,
      }, session);
    }

    await contest.save({ session });
    await ticket.save({ session });

    await logLedgerEntry({
      userId: params.userId,
      currency: 'RTC',
      mode: GameMode.USD_CONTEST,
      eventType: 'RTC_TICKET_REDEEMED',
      direction: 'info',
      amount: 0,
      referenceType: 'contest',
      referenceId: contest.contestId,
      metadata: {
        ticketId: ticket._id.toString(),
      },
    }, session);

    return { contest, ticket };
    });
  }

  static async startContest(contestId: string) {
    return mongoose.connection.transaction(async (session) => {
    const contest = await findContest(contestId, session);
    if (!contest) {
      throw new Error('Contest not found.');
    }
    if (contest.status !== 'locked' && contest.status !== 'open') {
      throw new Error(`Contest cannot be started from status "${contest.status}".`);
    }
    if (contest.participants.length !== contest.playerCount) {
      throw new Error(`Contest requires exactly ${contest.playerCount} participants to start.`);
    }

    if (contest.status === 'open') {
      contest.status = 'locked';
      await FinancialService.logPrizePoolLock({
        contestId: contest.contestId,
        prizePool: contest.prizePool,
        entryFee: contest.entryFee,
        platformFee: contest.platformFee,
        playerCount: contest.playerCount,
      }, session);
    }

    contest.status = 'in-progress';
    contest.startedAt = new Date();
    await contest.save({ session });
    return contest;
    });
  }

  static async completeContest(params: {
    contestId: string;
    placements: ContestPlacementInput[];
  }) {
    return mongoose.connection.transaction(async (session) => {
    const contest = await findContest(params.contestId, session);
    if (!contest) {
      throw new Error('Contest not found.');
    }
    if (contest.status !== 'in-progress' && contest.status !== 'locked' && contest.status !== 'completed') {
      throw new Error(`Contest cannot be completed from status "${contest.status}".`);
    }

    const participantIds = new Set(contest.participants.map((id) => id.toString()));
    if (participantIds.size !== contest.playerCount) {
      throw new Error('Contest does not have a full participant set.');
    }

    const placements = [...params.placements]
      .filter((placement) => participantIds.has(placement.userId))
      .sort((a, b) => a.rank - b.rank);

    if (placements.length !== participantIds.size || new Set(placements.map(p => p.userId)).size !== participantIds.size || placements.some((p,i) => p.rank !== i+1)) {
      throw new Error('No valid placements were provided for contest completion.');
    }

    const payoutMap = computePayoutMap(contest, placements);
    if (contest.status === "completed") {
      const previous = await LedgerEntry.find({eventType:"USD_PAYOUT_CREDIT", referenceType:"contest", referenceId:contest.contestId}).session(session);
      if (JSON.stringify(Object.entries(payoutMap).sort()) !== JSON.stringify(previous.map(p=>[String(p.userId),p.amount]).sort())) throw new Error("Completed contest payout conflict.");
      return {contest,payoutMap,placements};
    }
    const payoutEntries = Object.entries(payoutMap).filter(([, amount]) => amount > 0);
    for (const [userId, amount] of payoutEntries) {
      await FinancialService.payoutCredit(userId, amount, contest.contestId, {
        placements,
      }, session);
    }

    contest.status = 'completed';
    contest.endedAt = new Date();
    await contest.save({ session });

    return {
      contest,
      payoutMap,
      placements,
    };
    });
  }

  static async getUserTickets(userId: string, options?: { includeUsed?: boolean }) {
    const query: Record<string, unknown> = {
      userId: new mongoose.Types.ObjectId(userId),
    };
    if (!options?.includeUsed) {
      query.used = false;
    }
    return TournamentTicket.find(query).sort({ expiresAt: 1, createdAt: -1 });
  }
}
