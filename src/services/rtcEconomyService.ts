import mongoose from 'mongoose';
import LedgerEntry from '../models/LedgerEntry';
import {
  PAYOUT_AUTO_WIN_MULTIPLIER,
  PAYOUT_SUCCESSFUL_DROP,
  RTC_DAILY_MINIMUM,
  RTC_PURCHASE_BUNDLES,
  RTC_REFILL_INTERVAL_MS,
  RtcPurchaseBundle,
} from '../config/economy';
import { GameMode } from '../domain/gameMode';
import { IEngineRoundResult } from '../game/gameEngine';
import { WalletDocument } from '../models/Wallet';
import { logLedgerEntry } from './ledgerService';
import { ensureWalletForUser } from './walletProvisioningService';
import { TransactionService } from './transactionService';

interface RtcReference {
  referenceType?: string;
  referenceId?: string;
  metadata?: Record<string, unknown>;
}

const assertPositiveAmount = (amount: number, fieldName: string = 'amount') => {
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error(`${fieldName} must be a positive number.`);
  }
};

const getWalletByUserId = async (userId: string, session?: mongoose.ClientSession): Promise<WalletDocument> => {
  return ensureWalletForUser(userId, session);
};

const getRtcBundle = (bundleId: string): RtcPurchaseBundle => {
  const bundle = RTC_PURCHASE_BUNDLES.find((item) => item.id === bundleId);
  if (!bundle) {
    throw new Error(`Unknown RTC bundle: ${bundleId}.`);
  }

  return bundle;
};

const assertRtcMode = (mode: GameMode) => {
  if (mode === GameMode.USD_CONTEST || mode === GameMode.PRIVATE_USD_TABLE) {
    throw new Error('RTC economy operations are not allowed in USD table modes.');
  }
};

export class RtcEconomyService {
  static async calculateAndDistributePayouts(result: IEngineRoundResult, stake: number) {
    const winner = result.placements.find(p => p.rank === 1);
    if (!winner) return;

    let payoutAmount = 0;

    switch (winner.winType) {
        case 'REGULAR': // Successful Drop
            if (result.playerCount === 4) {
                payoutAmount = stake * PAYOUT_SUCCESSFUL_DROP['4_PLAYERS'];
            } else if (result.playerCount === 3) {
                payoutAmount = stake * PAYOUT_SUCCESSFUL_DROP['3_PLAYERS'];
            }
            // Handle other player counts if necessary
            break;

        case 'CAUGHT_DROP':
            const dropperId = result.dropperId;
            const otherPlayers = result.placements.filter(p => p.userId !== winner.userId && p.userId !== dropperId);
            const dropperStake = stake * 2;
            const otherPlayersStake = otherPlayers.length * stake;
            payoutAmount = dropperStake + otherPlayersStake;
            break;

        case 'AUTO_TRIPLE': // 41 and 11 and Under
              if (result.playerCount === 4) {
                payoutAmount = stake * PAYOUT_AUTO_WIN_MULTIPLIER;
            }
            break;
    }

    if (payoutAmount > 0) {
        await this.rtcPrizeCredit(winner.userId, payoutAmount, result.mode, { referenceType: 'match', referenceId: result.sessionId });
    }
  }

  static async rtcPurchase(userId: string, bundleId: string, reference: RtcReference = {}) {
    const bundle = getRtcBundle(bundleId);
    return mongoose.connection.transaction(async (session) => {
      const wallet = await getWalletByUserId(userId, session);
  
      if (reference.referenceType && reference.referenceId) {
        const prior = await LedgerEntry.findOne({currency:'RTC',eventType:'RTC_PURCHASE',referenceType:reference.referenceType,referenceId:reference.referenceId}).session(session);
        if (prior) {
          if (String(prior.userId) !== userId || prior.amount !== bundle.rtcAmount) throw new Error('RTC purchase reference conflict.');
          return { wallet, bundle };
        }
      }
      wallet.rtcBalance += bundle.rtcAmount;
      await wallet.save({ session });
  
      await TransactionService.createTransaction({
        userId,
        type: 'RtcPurchase',
        amount: bundle.rtcAmount,
        currency: 'RTC',
        status: 'Completed',
        details: {
          bundleId: bundle.id,
        },
      }, session);
  
      await logLedgerEntry({
        userId,
        currency: 'RTC',
        eventType: 'RTC_PURCHASE',
        direction: 'credit',
        amount: bundle.rtcAmount,
        balanceAfter: wallet.rtcBalance,
        referenceType: reference.referenceType ?? 'purchase_bundle',
        referenceId: reference.referenceId ?? bundle.id,
        metadata: {
          usdPrice: bundle.usdPrice,
          ...(reference.metadata ?? {}),
        },
      }, session);
  
      await logLedgerEntry({
        userId,
        currency: 'RTC',
        eventType: 'SYSTEM_MINT',
        direction: 'credit',
        amount: bundle.rtcAmount,
        balanceAfter: wallet.rtcBalance,
        referenceType: 'purchase_bundle',
        referenceId: bundle.id,
        metadata: {
          reason: 'rtc_purchase',
        },
      }, session);
  
      return { wallet, bundle };
    });
  }

  static async rtcRefill(userId: string, now: Date = new Date()) {
    return mongoose.connection.transaction(async (session) => {
      const wallet = await getWalletByUserId(userId, session);
      const elapsedMs = now.getTime() - wallet.lastRtcRefill.getTime();
      const eligible = elapsedMs >= RTC_REFILL_INTERVAL_MS;
  
      if (!eligible) {
        return {
          wallet,
          refilled: false,
          refillAmount: 0,
          nextEligibleAt: new Date(wallet.lastRtcRefill.getTime() + RTC_REFILL_INTERVAL_MS),
        };
      }
  
      let refillAmount = 0;
      if (wallet.rtcBalance < RTC_DAILY_MINIMUM) {
        refillAmount = RTC_DAILY_MINIMUM - wallet.rtcBalance;
        wallet.rtcBalance = RTC_DAILY_MINIMUM;
      }
  
      wallet.lastRtcRefill = now;
      await wallet.save({ session });
  
      if (refillAmount > 0) {
        await TransactionService.createTransaction({
          userId,
          type: 'RtcRefill',
          amount: refillAmount,
          currency: 'RTC',
          status: 'Completed',
        }, session);
  
        await logLedgerEntry({
          userId,
          currency: 'RTC',
          mode: GameMode.FREE_RTC_TABLE,
          eventType: 'RTC_REFILL',
          direction: 'credit',
          amount: refillAmount,
          balanceAfter: wallet.rtcBalance,
          referenceType: 'daily_refill',
        }, session);
  
        await logLedgerEntry({
          userId,
          currency: 'RTC',
          eventType: 'SYSTEM_MINT',
          direction: 'credit',
          amount: refillAmount,
          balanceAfter: wallet.rtcBalance,
          referenceType: 'daily_refill',
          metadata: {
            floor: RTC_DAILY_MINIMUM,
          },
        }, session);
      }
  
      return {
        wallet,
        refilled: refillAmount > 0,
        refillAmount,
        nextEligibleAt: new Date(now.getTime() + RTC_REFILL_INTERVAL_MS),
      };
    });
  }

  static async rtcAnte(
    userId: string,
    amount: number,
    mode: GameMode = GameMode.FREE_RTC_TABLE,
    reference: RtcReference = {}
  ): Promise<WalletDocument> {
    assertPositiveAmount(amount);
    assertRtcMode(mode);

    return mongoose.connection.transaction(async (session) => {
      const wallet = await getWalletByUserId(userId, session);
      if (reference.referenceId && reference.referenceType) {
        const prior = await LedgerEntry.findOne({
          userId, currency: 'RTC', eventType: 'RTC_ANTE',
          referenceType: reference.referenceType, referenceId: reference.referenceId,
        }).session(session);
        if (prior) {
          if (prior.amount !== amount || prior.mode !== mode) throw new Error('RTC operation reference conflict.');
          return wallet;
        }
      }
      if (wallet.rtcBalance < amount) {
        throw new Error('Insufficient RTC balance for ante.');
      }
  
      wallet.rtcBalance -= amount;
      await wallet.save({ session });
  
      await TransactionService.createTransaction({
        userId,
        type: 'RtcAnte',
        amount,
        currency: 'RTC',
        status: 'Completed',
        details: {
          matchId: reference.referenceId as any,
        },
      }, session);
  
      await logLedgerEntry({
        userId,
        currency: 'RTC',
        mode,
        eventType: 'RTC_ANTE',
        direction: 'debit',
        amount,
        balanceAfter: wallet.rtcBalance,
        referenceType: reference.referenceType,
        referenceId: reference.referenceId,
        metadata: reference.metadata,
      }, session);
  
      return wallet;
    });
  }

  static async rtcTournamentEntry(
    userId: string,
    amount: number,
    mode: GameMode,
    reference: RtcReference = {}
  ): Promise<WalletDocument> {
    assertPositiveAmount(amount, 'entryFee');
    assertRtcMode(mode);

    if (mode !== GameMode.RTC_TOURNAMENT && mode !== GameMode.RTC_SATELLITE) {
      throw new Error('rtcTournamentEntry only supports RTC_TOURNAMENT and RTC_SATELLITE modes.');
    }

    return mongoose.connection.transaction(async (session) => {
      const wallet = await getWalletByUserId(userId, session);
      if (reference.referenceId && reference.referenceType) {
        const prior = await LedgerEntry.findOne({
          userId, currency: 'RTC', eventType: 'RTC_TOURNAMENT_ENTRY',
          referenceType: reference.referenceType, referenceId: reference.referenceId,
        }).session(session);
        if (prior) {
          if (prior.amount !== amount || prior.mode !== mode) throw new Error('RTC operation reference conflict.');
          return wallet;
        }
      }
      if (wallet.rtcBalance < amount) {
        throw new Error('Insufficient RTC balance for tournament entry.');
      }
  
      wallet.rtcBalance -= amount;
      await wallet.save({ session });
  
      await TransactionService.createTransaction({
        userId,
        type: 'RtcEntry',
        amount,
        currency: 'RTC',
        status: 'Completed',
        details: {
          contestId: reference.referenceId,
        },
      }, session);
  
      await logLedgerEntry({
        userId,
        currency: 'RTC',
        mode,
        eventType: 'RTC_TOURNAMENT_ENTRY',
        direction: 'debit',
        amount,
        balanceAfter: wallet.rtcBalance,
        referenceType: reference.referenceType ?? 'tournament',
        referenceId: reference.referenceId,
        metadata: reference.metadata,
      }, session);
  
      return wallet;
    });
  }

  static async rtcPrizeCredit(
    userId: string,
    amount: number,
    mode: GameMode,
    reference: RtcReference = {}
  ): Promise<WalletDocument> {
    assertPositiveAmount(amount);
    assertRtcMode(mode);

    return mongoose.connection.transaction(async (session) => {
      const wallet = await getWalletByUserId(userId, session);
      if (reference.referenceId && reference.referenceType) {
        const prior = await LedgerEntry.findOne({
          userId, currency: 'RTC', eventType: 'RTC_PRIZE_CREDIT',
          referenceType: reference.referenceType, referenceId: reference.referenceId,
        }).session(session);
        if (prior) {
          if (prior.amount !== amount || prior.mode !== mode) throw new Error('RTC operation reference conflict.');
          return wallet;
        }
      }
      wallet.rtcBalance += amount;
      await wallet.save({ session });
  
      await TransactionService.createTransaction({
        userId,
        type: 'RtcWin',
        amount,
        currency: 'RTC',
        status: 'Completed',
        details: {
          matchId: reference.referenceId as any,
        },
      }, session);
  
      await logLedgerEntry({
        userId,
        currency: 'RTC',
        mode,
        eventType: 'RTC_PRIZE_CREDIT',
        direction: 'credit',
        amount,
        balanceAfter: wallet.rtcBalance,
        referenceType: reference.referenceType,
        referenceId: reference.referenceId,
        metadata: reference.metadata,
      }, session);
  
      return wallet;
    });
  }

  static async rtcBurnLog(
    userId: string,
    amount: number,
    mode: GameMode = GameMode.FREE_RTC_TABLE,
    options: RtcReference & { applyBalanceDebit?: boolean } = {}
  ): Promise<WalletDocument> {
    assertPositiveAmount(amount);
    assertRtcMode(mode);

    return mongoose.connection.transaction(async (session) => {
      const wallet = await getWalletByUserId(userId, session);
      if (options.referenceId && options.referenceType) {
        const prior = await LedgerEntry.findOne({
          userId, currency: 'RTC', eventType: 'RTC_BURN',
          referenceType: options.referenceType, referenceId: options.referenceId,
        }).session(session);
        if (prior) {
          if (prior.amount !== amount || prior.mode !== mode) throw new Error('RTC operation reference conflict.');
          return wallet;
        }
      }
      if (options.applyBalanceDebit) {
        if (wallet.rtcBalance < amount) {
          throw new Error('Insufficient RTC balance to burn.');
        }
        wallet.rtcBalance -= amount;
        await wallet.save({ session });
      }
  
      await logLedgerEntry({
        userId,
        currency: 'RTC',
        mode,
        eventType: 'RTC_BURN',
        direction: 'debit',
        amount,
        balanceAfter: wallet.rtcBalance,
        referenceType: options.referenceType,
        referenceId: options.referenceId,
        metadata: options.metadata,
      }, session);
  
      await logLedgerEntry({
        userId,
        currency: 'RTC',
        eventType: 'SYSTEM_BURN',
        direction: 'debit',
        amount,
        balanceAfter: wallet.rtcBalance,
        referenceType: options.referenceType ?? 'burn',
        referenceId: options.referenceId,
        metadata: {
          mode,
          ...(options.metadata ?? {}),
        },
      }, session);
  
      return wallet;
    });
  }
}
