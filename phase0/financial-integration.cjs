'use strict'
require('dotenv/config')
require('ts-node/register')
const assert = require('node:assert/strict')
const {randomBytes} = require('node:crypto')
const mongoose = require('mongoose')
const uri = process.env.MONGO_URI || process.env.MONGODB_URI || process.env.MONGO_URL
const dbName = 'reemteam_v2_financial_test_' + randomBytes(8).toString('hex')
async function main(){
 if(!uri) throw Error('Mongo URI missing')
 await mongoose.connect(uri,{dbName,autoIndex:false,autoCreate:false})
 if(mongoose.connection.name !== dbName) throw Error('Unexpected database')
 const Wallet = require('../src/models/Wallet').default
 const Ledger = require('../src/models/LedgerEntry').default
 const {FinancialService:F} = require('../src/services/financialService')
 await Wallet.createCollection()
 await Ledger.createCollection()
 await Wallet.createIndexes()
 await Ledger.createIndexes()
 const a = new mongoose.Types.ObjectId().toString()
 const b = new mongoose.Types.ObjectId().toString()
 await Wallet.create([{userId:a},{userId:b}])
 const ref = id => ({referenceType:'integration_fixture',referenceId:id})
 const balance = async id => (await Wallet.findOne({userId:id})).usdBalance
 const count = id => Ledger.countDocuments({referenceType:'integration_fixture',referenceId:id})
 const original = Ledger.prototype.save
 try {
   Ledger.prototype.save = async function(){throw Error('injected ledger interruption')}
   await assert.rejects(F.deposit(a,5,ref('rollback')), /injected ledger interruption/)
 } finally { Ledger.prototype.save = original }
 assert.equal(await balance(a),0)
 assert.equal(await count('rollback'),0)
 console.log('PASS real transaction rollback')
 await F.deposit(a,5,ref('rollback'))
 await F.deposit(a,5,ref('rollback'))
 assert.equal(await balance(a),5)
 assert.equal(await count('rollback'),1)
 console.log('PASS retry credits once')
 const same = await Promise.allSettled(Array.from({length:20},()=>F.deposit(a,5,ref('same'))))
 assert.ok(same.some(x=>x.status==='fulfilled'))
 assert.equal(await balance(a),10)
 assert.equal(await count('same'),1)
 console.log('PASS concurrent identical deposits; rejected requests:',same.filter(x=>x.status==='rejected').length)
 await assert.rejects(F.deposit(b,5,ref('same')))
 assert.equal(await balance(b),0)
 console.log('PASS cross-wallet reference conflict')
 await assert.rejects(Ledger.create({userId:b,currency:'USD',eventType:'USD_DEPOSIT',direction:'credit',amount:5,...ref('same')}),e=>e.code===11000)
 console.log('PASS database unique index')
 await Promise.all(Array.from({length:20},(_,i)=>F.deposit(a,1,ref('distinct-'+i))))
 assert.equal(await balance(a),30)
 console.log('PASS concurrent distinct deposits')
 const withdrawals=await Promise.allSettled(Array.from({length:10},(_,i)=>F.withdraw(a,5,ref('withdraw-'+i))))
 assert.equal(withdrawals.filter(x=>x.status==='fulfilled').length,6)
 assert.equal(await balance(a),0)
 assert.equal((await Wallet.findOne({userId:a})).pendingWithdrawals,30)
 console.log('PASS concurrent withdrawals without overdraft')
 console.log('7 real MongoDB checks passed')
}
main().catch(e=>{console.error('FAIL',e.name,e.code||'',String(e.message).split(uri || '[missing URI]').join('[redacted]').replace(/mongodb[^ ]+/gi,'[redacted]'));process.exitCode=1}).finally(async()=>{
 try {
   if(mongoose.connection.readyState===1 && mongoose.connection.name===dbName){
     await mongoose.connection.dropDatabase()
     console.log('Disposable database removed:',dbName)
   }
 }catch(e){console.error('Cleanup failed for',dbName);process.exitCode=1}
 finally{await mongoose.disconnect()}
})
