require('dotenv/config');
const mongoose = require('mongoose');
const fs = require('fs');

(async () => {
  try {
    const uri = process.env.MONGO_URI ||
                process.env.MONGODB_URI ||
                process.env.MONGO_URL;

    if (!uri) throw Error('Missing MongoDB URI');

    await mongoose.connect(uri, {
      autoIndex: false,
      autoCreate: false
    });

    const db = mongoose.connection.db;

    const checks = [
      {
        name: 'squareLedger',
        collection: 'ledgerentries',
        match: {
          referenceType: 'square_payment',
          eventType: {
            $in: ['USD_DEPOSIT', 'RTC_PURCHASE']
          }
        },
        key: '$referenceId'
      },
      {
        name: 'roundLedger',
        collection: 'ledgerentries',
        match: {
          referenceType: {
            $in: [
              'table_round',
              'free_rtc_round_entry',
              'free_rtc_penalty',
              'free_rtc_round_result',
              'rtc_mode_entry',
              'rtc_tournament_round'
            ]
          }
        },
        key: {
          user: '$userId',
          event: '$eventType',
          type: '$referenceType',
          ref: '$referenceId'
        }
      },
      {
        name: 'squareTransactions',
        collection: 'transactions',
        match: {
          type: 'Deposit',
          status: 'Completed',
          'details.paymentId': { $type: 'string' }
        },
        key: '$details.paymentId'
      }
    ];

    const report = {
      database: db.databaseName,
      generatedAt: new Date(),
      groups: {}
    };

    for (const check of checks) {
      const rows = await db.collection(check.collection)
        .aggregate([
          { $match: check.match },
          {
            $group: {
              _id: check.key,
              count: { $sum: 1 },
              records: {
                $push: {
                  id: '$_id',
                  userId: '$userId',
                  amount: '$amount',
                  currency: '$currency',
                  eventType: '$eventType',
                  direction: '$direction',
                  balanceAfter: '$balanceAfter',
                  referenceType: '$referenceType',
                  referenceId: '$referenceId',
                  occurredAt: '$occurredAt',
                  createdAt: '$createdAt',
                  status: '$status'
                }
              }
            }
          },
          { $match: { count: { $gt: 1 } } },
          { $sort: { count: -1 } }
        ]).toArray();

      report.groups[check.name] = rows;

      console.log(
        check.name,
        'duplicate groups:', rows.length,
        'additional records:',
        rows.reduce((sum, row) => sum + row.count - 1, 0)
      );
    }

    fs.writeFileSync(
      'E:/ReemTeam_Phase11_Duplicate_Details.json',
      JSON.stringify(report, null, 2)
    );

    console.log('Detailed audit exported successfully.');
  } catch (error) {
    console.error('Audit failed:', error.name);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
})();
