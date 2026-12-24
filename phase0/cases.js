(async()=>{
const rows=[]
async function check(name,test){
 try{await test();rows.push('PASS '+name)}
 catch(e){rows.push('FAIL '+name+' | '+e.message)}
}
function ok(v,msg='assertion'){if(!v)throw Error(msg)}
async function rejects(p,re){try{await p}catch(e){ok(re.test(e.message),e.message);return}throw Error('accepted')}
const d=local('./deck'),g=local('./gameEngine'),m=local('mode'),f=local('./financialService').FinancialService
const deck=d.createDeck(), ids=a=>a.map(g.getCardId).sort().join()
const seats=[...'abcd'].map(userId=>({userId,username:userId,isAI:false}))
const state=await g.initializeGame({_id:'fixture'},seats,{dealerIndex:2})
await check('isolation',()=>ok(['process','fetch','require','WebSocket','XMLHttpRequest'].every(k=>!(k in globalThis))))
await check('40 distinct cards and values',()=>{
 ok(new Set(deck.map(g.getCardId)).size===40)
 for(const c of deck)ok(c.value===(c.rank==='Ace'?1:Number(c.rank)||10))
})
for(const n of [2,3,4])await check(n+' seats x 1000 deals',()=>{
 for(let i=0;i<1000;i++){
 const shuffled=d.shuffleDeck(deck),{remainingDeck:r,playerHands:h}=d.dealCards(shuffled,n)
 ok(h.length===n&&h.every((a,j)=>a.length===5&&a.every((c,k)=>c===shuffled[k*n+j])))
 ok(ids([...r,...h.flat()])===ids(deck)&&r.length===40-5*n)
 }
 ok(ids(deck)===ids(d.createDeck()))
})
await check('invalid seats and short deck',()=>{
 for(const [a,n] of [[deck,1],[deck,5],[[],2]]){let threw=false;try{d.dealCards(a,n)}catch{threw=true}ok(threw)}
})
const cards=s=>s.split(' ').map(x=>deck.find(c=>c.rank===x.slice(0,-1)&&c.suit[0]===x.at(-1)))
await check('sets runs hit and mixed suits',()=>{
 ok(g.isValidSpread(cards('AceH 2H 3H'))&&g.isValidSpread(cards('2H 2D 2S')))
 ok(!g.isValidSpread(cards('AceH 3S 7D'))&&g.canHitSpread(cards('AceH 2H 3H'),cards('4H')[0]))
})
await check('opening 11 45 47 50 and priority',()=>{
 const low='AceH AceD 2S 3C 4H',high='JackH QueenH KingD KingS JackC'
 const win=(...hands)=>g.checkForAutomaticWins(hands.map((h,i)=>({userId:String(i),hand:cards(h)})))
 ok(win(high,low).type==='AUTO_TRIPLE'&&win(high,low).winnerId==='1')
 ok(!win('JackH QueenH KingD KingS 5C'))
 for(const h of [high,'JackH QueenH KingD KingS 7C'])ok(win(h).type==='REGULAR')
})
await check('dealer clock and stakes',()=>ok(state.currentPlayerIndex===3&&state.pot===4&&state.turnExpiresAt-state.turnStartTime===60000&&state.discardPile.length===0))
await check('turn guards',async()=>{
 await rejects(g.playerDrawCard(state,'a'),/turn/i)
 await rejects(g.playerDiscardCard(state,'d',state.players[3].hand[0]),/draw/i)
 const s=await g.playerDrawCard(state,'d')
 ok(s.players[3].hand.length===6&&s.deck.length===19)
 await rejects(g.playerDrawCard(s,'d'),/already drew/)
 ok(g.nextTurn(s).currentPlayerIndex===0)
})
await check('discard pickup restriction',async()=>{
 const c=state.deck[0],s=await g.playerDrawCard({...state,deck:state.deck.slice(1),discardPile:[c]},'d','discard')
 ok(s.players[3].restrictedDiscardCard===g.getCardId(c))
 await rejects(g.playerDiscardCard(s,'d',c),/pick|same|drew|drawn/i)
})
const end={...state,status:'round-end',roundWinnerId:'a',roundEndedBy:'REGULAR',caughtDroppingPlayerId:'b'}
await check('gross settlement by end type',()=>{
 for(const [roundEndedBy,total] of Object.entries({REGULAR:4,REEM:7,AUTO_TRIPLE:10,CAUGHT_DROP:5,DECK_EMPTY:4}))
 ok(m.calculateRoundSettlement({...end,roundEndedBy}).winnerPayout===total)
})
await check('settled retry short circuit',async()=>{
 const s=await m.ModeController.settleRound({...end,roundSettlementStatus:'settled'})
 ok(s.roundSettlementStatus==='settled'&&!memory.size)
})
await check('R01 draw actor independent of client identity',()=>ok(!/playerDrawCard\(gameState, userId, source\)/.test(socketSource.split('socket.on("drawCard"')[1].split('socket.on(')[0]),'source forwards payload actor'))
await check('R02 room view excludes deck and other hands',async()=>{
 ok(socketSource.includes('publish(io, tableId, "gameStateUpdate", updatedGameState)'),'review changed projection')
 const view=JSON.parse(JSON.stringify(local('./views').snapshot(await g.playerDrawCard(state,'d'),'d')))
 ok(!view.deck&&!view.players[0].hand,'raw draw result contains deck and opponent hand')
})
await check('R03 AI hidden score invariance',()=>{
 const act=h=>local('ai').getAIPlayerAction(local('./views').observeAI({...state,currentPlayerIndex:0,players:[
 {...state.players[0],isAI:true,hand:cards('5C 7D'),hasDrawnAnyCard:true},
 {...state.players[1],hand:cards(h)}]},'a'),'a').type
 const a=act('KingH JackS'),b=act('2H 3S')
 ok(a===b,a+' vs '+b)
})
await check('AI observations and complete decisions ignore hidden permutations with seed 90210',()=>{
 const views=local('./views')
 const actor={...state.players[0],isAI:true,hasDrawnThisTurn:true,hand:cards('5C 7D JackH 4S')}
 const variant=(hand,deck)=>({...state,currentPlayerIndex:0,deck,players:[actor,
  {...state.players[1],hand,startingHandValue:g.calculateHandValue(hand),spreads:[cards('5H 5S 5D')]}]})
 const a=variant(cards('KingH JackS'),state.deck), b=variant(cards('2H 3S'),[...state.deck].reverse())
 const observe=s=>JSON.stringify(views.observeAI(s,'a'))
 const decide=s=>{seed=90210;return JSON.stringify(local('ai').getAIPlayerAction(views.observeAI(s,'a'),'a'))}
 ok(observe(a)===observe(b)&&decide(a)===decide(b))
 ok(!('deck' in views.observeAI(a,'a'))&&views.observeAI(a,'a').players[1].hand.length===0)
})
await check('spectators and unknown seats receive counts only',()=>{
 for(const id of [undefined,'unknown']){
  const view=JSON.parse(JSON.stringify(local('./views').snapshot(state,id)))
  ok(!view.deck&&view.players.every(p=>p.handCount===5&&!p.hand&&!p.handOrder&&!p.startingHandValue))
 }
})
await check('R04 stale snapshot cannot erase newer state',async()=>{
 await g.saveGameState(state)
 const a=await g.loadGameState('fixture'),b=await g.loadGameState('fixture')
 await g.saveGameState(await g.playerDrawCard(a,'d'))
 let rejected=false;try{await g.saveGameState(b)}catch(e){rejected=e.message.includes('Resync')}ok(rejected)
 ok((await g.loadGameState('fixture')).deck.length===19,'stale save restored 20 cards')
})
await check('R04 stable round reference through draw',async()=>{
 ok(m.getRoundReference(state)===m.getRoundReference(await g.playerDrawCard(state,'d')),'reference changed')
})
await check('R04 new rounds receive distinct identities',async()=>{
 const a=await g.initializeGame({_id:'fixture'},seats,{dealerIndex:2})
 const b=await g.initializeGame({_id:'fixture'},seats,{dealerIndex:2})
 ok(a.roundId&&b.roundId&&a.roundId!==b.roundId)
})
await check('R04 distinct opening rounds have distinct settlement references',()=>{
 ok(m.getSettlementReference({...end,roundId:'one'})!==m.getSettlementReference({...end,roundId:'two'}),'same reference')
})
await check('disconnect delegates seated leave',()=>ok(/socket\.on\("disconnect"[^]*?!socket\.isSpectator[^]*?await handlePlayerLeave/.test(socketSource)))
function reset(){ledger=[];failLedger=false;saved=0;wallet={usdBalance:0,availableBalance:0,lifetimeDeposits:0,pendingWithdrawals:0,save(){saved=this.usdBalance}}}
await check('deposit withdrawal pending and rejection',async()=>{
 reset();await f.deposit('a',10);await f.withdraw('a',3)
 await rejects(f.withdraw('a',8),/Insufficient/)
 for(const x of [0,-1,NaN,Infinity])await rejects(f.deposit('a',x),/positive/)
 ok(saved===7&&wallet.availableBalance===7&&wallet.pendingWithdrawals===3&&wallet.lifetimeDeposits===10&&ledger.length===2&&ledger[1].status==='pending')
})
await check('R05 ledger interruption preserves balance consistency',async()=>{
 reset();failLedger=true;await rejects(f.deposit('a',5),/interrupted/)
 ok(saved===0,'saved 5 with zero ledger rows')
})
await check('R06 completed provider receipt checked before deposit',()=>{
 const i=paymentSource.indexOf("'details.paymentId': paymentId")
 ok(i>=0&&paymentSource.slice(i).indexOf('if (existingTransaction)')>=0&&paymentSource.indexOf('FinancialService.deposit',i)>paymentSource.indexOf('if (existingTransaction)',i))
})
await check('R06 deposit recovery after ledger failure credits once',async()=>{
 reset();const ref={referenceType:'square_payment',referenceId:'fixture'}
 failLedger=true;await rejects(f.deposit('a',5,ref),/interrupted/)
 failLedger=false;await f.deposit('a',5,ref)
 ok(saved===5&&ledger.length===1,'service retry saved '+saved+' for one 5-unit reference')
})
await check('41 only before first draw',async()=>{
 const players=state.players.map(p=>p.userId!=='d'?p:{...p,startingHandValue:41,hand:cards('AceS JackH QueenH KingC KingD')})
 const s=await g.playerDeclare41({...state,players},'d')
 ok(s.roundEndedBy==='AUTO_TRIPLE'&&s.roundWinnerId==='d')
 players[3].hasDrawnAnyCard=true
 await rejects(g.playerDeclare41({...state,players},'d'),/first card/)
})
await check('mandatory spread and ace hold',()=>{
 ok(!g.findFirstMandatorySpread(cards('AceS AceD AceC 4H 7S')))
 ok(g.findFirstMandatorySpread(cards('2S 2D 2C 4H 7S')))
 ok(g.isValidSpread(cards('JackS QueenS KingS')))
})
await check('caught tie, hit lock and deck exhaustion',async()=>{
 const players=state.players.slice(0,2).map((p,i)=>({...p,hand:cards(i?'5S':'5D')}))
 const s={...state,players,currentPlayerIndex:0,currentDealerIndex:1,deck:[]}
 const tie=await g.playerDrop(s,'a')
 ok(tie.roundEndedBy==='CAUGHT_DROP'&&tie.roundWinnerId==='b')
 players[0].hitLockCounter=1
 await rejects(g.playerDrop(s,'a'),/hit-locked/)
 players[1].hand=cards('3S')
 const empty=await g.playerDrawCard(s,'a')
 ok(empty.roundEndedBy==='DECK_EMPTY'&&empty.roundWinnerId==='b')
})
await check('gross versus stake-adjusted example',()=>{
 const result=m.calculateRoundSettlement(end)
 ok(result.payouts.a===4&&result.payouts.a-end.lockedAntes.a===3)
})
await check('rejoin snapshot preserves deadline seat order and hand',async()=>{
 const drawn=await g.playerDrawCard({...state,tableId:'resume',revision:undefined},'d')
 await g.saveGameState(drawn)
 const resumed=await g.loadGameState('resume')
 ok(resumed.turnExpiresAt===drawn.turnExpiresAt&&resumed.players[resumed.currentPlayerIndex].userId==='d')
 ok(ids(resumed.players[3].hand)===ids(drawn.players[3].hand))
})
await check('settlement active lock suppresses concurrent posting',async()=>{
 const ref=m.getSettlementReference(end)
 memory.set('lock:round-settlement:fixture:'+ref,'locked')
 const result=await m.ModeController.settleRound(end)
 ok(result.roundSettlementStatus==='pending'&&result.roundSettlementReference===ref)
})
await check('RTC refill floor interval and above-floor timestamp',async()=>{
 reset()
 const rtc=local('./rtcEconomyService').RtcEconomyService
 ok(local('../config/economy').RTC_STARTING_BALANCE===10000)
 wallet.lastRtcRefill=new Date(0)
 wallet.rtcBalance=800
 await rtc.rtcRefill('a',new Date(86399999))
 ok(wallet.rtcBalance===800)
 await rtc.rtcRefill('a',new Date(86400000))
 ok(wallet.rtcBalance===1000&&ledger.length===2)
 ok(ledger[0].eventType==='RTC_REFILL'&&ledger[0].amount===200)
 ok(ledger[1].eventType==='SYSTEM_MINT'&&ledger[1].amount===200)
 wallet.rtcBalance=1200
 await rtc.rtcRefill('a',new Date(172800000))
 ok(wallet.rtcBalance===1200&&wallet.lastRtcRefill.getTime()===172800000&&ledger.length===2)
})
return JSON.stringify(rows)
})()

