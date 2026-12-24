import Transaction, { ITransaction } from '../models/Transaction';
import mongoose from 'mongoose';

export class TransactionService {
  static async createTransaction(transactionData: {
    userId: string;
    type: ITransaction['type'];
    amount: number;
    currency: ITransaction['currency'];
    status: ITransaction['status'];
    details?: ITransaction['details'];
  }, session?: mongoose.ClientSession): Promise<ITransaction> {
    const transaction = new Transaction({
      ...transactionData,
      userId: new mongoose.Types.ObjectId(transactionData.userId),
    });
    await transaction.save({ session });
    return transaction;
  }
}
