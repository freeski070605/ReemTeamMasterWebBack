'use strict'
const fs=require('node:fs'), vm=require('node:vm'), ts=require('typescript')
const read=p=>fs.readFileSync(__dirname+'/../src/'+p+'.ts','utf8')
const compile=s=>ts.transpileModule(s,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText
const scope=vm.createContext(Object.create(null),{codeGeneration:{strings:false,wasm:false}})
function run(s){return vm.runInContext(s,scope,{timeout:10000})}
run(`
const modules=Object.create(null), memory=new Map()
const console={log(){},warn(){},error(){}}
let seed=20261224
Math.random=()=>((seed=Math.imul(1664525,seed)+1013904223>>>0)/4294967296)
Date.now=()=>1700000000000
const redisClient={eval(script,{keys:[k],arguments:[expected,next]}){
 const revision=memory.has(k)?JSON.parse(memory.get(k)).revision??0:-1
 if(revision!==Number(expected))return 0
 memory.set(k,next);return 1
},get:k=>memory.get(k),set(k,v,opts){
 if(opts?.NX && memory.has(k))return null
 memory.set(k,v);return 'OK'
}}
let wallet,ledger=[],failLedger=false,saved
let fixtureRoundId=0
Object.assign(modules,{
 'mongoose':{default:{connection:{async transaction(fn){
   const before={...wallet}, beforeSaved=saved, beforeLedger=[...ledger]
   try{return await fn({})}catch(e){Object.assign(wallet,before);saved=beforeSaved;ledger=beforeLedger;throw e}
 }}}},
 '../models/LedgerEntry':{default:{findOne(query){return {session(){return ledger.find(e=>Object.keys(query).every(k=>e[k]===query[k]))}}}}},
 'node:crypto':{randomUUID:()=> 'fixture-round-'+(++fixtureRoundId)},
 '../config/redis':{redisClient},
 '../config/economy':{resolveStakeAmountForMode:()=>1},
 './transactionService':{TransactionService:{createTransaction:()=>{}}},
 './walletProvisioningService':{ensureWalletForUser:()=>{wallet.$session=()=>{};return wallet}},
 './ledgerService':{logLedgerEntry:e=>{if(failLedger)throw Error('interrupted');ledger.push(e)}}
})
function local(id){if(!(id in modules))throw Error('blocked import '+id);return modules[id]}
`)
function load(file,id,extra=''){
 const js=compile(read(file)+extra)
 // Supply inert objects for unused production adapters, never delegate to Node.
 for(const [,name] of js.matchAll(/require\("([^"]+)"\)/g)){
   if(!/^(mongoose|\.\.\/(models|constants|domain)\/\w+|\.\/(rtcEconomy|contest)Service)$/.test(name))continue
   run('modules['+JSON.stringify(name)+'] ??= Object.freeze({})')
 }
 run('(function(exports,require){'+js+'\n})(modules["'+id+'"]={},local)')
}
load('domain/gameMode','../domain/gameMode')
const rtcConstants=read('config/economy').match(/^export const RTC_\w+ = [0-9 *]+;/gm)
if(rtcConstants.length!==4)throw Error('Review RTC fixture constants')
run('(function(exports){'+compile(rtcConstants.join('\n'))+'})(modules["../config/economy"])')
load('services/rtcEconomyService','./rtcEconomyService')
load('game/deck','./deck')
load('game/gameEngine','./gameEngine')
run("modules['../game/gameEngine']=modules['./gameEngine']")
load('game/views','./views')
load('game/aiPlayer','ai')
load('services/financialService','./financialService')
load('services/modeController','mode','\nexport {calculateRoundSettlement,getRoundReference,getSettlementReference};')
for(const [key,path] of Object.entries({socketSource:'sockets/index',paymentSource:'routes/webhookRoutes'}))
 run('const '+key+'='+JSON.stringify(read(path)))
run(fs.readFileSync(__dirname+'/cases.js','utf8')).then(result=>{
 const rows=JSON.parse(result)
 rows.forEach(x=>console.log(x))
 console.log(rows.length+' checks, '+rows.filter(x=>x.startsWith('FAIL')).length+' failures')
 process.exitCode=Number(rows.some(x=>x.startsWith('FAIL')))
})
