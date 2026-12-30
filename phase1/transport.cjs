// Only the listed application modules run. No app startup, dotenv, shared databases or payment clients.
const ts = require('typescript'), fs = require('fs'), path = require('path')
const { randomBytes, createHash } = require('crypto')
const { Server } = require('socket.io')
const { io: client } = require('../../frontend/node_modules/socket.io-client')
const assert = require('assert/strict')
const mongo=process.argv.includes('--mongo')
const runItBack = process.argv.includes('--run-it-back')
const browser = process.argv.includes('--browser')
const secret = randomBytes(32).toString('hex')
const tableId = randomBytes(12).toString('hex')
const ids = ['a','b','c','7'].map(x=>x.repeat(24))
const users = ids.map((_id,i)=>({_id,username:'Fixture'+i,role:'user',vipStatus:'ACTIVE',
  refreshSessions:[{tokenHash:createHash('sha256').update(_id).digest('hex'),expiresAt:new Date(Date.now()+600000)}]}))
const table = {_id:tableId, name:'Local', status:'in-game',mode:'FREE_RTC_TABLE',
  players:ids.slice(0,2).map((userId,seat)=>({userId,seat,isAI:false,username:users[seat].username}))}
const query = value => Object.assign(Promise.resolve(value),{select:()=>value})
const memory = new Map()
const inMemory = {
  get:k=>memory.get(k), set(k,v,o){if(o?.NX && memory.has(k))return null;memory.set(k,v);return 'OK'},
  eval(_,{keys:[k],arguments:[expected,next]}){
    if(next===undefined)return memory.get(k)===expected?Number(memory.delete(k)):0
    if(Number(expected)!==(memory.has(k)?JSON.parse(memory.get(k)).revision:-1))return 0
    memory.set(k,next);return 1
  }
}
let redisClient = inMemory
let availableRtc = 200000
const modules = {
  'crypto':require('crypto'), 'node:crypto':require('node:crypto'), 'dotenv':{config(){}}, 'jsonwebtoken':require('jsonwebtoken'),
  'mongoose':{}, 'models/Contest':{}, 'models/Invite':{findOne:()=>null},
  'models/User':{findById:id=>query(users.find(u=>u._id===id))},
  'models/Table':{findById:id=>query(id===tableId?table:null)},
  'services/presenceService':{PresenceService:{markOnline(){},getOnlineCount:()=>2}},
  'services/recentPlayerService':{RecentPlayerService:{recordRecentPlayers(){}}},
  'services/contestService':{}, 'constants/promoAi':{}, 'utils/vip':{isVipActive:()=>true},
  'services/walletProvisioningService':{ensureWalletForUser:async()=>({rtcBalance:availableRtc,usdBalance:1000000,availableBalance:1000000})},
  'services/modeController':{ModeController:{settleRound:s=>({...s,roundSettlementStatus:'settled'})}}
}
function load(name) {
  const source=fs.readFileSync(path.join(__dirname,'../src',name+'.ts'),'utf8')
  const js=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,
    module:ts.ModuleKind.CommonJS,esModuleInterop:true}}).outputText
  const local=id=>{
    const key=id.startsWith('.')?path.posix.join(path.posix.dirname(name),id):id
    if(!Object.hasOwn(modules,key))throw Error('Blocked import '+key)
    return modules[key]
  }
  const exports=modules[name]={}
  new Function('exports','require','process',js)(exports,local,{env:{JWT_SECRET:secret}})
  return exports
}
const app=require('express')()
const http=require('http').createServer(browser?undefined:app)
const loginPassword=randomBytes(12).toString('hex')
function routes(){
  const loginUser=users[2]
  Object.assign(loginUser,{email:'fixture@example.invalid',save:async()=>{},passwordHash:require('bcryptjs').hashSync(loginPassword,4)})
  Object.assign(modules,{'express':require('express'),'bcryptjs':require('bcryptjs'),'utils/email':{},
    'config/frontend':{resolveFrontendBaseUrl:()=> 'http://127.0.0.1'},mongoose:require('mongoose')})
  if(!mongo)modules['models/User'].findOne=q=>q.email===loginUser.email||loginUser.refreshSessions.some(s=>s.tokenHash===q['refreshSessions.tokenHash'])?loginUser:null
  app.use(require('express').json())
  app.use('/api/auth',load('routes/authRoutes').default)
  app.use('/api/invites',load('routes/inviteRoutes').default)
}
async function verifyRoutes(url){
  const post=(endpoint,body,headers={})=>fetch(url+'/api/'+endpoint,{method:'POST',
    headers:{'content-type':'application/json',...headers},body:JSON.stringify(body)})
  const login=await post('auth/login',{email:users[2].email,password:loginPassword})
  assert.equal(login.status,200)
  const cookie=r=>r.headers.get('set-cookie').split(';')[0]
  const first=(await login.json()).token
  const invite=t=>post('invites',{tableId},{authorization:'Bearer '+t})
  await privacy(true)
  assert.equal((await invite(first)).status,403)
  const refreshed=await post('auth/refresh',{},{cookie:cookie(login)})
  assert.equal(refreshed.status,200)
  assert.equal((await invite(first)).status,401)
  const second=(await refreshed.json()).token
  assert.equal((await invite(second)).status,403)
  assert.equal((await post('auth/logout',{},{cookie:cookie(refreshed)})).status,200)
  assert.equal((await invite(second)).status,401)
  await privacy(false)
  console.log('PASS real HTTP login, rotation, non-owner private invite rejection and logout')
}
const io=new Server(http)
async function privacy(isPrivate){
  table.isPrivate=isPrivate
  if(mongo)await modules['models/Table'].default.updateOne({_id:tableId},{isPrivate})
}
let mongoChild,db
async function startMongo(){
  const cwd=path.resolve(__dirname,'../../docs/V2_Phase1/runtime')
  const dir=path.basename(fs.mkdtempSync(path.join(cwd,'db-')))
  const port=20000+Math.floor(Math.random()*9000)
  mongoChild=require('child_process').spawn('wsl.exe',['-d','Ubuntu-24.04','--','./usr/bin/mongod',
    '--dbpath',dir,'--bind_ip','127.0.0.1','--port',String(port),'--nounixsocket',
    '--wiredTigerCacheSizeGB','0.25','--setParameter','diagnosticDataCollectionEnabled=false'],{cwd,windowsHide:true})
  await new Promise((resolve,reject)=>{
    let output=''
    mongoChild.stdout.on('data',d=>{
      output=(output+String(d)).slice(-5000)
      if(output.includes('Waiting for connections'))resolve()
    })
    mongoChild.stderr.on('data',d=>console.error(String(d).slice(-300)))
    mongoChild.on('exit',()=>reject(Error('mongod exit '+output.slice(-900))))
    setTimeout(()=>reject(Error('Mongo startup timeout')),40000).unref()
  })
  db=require('mongoose')
  await db.connect('mongodb://127.0.0.1:'+port+'/fixture_'+tableId,{serverSelectionTimeoutMS:8000})
  modules.mongoose=db
  for(const file of ['models/User','models/Table','models/Invite'])load(file)
  await modules['models/User'].default.create(users.map((u,i)=>({...u,
    email:u.email||i+'@example.invalid',passwordHash:users[2].passwordHash})))
  await modules['models/Table'].default.create({...table,createdBy:ids[0],stake:1,currentPlayerCount:2})
  const model=modules['models/Table'].default
  const [left,right]=await Promise.all([model.findById(tableId),model.findById(tableId)])
  left.hostNote='first'
  right.hostNote='stale'
  await left.save()
  await assert.rejects(right.save(),{name:'VersionError'})
  console.log('PASS disposable MongoDB stale table document rejected')
}
let child
async function startRedis(){
  const cwd=path.resolve(__dirname,'../../docs/V2_Phase1/runtime')
  const port=30000+Math.floor(Math.random()*20000)
  child=require('child_process').spawn('wsl.exe',['-d','Ubuntu-24.04','--','env',
    'LD_LIBRARY_PATH=./usr/lib/x86_64-linux-gnu','./usr/bin/redis-server','-'],{cwd,windowsHide:true})
  child.stdin.end('bind 127.0.0.1\nport '+port+'\nsave ""\nappendonly no\nrequirepass '+secret+'\n')
  await new Promise((resolve,reject)=>{
    child.stderr.on('data',d=>console.log(String(d).replaceAll(secret,'***')))
    child.stdout.on('data',d=>{
      console.log(String(d).replaceAll(secret,'***'))
      if(String(d).includes('Ready to accept connections'))resolve()
    })
    child.on('exit',()=>reject(Error('Redis stopped')))
    setTimeout(()=>reject(Error('Redis startup timed out')),45000).unref()
  })
  redisClient=require('redis').createClient({password:secret,socket:{host:'127.0.0.1',port,
    reconnectStrategy:n=>n<15?200:false}})
  redisClient.on('error',()=>{})
  await redisClient.connect()
}
const once=(s,event)=>new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>reject(Error('Timeout '+event)),4000)
  s.once(event,value=>{clearTimeout(timer);resolve(value)})
})
async function verifyRunItBack(){
  assert(!mongo && !browser && redisClient===inMemory)
  const game=modules['game/gameEngine']
  // Deterministic opening hands avoid random automatic wins in the transition assertions.
  modules['game/deck'].shuffleDeck=deck=>deck
  Object.assign(inMemory,{sMembers:async()=>[],del:async k=>Number(memory.delete(k)),hGetAll:async()=>({})})
  Object.assign(table,{stake:1,minPlayers:2,maxPlayers:4,currentPlayerCount:2,save:async()=>{}})
  modules['models/User'].find=q=>query(users.filter(u=>q._id.$in.map(String).includes(u._id)))
  modules.mongoose=require('mongoose')
  load('constants/promoAi')
  const settled=[],entries=[]
  let releaseEntry, signalEntryStarted
  const entryStarted=new Promise(resolve=>{signalEntryStarted=resolve})
  const finishEntry=new Promise(resolve=>{releaseEntry=resolve})
  class Match {
    constructor(data){Object.assign(this,data)}
    static findOne(q){return settled.find(m=>m.settlementRoundId===q.settlementRoundId)}
    async save(){settled.push(this)}
  }
  Object.assign(modules,{'models/Match':Match,'models/TournamentTicket':{},'services/ledgerService':{},
    'services/financialService':{},'services/rtcEconomyService':{RtcEconomyService:{
      rtcAnte:async(id,amount,mode,ref)=>{
        entries.push(ref.referenceId)
        if(entries.length===2){signalEntryStarted();await finishEntry}
      },rtcBurnLog:async()=>{},rtcPrizeCredit:async()=>{}
    }}})
  const mode=load('services/modeController').ModeController
  const settlementCalls=[]
  const settle=mode.settleRound.bind(mode)
  mode.settleRound=async state=>{settlementCalls.push(state.roundId);return settle(state)}
  const handlers=load('sockets/index'); handlers.default(io)
  await new Promise(resolve=>http.listen(0,'127.0.0.1',resolve))
  const url='http://127.0.0.1:'+http.address().port
  const token=i=>modules['utils/jwt'].generateToken({id:ids[i],sid:createHash('sha256').update(ids[i]).digest('hex')})
  const connect=async(i,spectator=false)=>{
    const socket=client(url,{auth:{token:token(i)},transports:['websocket'],reconnection:false,forceNew:true})
    await once(socket,'connect')
    const initial=once(socket,'initialGameState')
    socket.emit('joinTable',{tableId,userId:ids[i],spectator})
    await initial
    return socket
  }
  const waitState=(socket,predicate,timeout=4000)=>new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{socket.off('gameStateUpdate',listener);reject(Error('Timed out waiting for round state'))},timeout)
    const listener=s=>{if(predicate(s)){clearTimeout(timer);socket.off('gameStateUpdate',listener);resolve(s)}}
    socket.on('gameStateUpdate',listener)
  })
  async function fixture(players,currentPlayerIndex){
    table.players=players;table.currentPlayerCount=players.length
    let state=await game.initializeGame(table,players)
    assert.equal(state.status,'in-progress')
    assert(!state.players.some(p=>p.startingHandValue===41))
    state=await mode.applyRoundEntryEconomy(state)
    state.currentPlayerIndex=currentPlayerIndex;state.deck=state.deck.slice(0,1)
    state.revision=(await game.loadGameState(tableId))?.revision
    await game.saveGameState(state)
    return state
  }
  const state=await fixture([{userId:ids[0],username:users[0].username,seat:0,isAI:false},{userId:ids[1],username:'AI',seat:1,isAI:true}],0)
  const human=await connect(0)
  const ready=waitState(human,s=>s.roundReadyDeadline && s.roundSettlementStatus==='settled')
  human.emit('drawCard',{tableId,source:'deck',expectedRevision:state.revision})
  human.emit('drawCard',{tableId,source:'deck',expectedRevision:state.revision})
  const ended=await ready
  assert.equal(ended.roundEndedBy,'DECK_EMPTY');assert.deepEqual(ended.roundReadyPlayerIds,[ids[1]])
  const transitionKey='lock:round-transition:'+tableId
  memory.set(transitionKey,'competing-worker')
  const next=waitState(human,s=>s.status==='in-progress' && s.revision>ended.revision)
  const allReady=waitState(human,s=>s.roundReadyPlayerIds?.length===2)
  human.emit('putIn',{tableId,expectedRevision:ended.revision})
  human.emit('putIn',{tableId,expectedRevision:ended.revision})
  const locked=await allReady
  human.emit('putIn',{tableId,expectedRevision:locked.revision})
  await new Promise(resolve=>setTimeout(resolve,100))
  assert.equal((await game.loadGameState(tableId)).revision,locked.revision)
  memory.delete(transitionKey)
  await entryStarted
  // A repeat ready packet while next-hand entry is pending must not invalidate its revision.
  human.emit('putIn',{tableId,expectedRevision:locked.revision})
  await new Promise(resolve=>setTimeout(resolve,100))
  assert.equal((await game.loadGameState(tableId)).revision,locked.revision)
  releaseEntry()
  const second=await next
  const persisted=await game.loadGameState(tableId)
  assert.notEqual(persisted.roundId,state.roundId);assert.equal(second.turn,1)
  assert.equal(second.roundId,persisted.roundId);assert.equal(second.currentDealerIndex,1)
  assert.equal(persisted.roundReadyDeadline,null);assert.deepEqual(persisted.roundReadyPlayerIds,[])
  assert.deepEqual(settlementCalls,[state.roundId])
  assert.equal(settled.length,1);assert.equal(entries.length,2)
  assert.equal(persisted.players.length,2);assert(!second.deck && !second.players[1].hand)
  const staleReady=once(human,'gameError')
  human.emit('putIn',{tableId,expectedRevision:locked.revision})
  await staleReady
  assert.equal((await game.loadGameState(tableId)).roundId,persisted.roundId)
  assert.deepEqual(settlementCalls,[state.roundId])
  assert.equal(entries.length,2)
  console.log('PASS human versus AI deck exhaustion, duplicate draw and ready, one settlement and one next entry')
  human.disconnect()
  table.isPromo=true;table.isPrivate=true;table.minPlayers=4;users[2].role='admin'
  const promo=await fixture(['d','e','f','1'].map((id,seat)=>({userId:id.repeat(24),username:'Bot'+seat,seat,isAI:true})),0)
  modules['game/aiPlayer'].getAIPlayerAction=()=>({type:'draw',payload:{source:'deck'}})
  const viewer=await connect(2,true)
  const promoReady=await waitState(viewer,s=>s.roundReadyDeadline && s.roundSettlementStatus==='settled')
  assert.equal(promoReady.roundReadyPlayerIds.length,4)
  const remaining=Math.max(0,promoReady.roundReadyDeadline-Date.now())
  setTimeout(()=>memory.set(transitionKey,'competing-worker'),Math.max(0,remaining-150))
  setTimeout(()=>memory.delete(transitionKey),remaining+100)
  const promoNext=await waitState(viewer,s=>s.status==='in-progress'&&s.revision>promoReady.revision,25000)
  assert.equal(promoNext.turn,1);assert.notEqual((await game.loadGameState(tableId)).roundId,promo.roundId)
  // Promotional rounds settle for display without creating a financial match record.
  assert.equal(settled.length,1);assert.equal(entries.length,2)
  assert.deepEqual(settlementCalls,[state.roundId,promo.roundId])
  assert.notEqual(promoNext.roundId,promoReady.roundId)
  // Phase 2 exposes the bottom bot's hand to an authorized promo viewer by default.
  assert(!promoNext.deck && promoNext.players[0].hand && promoNext.players.slice(1).every(p=>!p.hand))
  assert.equal(promoNext.promo.bottomUserId,promoNext.players[0].userId)
  table.promoRevealAll=true;table.promoCleanRecording=true
  const revealed=once(viewer,'gameStateUpdate')
  viewer.emit('presenceHeartbeat',{revision:-1})
  const revealView=await revealed
  assert(revealView.players.every(p=>p.hand)&&!revealView.deck&&revealView.promo.cleanRecording)
  table.promoRevealAll=false;table.promoCleanRecording=false
  const denied=client(url,{auth:{token:token(1)},transports:['websocket'],reconnection:false,forceNew:true})
  await once(denied,'connect')
  const spectatorError=once(denied,'gameError')
  denied.emit('joinTable',{tableId,spectator:true})
  assert.match((await spectatorError).message,/Admin access/)
  denied.disconnect()
  console.log('PASS all-AI promotional table advances after readiness deadline')
  viewer.disconnect()

  // Exercise the normal readiness timeout with a disconnected human and an explicit departure.
  table.isPromo=false;table.isPrivate=false;table.minPlayers=2;users[2].role='user'
  const occupancy={}
  const leaving=new Set()
  const players=ids.slice(0,3).map((userId,seat)=>({userId,username:users[seat].username,seat,isAI:false}))
  players.push({userId:'8'.repeat(24),username:'Bot',seat:3,isAI:true})
  for(const player of players)occupancy[player.userId]=JSON.stringify(player)
  Object.assign(inMemory,{
    hGetAll:async()=>({...occupancy}),
    hDel:async(_key,id)=>Number(delete occupancy[id]),
    hSet:async()=>1,
    sAdd:async(_key,id)=>leaving.add(id),
    sMembers:async()=>[...leaving],
    del:async key=>key.endsWith(':leaving')?leaving.clear():Number(memory.delete(key)),
  })
  modules['models/Table'].findOneAndUpdate=async(query)=>{
    const id=String(query['players.userId'])
    if(!table.players.some(p=>p.userId===id))return null
    table.players=table.players.filter(p=>p.userId!==id)
    table.currentPlayerCount--
    return table
  }
  const mixed=await fixture(players,0)
  const [staying,interrupted,departing]=await Promise.all([connect(0),connect(1),connect(2)])
  const ack=once(departing,'ackLeaveRequest')
  departing.emit('requestLeaveTable',{tableId,expectedRevision:mixed.revision})
  await ack
  interrupted.disconnect()
  const mixedReady=waitState(staying,s=>s.roundReadyDeadline && s.roundSettlementStatus==='settled')
  staying.emit('drawCard',{tableId,source:'deck',expectedRevision:mixed.revision})
  const completed=await mixedReady
  const readyHuman=waitState(staying,s=>s.roundReadyPlayerIds?.includes(ids[0]))
  staying.emit('putIn',{tableId,expectedRevision:completed.revision})
  const readyState=await readyHuman
  const readyDeparture=waitState(staying,s=>s.roundReadyPlayerIds?.includes(ids[2]))
  departing.emit('putIn',{tableId,expectedRevision:readyState.revision})
  await readyDeparture
  const nextMixed=await waitState(staying,s=>s.status==='in-progress'&&s.roundId!==mixed.roundId,30000)
  assert.deepEqual(nextMixed.players.map(p=>p.userId),[ids[0],players[3].userId])
  assert.equal(table.currentPlayerCount,2)
  assert.deepEqual(Object.keys(occupancy).sort(),[ids[0],players[3].userId].sort())
  assert.equal(leaving.size,0)
  assert.equal(settled.length,2);assert.equal(entries.length,6)
  console.log('PASS Run It Back removes disconnected and departing humans, retains ready human and AI, and posts one next entry')
  staying.disconnect();departing.disconnect()

  const replacementPlayers=[players[0],players[1],{...players[3],seat:2}]
  for(const player of replacementPlayers)occupancy[player.userId]=JSON.stringify(player)
  const replacement=await fixture(replacementPlayers,0)
  const [firstHuman,secondHuman]=await Promise.all([connect(0),connect(1)])
  const replacementReady=waitState(firstHuman,s=>s.roundReadyDeadline&&s.roundSettlementStatus==='settled')
  firstHuman.emit('drawCard',{tableId,source:'deck',expectedRevision:replacement.revision})
  const replacementEnd=await replacementReady
  const firstReady=waitState(firstHuman,s=>s.roundReadyPlayerIds?.includes(ids[0]))
  firstHuman.emit('putIn',{tableId,expectedRevision:replacementEnd.revision})
  const firstReadyState=await firstReady
  const humanOnly=waitState(firstHuman,s=>s.status==='in-progress'&&s.roundId!==replacement.roundId)
  secondHuman.emit('putIn',{tableId,expectedRevision:firstReadyState.revision})
  assert.deepEqual((await humanOnly).players.map(p=>p.userId),ids.slice(0,2))
  assert.deepEqual(table.players.map(p=>p.seat),[0,1])
  assert.equal(table.currentPlayerCount,2)
  assert(!occupancy[players[3].userId])
  assert.equal(settled.length,3);assert.equal(entries.length,10)
  console.log('PASS two ready humans replace the AI at the next hand without losing seat indexes')
  firstHuman.disconnect();secondHuman.disconnect()
}

async function run(){
  if(process.argv.includes('--redis')) await startRedis()
  modules['config/redis']={redisClient}
  load('constants/roles')
  load('domain/gameMode')
  load('config/economy')
  if(mongo){
    assert(!browser && process.argv.includes('--redis'))
    Object.assign(users[2],{email:'fixture@example.invalid',passwordHash:require('bcryptjs').hashSync(loginPassword,4)})
    await startMongo()
  }
  for(const file of ['constants/roles','utils/vip','domain/gameMode','utils/jwt','utils/playerSession','middleware/auth',
    'game/deck','game/gameEngine','game/views','game/aiPlayer','services/seatAdmissionService','services/quickPlayService','sockets/access'])load(file)
  if(runItBack) return verifyRunItBack()
  if(!browser){
    routes()
    app.use('/api/tables',load('routes/tableRoutes').default)
    if (!mongo) {
      const emptyQuery = { sort(){return this}, select(){return this}, lean(){return null} };
      modules['models/Match']={countDocuments:()=>0,findOne:()=>emptyQuery};
      modules['models/AnalyticsEvent']={findOne:()=>emptyQuery};
      app.use('/api/lobby',load('routes/lobbyRoutes').default);
    }
  }
  const quick=modules['services/quickPlayService']
  const admission=modules['services/seatAdmissionService']
  const {GameMode}=modules['domain/gameMode']
  assert.equal(admission.requiredAdmissionBalance(5,GameMode.FREE_RTC_TABLE),20000)
  assert.equal(admission.requiredAdmissionBalance(5),20000)
  assert.equal(admission.requiredAdmissionBalance(5,GameMode.PRIVATE_USD_TABLE),20)
  assert.equal(admission.requiredAdmissionBalance(5,GameMode.RTC_TOURNAMENT),5000)
  assert.equal(admission.requiredAdmissionBalance(5,GameMode.RTC_SATELLITE),5000)
  assert.equal(admission.resolveBalanceForMode({rtcBalance:3999,availableBalance:1000000,usdBalance:1000000},GameMode.FREE_RTC_TABLE),3999)
  const crib=(id,count,extra={})=>({_id:id,stake:5,mode:'FREE_RTC_TABLE',status:'waiting',
    currentPlayerCount:count,maxPlayers:4,...extra})
  const candidates=[crib('b',3),crib('a',3),crib('c',2),crib('d',4),
    crib('private',3,{isPrivate:true}),crib('crew',3,{crewId:'crew'}),
    crib('contest',3,{mode:'USD_CONTEST'}),crib('tournament',3,{mode:'RTC_TOURNAMENT'}),
    crib('satellite',3,{mode:'RTC_SATELLITE'}),crib('promo',3,{isPromo:true}),crib('empty',0)]
  assert.deepEqual(quick.getQuickPlayCandidates(candidates,{availableRtc:200000}).map(t=>t._id),['a','b','c','empty'])
  assert.deepEqual(quick.getQuickPlayCandidates([...candidates].reverse(),{availableRtc:200000}).map(t=>t._id),['a','b','c','empty'])
  assert.equal(quick.pickQuickPlayTable([crib('low',1,{stake:1}),crib('high',3,{stake:50})],{availableRtc:200000}).table._id,'high')
  assert.equal(quick.pickQuickPlayTable([crib('low',2,{stake:1}),crib('high',2,{stake:50})],{availableRtc:200000}).table._id,'low')
  assert.equal(quick.pickQuickPlayTable([crib('low',2,{stake:1}),crib('high',2,{stake:50})],{beginnerMode:false,availableRtc:200000}).table._id,'high')
  assert.deepEqual(quick.getQuickPlayCandidates(candidates),[])
  assert.deepEqual(quick.getQuickPlayCandidates(candidates,{availableRtc:NaN}),[])
  const priced = [crib('low',1,{stake:1}),crib('high',3,{stake:5})]
  assert.equal(quick.pickQuickPlayTable(priced,{availableRtc:3999}).table,null)
  assert.equal(quick.pickQuickPlayTable(priced,{availableRtc:4000,beginnerMode:false}).table._id,'low')
  assert.equal(quick.pickQuickPlayTable(priced,{availableRtc:20000}).table._id,'high')
  console.log('PASS affordability before fill-first ranking, exact admission buffer, and minimum balance')
  console.log('PASS fill-first ranking, stable identity, beginner preference and restricted crib exclusion')
  const handlers=load('sockets/index')
  handlers.default(io)
  const game=modules['game/gameEngine']
  const token=i=>modules['utils/jwt'].generateToken({id:ids[i],sid:createHash('sha256').update(ids[i]).digest('hex')})
  let state
  do {state=await game.initializeGame(table,table.players)}
  while(state.status!=='in-progress'||state.players.some(p=>p.startingHandValue===41||game.findFirstMandatorySpread(p.hand)) || game.findFirstMandatorySpread([...state.players[1].hand,state.deck[0]]) || game.findFirstMandatorySpread([...state.players[1].hand,state.deck.at(-1)]))
  await game.saveGameState(state)
  const copies=await Promise.all(Array.from({length:12},()=>game.loadGameState(tableId)))
  const results=await Promise.allSettled(copies.map(s=>game.saveGameState(s)))
  assert.equal(results.filter(x=>x.status==='fulfilled').length,1)
  console.log('PASS one of twelve concurrent snapshots committed')
  state=await game.loadGameState(tableId)
  const port=browser?45189:0
  await new Promise(resolve=>http.listen(port,'127.0.0.1',resolve))
  const url='http://127.0.0.1:'+http.address().port
  if(browser){
    await require('../../frontend/phase1/browser.cjs')(http,{tableId,token:token(1),user:{_id:ids[1],username:'Fixture1',email:'test@example.invalid'}})
    return stop(0)
  }
  await verifyRoutes(url)
  if(!mongo) {
    const model=modules['models/Table']
    const preferred=crib('d'.repeat(24),3)
    const fallback=crib('e'.repeat(24),2)
    const cheaper=crib('a'.repeat(24),1,{stake:1})
    const checked=[]
    model.find=q=>({select:()=>[preferred,fallback]})
    model.findOne=q=>({select:()=>{
      checked.push(q._id)
      assert.equal(q.mode,'FREE_RTC_TABLE')
      assert.deepEqual(q.isPrivate,{$ne:true})
      assert.deepEqual(q.isPromo,{$ne:true})
      return q._id===fallback._id?fallback:null
    }})
    const result=await fetch(url+'/api/tables/quick-seat',{method:'POST',
      headers:{'content-type':'application/json',authorization:'Bearer '+token(0)},body:JSON.stringify({mode:'FREE_RTC_TABLE'})})
    assert.equal(result.status,200)
    assert.equal((await result.json()).tableId,fallback._id)
    assert.deepEqual(checked,[preferred._id,fallback._id])
    availableRtc=19999
    const denied=await fetch(url+'/api/tables/quick-seat',{method:'POST',
      headers:{'content-type':'application/json',authorization:'Bearer '+token(0)},body:JSON.stringify({mode:'FREE_RTC_TABLE'})})
    assert.equal(denied.status,403)
    assert.equal((await denied.json()).code,'INSUFFICIENT_RTC_BALANCE')
    availableRtc=20000
    const exact=await fetch(url+'/api/tables/quick-seat',{method:'POST',
      headers:{'content-type':'application/json',authorization:'Bearer '+token(0)},body:JSON.stringify({mode:'FREE_RTC_TABLE'})})
    assert.equal(exact.status,200)
    model.find=()=>({select:()=>[preferred,cheaper]})
    model.findOne=q=>({select:()=>q._id===cheaper._id?cheaper:null})
    availableRtc=4000
    const cheapResult=await fetch(url+'/api/tables/quick-seat',{method:'POST',
      headers:{'content-type':'application/json',authorization:'Bearer '+token(0)},body:JSON.stringify({mode:'FREE_RTC_TABLE'})})
    assert.equal(cheapResult.status,200)
    assert.equal((await cheapResult.json()).tableId,cheaper._id)
    const explicit = await fetch(url+'/api/tables/seat-by-stake',{method:'POST',
      headers:{'content-type':'application/json',authorization:'Bearer '+token(0)},body:JSON.stringify({stake:5})})
    assert.equal(explicit.status,403)
    model.find=()=>({select:()=>({lean:()=>[preferred,cheaper]})})
    const activation=await fetch(url+'/api/lobby/activation',{headers:{authorization:'Bearer '+token(0)}})
    assert.equal(activation.status,200)
    const recommendations=await activation.json()
    assert.equal(recommendations.quickPlay.table._id,cheaper._id)
    assert.deepEqual(recommendations.recommendedTables.map(item=>item.table._id),[cheaper._id])
    availableRtc=3999
    const emptyActivation=await fetch(url+'/api/lobby/activation',{headers:{authorization:'Bearer '+token(0)}})
    const emptyRecommendations=await emptyActivation.json()
    assert.equal(emptyRecommendations.quickPlay,null)
    assert.deepEqual(emptyRecommendations.recommendedTables,[])
    availableRtc=200000
    console.log('PASS HTTP insufficient balance, exact admission buffer and cheaper available crib')
    console.log('PASS lobby initial and fallback recommendations contain only affordable rooms')
    delete model.find
    delete model.findOne
    console.log('PASS Quick Join HTTP recommendation falls back when preferred seat disappears')
  }

  const connect=t=>client(url,{auth:{token:t},transports:['websocket'],reconnection:false,forceNew:true})
  const join=async i=>{
    const s=connect(token(i))
    await once(s,'connect')
    const result=once(s,'initialGameState')
    s.emit('joinTable',{tableId,userId:ids[i],username:'fake'})
    const view=await result
    assert.equal(view.players[i].username,users[i].username)
    assert(!view.deck && view.players[i].hand && view.players.every((p,index)=>index===i||!p.handOrder))
    return [s,view]
  }
  await once(connect(null),'connect_error')
  await once(connect(require('jsonwebtoken').sign({id:ids[0]},secret,{expiresIn:-1})),'connect_error')
  const outsider=connect(token(2))
  await once(outsider,'connect')
  async function deny(s,event,payload){
    const error=once(s,'gameError')
    s.emit(event,{tableId,...payload})
    await error
  }
  await deny(outsider,'requestInitialGameState')
  await deny(outsider,'joinTable',{userId:ids[0]})
  await privacy(true)
  await deny(outsider,'joinTable',{})
  await privacy(false)
  console.log('PASS missing and expired JWT, unauthorized recovery, forged join and private invite denial')
  if(!mongo && !process.argv.includes('--redis')) {
    const model=modules['models/Table']
    const originalFindById=model.findById
    const preferred=crib('d'.repeat(24),3,{players:[],__v:0})
    const stale=crib('e'.repeat(24),3,{players:[],__v:0})
    const fallback=crib('f'.repeat(24),2,{stake:1,players:[],__v:0})
    const reads=[]
    model.find=()=>[preferred,stale,fallback]
    model.findById=id=>{
      reads.push(id)
      if(id===preferred._id)return query(preferred)
      if(id===stale._id)return query({...stale,currentPlayerCount:4})
      if(id===fallback._id)return query({...fallback,currentPlayerCount:4})
      return originalFindById(id)
    }
    availableRtc=3999
    const balanceError=once(outsider,'gameError')
    outsider.emit('joinTable',{tableId:preferred._id,quickJoin:true})
    assert.match((await balanceError).message,/Insufficient RTC balance/)
    assert.deepEqual(reads,[preferred._id])
    assert.equal(preferred.currentPlayerCount,3)
    assert.equal(fallback.currentPlayerCount,2)
    const directError=once(outsider,'gameError')
    outsider.emit('joinTable',{tableId:preferred._id})
    assert.equal((await directError).message,'Insufficient RTC balance to join this table.')
    assert.equal(preferred.currentPlayerCount,3)
    assert.equal(fallback.currentPlayerCount,2)
    availableRtc=200000
    reads.length=0
    console.log('PASS changed balance blocks requested and fallback room before admission')
    const heldKey='lock:admission:'+preferred._id
    redisClient.set(heldKey,'other-worker',{NX:true,EX:30})
    const error=once(outsider,'gameError')
    outsider.emit('joinTable',{tableId:preferred._id,quickJoin:true})
    assert.equal((await error).message,'No open tables available right now.')
    assert.deepEqual(reads,[preferred._id,stale._id,fallback._id])
    assert.equal(redisClient.get(heldKey),'other-worker')
    assert.equal(redisClient.get('lock:admission:'+stale._id),undefined)
    assert.equal(redisClient.get('lock:admission:'+fallback._id),undefined)
    Object.assign(fallback,{minPlayers:4,players:ids.slice(0,2).map((userId,seat)=>({userId,seat,isAI:false})),
      save:async()=>{fallback.__v++}})
    const unavailableFindById=model.findById
    model.findById=id=>id===fallback._id?query(fallback):unavailableFindById(id)
    redisClient.hSet=async()=>{}
    redisClient.hGetAll=async()=>({})
    modules['models/User'].find=()=>query(users)
    const walletService=modules['services/walletProvisioningService']
    const originalWallet=walletService.ensureWalletForUser
    let walletReads=0
    walletService.ensureWalletForUser=()=>({rtcBalance:++walletReads===1?20000:3999})
    const admissionError=once(outsider,'gameError')
    outsider.emit('joinTable',{tableId:preferred._id,quickJoin:true})
    assert.match((await admissionError).message,/Insufficient RTC balance/)
    assert.equal(walletReads,2)
    assert.equal(fallback.currentPlayerCount,2)
    assert.equal(redisClient.get('lock:admission:'+fallback._id),undefined)
    walletService.ensureWalletForUser=originalWallet
    console.log('PASS balance revalidated under admission lock before any seating or ante')
    availableRtc=20000
    const expensive=crib('9'.repeat(24),3,{stake:10})
    const nowUnaffordable=crib('8'.repeat(24),3,{players:[],__v:0})
    const lastFindById=model.findById
    model.findById=id=>id===nowUnaffordable._id?query(nowUnaffordable):lastFindById(id)
    model.find=()=>Object.assign([expensive,preferred,stale,fallback,nowUnaffordable], {select:()=>[expensive,preferred,stale,fallback,nowUnaffordable]})
    model.findOne=q=>({select:()=>q._id===preferred._id?preferred:null})
    const recommendation=await fetch(url+'/api/tables/quick-seat',{method:'POST',
      headers:{'content-type':'application/json',authorization:'Bearer '+token(2)},body:JSON.stringify({mode:'FREE_RTC_TABLE'})})
    assert.equal(recommendation.status,200)
    const selected=await recommendation.json()
    assert.equal(selected.tableId,preferred._id)
    const update=once(outsider,'tableUpdate')
    const duplicate=connect(token(2))
    await once(duplicate,'connect')
    const duplicateError=once(duplicate,'gameError')
    const userKey='lock:admission-user:'+ids[2]
    let allowWalletRead, enteredWalletRead;
    const firstWalletRead=new Promise(resolve=>{enteredWalletRead=resolve})
    const pausedWallet=new Promise(resolve=>{allowWalletRead=resolve})
    let concurrentWalletReads=0
    walletService.ensureWalletForUser=async()=>{
      if (++concurrentWalletReads === 1) {
        enteredWalletRead(); await pausedWallet; return {rtcBalance:20000};
      }
      return originalWallet();
    }
    outsider.emit('joinTable',{tableId:selected.tableId,quickJoin:true})
    await firstWalletRead
    const userLockOwner=redisClient.get(userKey)
    assert.ok(userLockOwner)
    duplicate.emit('joinTable',{tableId:fallback._id,quickJoin:true})
    assert.match((await duplicateError).message,/Join already in progress/)
    assert.equal(redisClient.get(userKey),userLockOwner)
    assert.equal(fallback.currentPlayerCount,2)
    availableRtc=4000
    allowWalletRead()
    duplicate.disconnect()
    const joined=await update
    walletService.ensureWalletForUser=originalWallet
    console.log('PASS simultaneous same-player joins admit only one socket')
    assert.equal(joined.table._id,fallback._id)
    assert.equal(fallback.currentPlayerCount,3)
    assert.equal(fallback.players.filter(p=>String(p.userId)===ids[2]).length,1)
    assert.equal(fallback.players.find(p=>String(p.userId)===ids[2]).seat,2)
    assert.equal(fallback.__v,1)
    assert.equal(nowUnaffordable.currentPlayerCount,3)
    assert.equal(redisClient.get('lock:admission:'+nowUnaffordable._id),undefined)
    assert.ok(concurrentWalletReads >= 3)
    assert.equal(preferred.currentPlayerCount,3)
    assert.equal(redisClient.get(heldKey),'other-worker')
    console.log('PASS Quick Join admits the player to the next eligible crib under its own lock')
    delete redisClient.hSet
    delete redisClient.hGetAll
    delete modules['models/User'].find
    memory.delete(heldKey)
    model.findById=originalFindById
    delete model.find
    delete model.findOne
    availableRtc=200000
    console.log('PASS Quick Join skips locked and newly full candidates without releasing another worker lock')
  }

  const [[a,first],[b,second]]=await Promise.all([join(0),join(1)])
  assert(!first.players[1].hand && !second.players[0].hand)
  const move={tableId,source:'deck',expectedRevision:first.revision}
  await deny(a,'drawCard',{...move,userId:ids[1]})
  await deny(a,'drawCard',move)
  await deny(b,'drawCard',{...move,source:'other'})
  const updates=Promise.all([once(a,'gameStateUpdate'),once(b,'gameStateUpdate'),once(b,'gameError')])
  b.emit('drawCard',move); b.emit('drawCard',move)
  const [opponent,own]=await updates
  assert.equal(own.players[1].hand.length,6)
  assert.equal(opponent.players[1].handCount,6)
  assert(!opponent.deck && !opponent.players[1].hand && !opponent.lastAction.payload.card)
  await deny(b,'drawCard',move)
  assert.equal((await game.loadGameState(tableId)).deck.length,29)
  console.log('PASS private draw, turn ownership, duplicate and stale commands')
  const nested=once(a,'tableUpdate')
  await modules['sockets/access'].publish(io,tableId,'tableUpdate',{table,gameState:await game.loadGameState(tableId)})
  assert(!(await nested).gameState.players[1].hand)
  const [duplicate,copy]=await join(0)
  a.disconnect()
  assert.equal(copy.turnExpiresAt,first.turnExpiresAt)
  assert(!copy.players[1].hand)
  b.disconnect()
  const [resume,restored]=await join(1)
  assert.deepEqual(restored.players[1].hand,own.players[1].hand)
  assert.equal(restored.revision,own.revision)
  console.log('PASS nested update, duplicate tab, interruption and recovery on both turns')
  const receipt=once(duplicate,'gameStateUpdate')
  const card=restored.players[1].hand.find(c=>!game.findFirstMandatorySpread(restored.players[1].hand.filter(x=>x!==c)))
  if(game.findFirstMandatorySpread(restored.players[1].hand)){
    // A legal spread is mandatory. Exercise it before discarding.
    const spread=once(resume,'gameStateUpdate')
    resume.emit('spread',{tableId,cards:game.findFirstMandatorySpread(restored.players[1].hand),expectedRevision:restored.revision})
    Object.assign(restored,await spread)
    await receipt
  }
  const next=once(resume,'gameStateUpdate')
  const held=restored.players[1].hand[0]
  resume.emit('discardCard',{tableId,card:{...held,value:999},expectedRevision:restored.revision})
  const after=await next
  assert.equal(after.currentPlayerIndex,0)
  assert.equal(after.discardPile.at(-1).value,held.value)
  const result=once(resume,'roundResult')
  duplicate.emit('drop',{tableId,expectedRevision:after.revision})
  await result
  const [again,ended]=await join(0)
  assert.equal(ended.status,'round-end')
  assert(!ended.deck && !ended.roundSettlementReference)
  if(ended.roundWinnerId!==ids[1])assert(!ended.players[1].hand)
  console.log('PASS canonical discard, atomic turn advance, completion and rejoin')
  const httpAuth=async()=> {
    let status=200
    await modules['middleware/auth'].default({baseUrl:'/api/tables',header:()=>token(0)},
      {status(n){status=n;return {json(){}}}},()=>{status=204})
    return status
  }
  assert.equal(await httpAuth(),204)
  users[0].refreshSessions=[]
  if(mongo)await modules['models/User'].default.updateOne({_id:ids[0]},{$set:{refreshSessions:[]}})
  assert.equal(await httpAuth(),401)
  const disconnected=once(again,'disconnect')
  again.emit('requestInitialGameState',{tableId})
  await disconnected
  console.log('PASS HTTP middleware and live socket revocation')
  {
    const restart={...state,revision:(await game.loadGameState(tableId)).revision,turnExpiresAt:Date.now()-1}
    await game.saveGameState(restart)
    if(!mongo)modules['models/Table'].find=()=>({select:()=>({lean:()=>[table]})})
    const advanced=once(resume,'gameStateUpdate')
    const expiryKey='lock:turn-expiration:'+tableId
    await redisClient.set(expiryKey,'competing-worker',{NX:true,EX:5})
    if(redisClient===inMemory){
      const originalEval=inMemory.eval
      inMemory.eval=function(script,options){
        const [key]=options.keys
        const [,next]=options.arguments
        if(key===`game:${tableId}`&&next&&JSON.parse(next).turn===restart.turn+1){
          // Another worker commits a same-turn revision immediately before the timeout write.
          const competing=JSON.parse(memory.get(key))
          competing.revision++
          memory.set(key,JSON.stringify(competing))
          inMemory.eval=originalEval
        }
        return originalEval(script,options)
      }
    }
    await handlers.resumeGames(io)
    await handlers.resumeGames(io)
    setTimeout(async()=>{
      if(redisClient===inMemory)memory.delete(expiryKey)
      else await redisClient.del(expiryKey)
    },150)
    const recovered=await advanced
    assert.equal(recovered.turn,state.turn+1)
    assert.equal(recovered.currentPlayerIndex,0)
    assert(!recovered.deck && !recovered.players[0].hand)
    console.log('PASS repeated startup recovery of overdue turn after lock contention'+(redisClient===inMemory?' and revision conflict':''))
  }
  if(!mongo){
    duplicate.disconnect();resume.disconnect()
    users[0].refreshSessions=[{tokenHash:createHash('sha256').update(ids[0]).digest('hex'),expiresAt:new Date(Date.now()+600000)}]
    for(const count of [3,4]){
      table.players=ids.slice(0,count).map((userId,seat)=>({userId,seat,isAI:false,username:users[seat].username}))
      let session
      do {session=await game.initializeGame(table,table.players)}
      while(session.status!=='in-progress'||session.players.some(p=>p.startingHandValue===41))
      session.revision=(await game.loadGameState(tableId)).revision
      await game.saveGameState(session)
      const joined=await Promise.all(table.players.map((_,i)=>join(i)))
      for(const [i,[,view]] of joined.entries()){
        assert.equal(view.players.length,count)
        assert.equal(view.revision,session.revision)
        assert(view.players.every((p,index)=>index===i?!!p.hand:!p.hand))
      }
      const acting=session.currentPlayerIndex
      joined[acting][0].disconnect()
      const [reconnected,view]=await join(acting)
      assert.deepEqual(view.players[acting].hand,joined[acting][1].players[acting].hand)
      assert.equal(view.turnExpiresAt,session.turnExpiresAt)
      for(const [socket] of joined)socket.disconnect()
      reconnected.disconnect()
      console.log(`PASS ${count}-human concurrent seat recovery, private hands and active-turn interruption`)
    }
  }
}
async function stop(code){
  io.close()
  if(db?.connection.readyState===1){
    await db.connection.db.admin().command({shutdown:1,force:true}).catch(()=>{})
    await db.disconnect()
  }
  if(mongoChild)await Promise.race([new Promise(r=>mongoChild.once('exit',r)),new Promise(r=>setTimeout(r,5000))])
  if(redisClient.isReady)await redisClient.sendCommand(['SHUTDOWN','NOSAVE']).catch(()=>{})
  if(child)child.kill()
  process.exit(code)
}
run().then(()=>{if(!browser)return stop(0)}).catch(e=>{console.error(e);return stop(1)})
process.on('SIGINT',()=>stop(0))

