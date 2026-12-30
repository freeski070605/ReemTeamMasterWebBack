import mongoose from 'mongoose';
import LedgerEntry from '../models/LedgerEntry';
import { WalletDocument } from '../models/Wallet';
import { GameMode } from '../domain/gameMode';
import { logLedgerEntry } from './ledgerService';
import { ensureWalletForUser } from './walletProvisioningService';

interface FinancialReference {
  referenceType?: string;
  referenceId?: string;
  metadata?: Record<string, unknown>;
}

const assertPositiveAmount = (amount: number, fieldName: string = 'amount') => {
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error(`${fieldName} must be a positive number.`);
  }
};

const getWalletByUserId = async (
  userId: string,
  session?: mongoose.ClientSession
): Promise<WalletDocument> => {
  const wallet = await ensureWalletForUser(userId, session);
  if (session) {
    wallet.$session(session);
  }
  return wallet;
};

export class FinancialService {
  static async deposit(
    userId: string,
    amount: number,
    reference: FinancialReference = {},
    outerSession?: mongoose.ClientSession
  ): Promise<WalletDocument> {
    assertPositiveAmount(amount);

    const execute = async (session: mongoose.ClientSession) => {
      const wallet = await getWalletByUserId(userId, session);
      if (reference.referenceType && reference.referenceId) {
        const existing = await LedgerEntry.findOne({
          currency: 'USD',
          eventType: 'USD_DEPOSIT',
          referenceType: reference.referenceType,
          referenceId: reference.referenceId,
        }).session(session);
        if (existing) {
          if (String(existing.userId) !== userId || existing.amount !== amount) {
            throw new Error('Deposit reference conflicts with existing payment.');
          }
          return wallet;
        }
      }
      wallet.usdBalance += amount;
      wallet.availableBalance += amount; // Compatibility mirror during transition.
      wallet.lifetimeDeposits += amount;
      await wallet.save({ session });
  
      await logLedgerEntry({
        userId,
        currency: 'USD',
        eventType: 'USD_DEPOSIT',
        direction: 'credit',
        amount,
        balanceAfter: wallet.usdBalance,
        referenceType: reference.referenceType,
        referenceId: reference.referenceId,
        metadata: reference.metadata,
      }, session);
  
      return wallet;
    };
    return outerSession ? execute(outerSession) : mongoose.connection.transaction(execute);
  }

  static async withdraw(
    userId: string,
    amount: number,
    reference: FinancialReference = {},
    outerSession?: mongoose.ClientSession
  ): Promise<WalletDocument> {
    assertPositiveAmount(amount);

    const execute = async (session: mongoose.ClientSession) => {
      const wallet = await getWalletByUserId(userId, session);
      if (wallet.usdBalance < amount) {
        throw new Error('Insufficient USD funds for withdrawal.');
      }
  
      wallet.usdBalance -= amount;
      wallet.availableBalance -= amount; // Compatibility mirror during transition.
      wallet.pendingWithdrawals += amount;
      await wallet.save({ session });
  
      await logLedgerEntry({
        userId,
        currency: 'USD',
        eventType: 'USD_WITHDRAWAL',
        direction: 'debit',
        amount,
        status: 'pending',
        balanceAfter: wallet.usdBalance,
        referenceType: reference.referenceType,
        referenceId: reference.referenceId,
        metadata: reference.metadata,
      }, session);
  
      return wallet;
    };
    return outerSession ? execute(outerSession) : mongoose.connection.transaction(execute);
  }

  static async contestEntry(
    userId: string,
    entryFee: number,
    contestId: string,
    metadata: Record<string, unknown> = {},
    outerSession?: mongoose.ClientSession
  ): Promise<WalletDocument> {
    assertPositiveAmount(entryFee, 'entryFee');

    const execute = async (session: mongoose.ClientSession) => {
      const wallet = await getWalletByUserId(userId, session);
      const prior = await LedgerEntry.findOne({userId, currency:'USD', eventType:'USD_CONTEST_ENTRY', referenceType:'contest', referenceId:contestId, status:'completed'}).session(session);
      if (prior) {
        if (prior.amount !== entryFee) throw new Error('Contest operation reference conflict.');
        return wallet;
      }
      if (wallet.usdBalance < entryFee) {
        throw new Error('Insufficient USD balance for contest entry.');
      }
  
      wallet.usdBalance -= entryFee;
      wallet.availableBalance -= entryFee; // Compatibility mirror during transition.
      await wallet.save({ session });
  
      await logLedgerEntry({
        userId,
        currency: 'USD',
        mode: GameMode.USD_CONTEST,
        eventType: 'USD_CONTEST_ENTRY',
        direction: 'debit',
        amount: entryFee,
        balanceAfter: wallet.usdBalance,
        referenceType: 'contest',
        referenceId: contestId,
        metadata,
      }, session);
  
      return wallet;
    };
    return outerSession ? execute(outerSession) : mongoose.connection.transaction(execute);
  }

  static async refundContestEntry(
    userId: string,
    amount: number,
    contestId: string,
    metadata: Record<string, unknown> = {},
    outerSession?: mongoose.ClientSession
  ): Promise<WalletDocument> {
    assertPositiveAmount(amount);

    const execute = async (session: mongoose.ClientSession) => {
      const wallet = await getWalletByUserId(userId, session);
      const prior = await LedgerEntry.findOne({userId, currency:'USD', eventType:'USD_CONTEST_REFUND', referenceType:'contest', referenceId:contestId, status:'completed'}).session(session);
      if (prior) {
        if (prior.amount !== amount) throw new Error('Contest operation reference conflict.');
        return wallet;
      }
      wallet.usdBalance += amount;
      wallet.availableBalance += amount; // Compatibility mirror during transition.
      await wallet.save({ session });
  
      await logLedgerEntry({
        userId,
        currency: 'USD',
        mode: GameMode.USD_CONTEST,
        eventType: 'USD_CONTEST_REFUND',
        direction: 'credit',
        amount,
        balanceAfter: wallet.usdBalance,
        referenceType: 'contest',
        referenceId: contestId,
        metadata,
      }, session);
  
      return wallet;
    };
    return outerSession ? execute(outerSession) : mongoose.connection.transaction(execute);
  }

  static async payoutCredit(
    userId: string,
    amount: number,
    contestId: string,
    metadata: Record<string, unknown> = {},
    outerSession?: mongoose.ClientSession
  ): Promise<WalletDocument> {
    assertPositiveAmount(amount);

    const execute = async (session: mongoose.ClientSession) => {
      const wallet = await getWalletByUserId(userId, session);
      const prior = await LedgerEntry.findOne({userId, currency:'USD', eventType:'USD_PAYOUT_CREDIT', referenceType:'contest', referenceId:contestId, status:'completed'}).session(session);
      if (prior) {
        if (prior.amount !== amount) throw new Error('Contest operation reference conflict.');
        return wallet;
      }
      wallet.usdBalance += amount;
      wallet.availableBalance += amount; // Compatibility mirror during transition.
      await wallet.save({ session });
  
      await logLedgerEntry({
        userId,
        currency: 'USD',
        mode: GameMode.USD_CONTEST,
        eventType: 'USD_PAYOUT_CREDIT',
        direction: 'credit',
        amount,
        balanceAfter: wallet.usdBalance,
        referenceType: 'contest',
        referenceId: contestId,
        metadata,
      }, session);
  
      return wallet;
    };
    return outerSession ? execute(outerSession) : mongoose.connection.transaction(execute);
  }

  static async privateTableEntry(
    userId: string,
    stake: number,
    tableId: string,
    metadata: Record<string, unknown> = {}
  ): Promise<WalletDocument> {
    assertPositiveAmount(stake, 'stake');

    return mongoose.connection.transaction(async (session) => {
      const wallet = await getWalletByUserId(userId, session);
      const roundReference = typeof metadata.referenceId === 'string' ? metadata.referenceId : undefined;
      if (roundReference) {
        const prior = await LedgerEntry.findOne({userId, currency:'USD', eventType:'USD_PRIVATE_TABLE_ENTRY', referenceType:'table_round', referenceId:roundReference}).session(session);
        if (prior) {
          if (prior.amount !== stake) throw new Error('Private table operation reference conflict.');
          return wallet;
        }
      }
      if (wallet.usdBalance < stake) {
        throw new Error('Insufficient USD balance to join this private table.');
      }
  
      wallet.usdBalance -= stake;
      wallet.availableBalance -= stake;
      await wallet.save({ session });
  
      await logLedgerEntry({
        userId,
        currency: 'USD',
        mode: GameMode.PRIVATE_USD_TABLE,
        eventType: 'USD_PRIVATE_TABLE_ENTRY',
        direction: 'debit',
        amount: stake,
        balanceAfter: wallet.usdBalance,
        referenceType: roundReference ? 'table_round' : 'table',
        referenceId: roundReference ?? tableId,
        metadata,
      }, session);
  
      return wallet;
    });
  }

  static async privateTablePenalty(
    userId: string,
    amount: number,
    tableId: string,
    metadata: Record<string, unknown> = {}
  ): Promise<WalletDocument> {
    assertPositiveAmount(amount);

    return mongoose.connection.transaction(async (session) => {
      const wallet = await getWalletByUserId(userId, session);
      const roundReference = typeof metadata.referenceId === 'string' ? metadata.referenceId : undefined;
      if (roundReference) {
        const prior = await LedgerEntry.findOne({userId, currency:'USD', eventType:'USD_PRIVATE_TABLE_PENALTY', referenceType:'table_round', referenceId:roundReference}).session(session);
        if (prior) {
          if (prior.amount !== amount) throw new Error('Private table operation reference conflict.');
          return wallet;
        }
      }
      if (wallet.usdBalance < amount) {
        throw new Error('Insufficient USD balance for private table penalty.');
      }
  
      wallet.usdBalance -= amount;
      wallet.availableBalance -= amount;
      await wallet.save({ session });
  
      await logLedgerEntry({
        userId,
        currency: 'USD',
        mode: GameMode.PRIVATE_USD_TABLE,
        eventType: 'USD_PRIVATE_TABLE_PENALTY',
        direction: 'debit',
        amount,
        balanceAfter: wallet.usdBalance,
        referenceType: roundReference ? 'table_round' : 'table',
        referenceId: roundReference ?? tableId,
        metadata,
      }, session);
  
      return wallet;
    });
  }

  static async privateTablePayout(
    userId: string,
    amount: number,
    tableId: string,
    metadata: Record<string, unknown> = {}
  ): Promise<WalletDocument> {
    assertPositiveAmount(amount);

    return mongoose.connection.transaction(async (session) => {
      const wallet = await getWalletByUserId(userId, session);
      const roundReference = typeof metadata.referenceId === 'string' ? metadata.referenceId : undefined;
      if (roundReference) {
        const prior = await LedgerEntry.findOne({userId, currency:'USD', eventType:'USD_PRIVATE_TABLE_PAYOUT', referenceType:'table_round', referenceId:roundReference}).session(session);
        if (prior) {
          if (prior.amount !== amount) throw new Error('Private table operation reference conflict.');
          return wallet;
        }
      }
      wallet.usdBalance += amount;
      wallet.availableBalance += amount;
      await wallet.save({ session });
  
      await logLedgerEntry({
        userId,
        currency: 'USD',
        mode: GameMode.PRIVATE_USD_TABLE,
        eventType: 'USD_PRIVATE_TABLE_PAYOUT',
        direction: 'credit',
        amount,
        balanceAfter: wallet.usdBalance,
        referenceType: roundReference ? 'table_round' : 'table',
        referenceId: roundReference ?? tableId,
        metadata,
      }, session);
  
      return wallet;
    });
  }

  static async logPrizePoolLock(params: {
    contestId: string;
    prizePool: number;
    entryFee: number;
    platformFee: number;
    playerCount: number;
  }, session?: mongoose.ClientSession) {
    assertPositiveAmount(params.prizePool, 'prizePool');

    await logLedgerEntry({
      currency: 'USD',
      mode: GameMode.USD_CONTEST,
      eventType: 'USD_PRIZE_POOL_LOCK',
      direction: 'info',
      amount: params.prizePool,
      referenceType: 'contest',
      referenceId: params.contestId,
      metadata: {
        entryFee: params.entryFee,
        platformFee: params.platformFee,
        playerCount: params.playerCount,
      },
    }, session);
  }
}
