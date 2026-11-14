// No Telegram or broker network calls. Test process containment using a real child.
process.on('message',message=>{
 if(message.method==='crash') { setImmediate(()=>{throw new Error('simulated Telegram background failure');});return; }
 if(message.method==='reject') { setImmediate(()=>{Promise.reject(new Error('simulated Telegram unhandled rejection'));});return; }
 if(['signIn','password'].includes(message.method)){process.send({id:message.id,result:{authenticated:true,session:'backend-only-test-session'}});return;}
 if(message.method==='start')process.send({event:'status',data:'Connected'});
 process.send({id:message.id,result:null});
});
process.on('disconnect',()=>process.exit(0));
