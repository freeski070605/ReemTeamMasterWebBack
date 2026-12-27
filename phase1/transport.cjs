// Only the listed application modules run. No app startup, dotenv, shared databases or payment clients.
const ts = require('typescript'), fs = require('fs'), path = require('path')
const { randomBytes, createHash } = require('crypto')
const { Server } = require('socket.io')
const { io: client } = require('../../frontend/node_modules/socket.io-client')
const assert = require('assert/strict')
const mongo=process.argv.includes('--mongo')
const browser = process.argv.includes('--browser')
const secret = randomBytes(32).toString('hex')
const tableId = randomBytes(12).toString('hex')
const ids = ['a','b','c'].map(x=>x.repeat(24))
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
    assert(!view.deck && view.players[i].hand && !view.players[1-i].handOrder)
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
  if(process.argv.includes('--redis')){
    const restart={...state,revision:(await game.loadGameState(tableId)).revision,turnExpiresAt:Date.now()-1}
    await game.saveGameState(restart)
    if(!mongo)modules['models/Table'].find=()=>({select:()=>({lean:()=>[table]})})
    const advanced=once(resume,'gameStateUpdate')
    await handlers.resumeGames(io)
    await handlers.resumeGames(io)
    const recovered=await advanced
    assert.equal(recovered.turn,state.turn+1)
    assert.equal(recovered.currentPlayerIndex,0)
    assert(!recovered.deck && !recovered.players[0].hand)
    console.log('PASS repeated startup recovery of overdue turn over Redis')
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

