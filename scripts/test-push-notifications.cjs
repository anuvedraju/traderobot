const {test}=require('node:test');
const assert=require('node:assert/strict');
const {SignalStore}=require('../src/plugins/telegramSignals/signalStore');
const {ProposalPush}=require('../src/plugins/telegramSignals/pushNotifications');
const token='ExpoPushToken[test-device]';
test('push queue persists, deduplicates, retries, checks receipts and removes uninstalled devices',async()=>{
 const store=new SignalStore(':memory:');
 const signal=store.create({telegramChatId:'1',telegramMessageId:'2',receivedAt:new Date().toISOString()});
 store.transition(signal.id,['RECEIVED'],'PARSED');
 const ready=store.transition(signal.id,['PARSED'],'PENDING_APPROVAL',{parsedSignal:{underlying:'NIFTY',strike:25150,optionType:'PE',entryType:'ABOVE',entryPrice:168},orderProposal:{id:'prepared',version:2,lots:1,order:{quantity:25,price:168.05,stoploss:2000}}});
 let calls=[];let fail=true;
 const request=async(url,body)=>{calls.push({url,body});if(fail)throw new Error('offline');return {data:{data:url.endsWith('getReceipts')?{ticket:{status:'error',details:{error:'DeviceNotRegistered'}}}:{status:'ok',id:'ticket'}}};};
 const push=new ProposalPush(store,request,async()=>({price:165.5,at:new Date().toISOString()}));assert.throws(()=>push.register('bad'));push.register(token);
 // Queue while worker paused so persistence can be inspected deterministically.
 push.closed=true;push.enqueue(ready);push.enqueue(ready);
 assert.equal(store.db.prepare('SELECT count(*) n FROM proposal_push').get().n,1);
 push.closed=false;await push.flush();assert.equal(store.db.prepare('SELECT attempts FROM proposal_push').get().attempts,1);
 fail=false;store.db.prepare('UPDATE proposal_push SET due=0').run();await push.flush();
 assert.equal(calls.at(-1).body.data.signalId,signal.id);assert.equal(calls.at(-1).body.priority,'high');assert.equal(calls.at(-1).body.categoryId,'proposal-orders');assert.match(calls.at(-1).body.body,/LTP ₹165.50/);assert.match(calls.at(-1).body.body,/Buy above ₹168.00/);assert.equal(calls.at(-1).body.data.proposalId,'prepared');
 assert.equal(store.db.prepare('SELECT state FROM proposal_push').get().state,'receipt');
 store.db.prepare('UPDATE proposal_push SET due=0').run();await push.flush();assert.equal(store.db.prepare('SELECT count(*) n FROM push_devices').get().n,0);
 push.register(token);push.closed=true;push.enqueue(ready);store.transition(signal.id,['PENDING_APPROVAL'],'REJECTED');push.closed=false;const before=calls.length;await push.flush();assert.equal(calls.length,before);assert.equal(store.db.prepare('SELECT count(*) n FROM proposal_push').get().n,0);store.db.close();
});
