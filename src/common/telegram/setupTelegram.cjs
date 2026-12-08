// Run on the backend host only. Session contents are never printed.
require('dotenv').config({ quiet: true });
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline/promises');
const { TelegramClient } = require('telegram');
const { StringSession } = require('telegram/sessions');
(async()=>{
  const file=process.env.TELEGRAM_SESSION_FILE, id=Number(process.env.TELEGRAM_API_ID), hash=process.env.TELEGRAM_API_HASH;
  if(!file || !Number.isInteger(id) || !hash) throw new Error('Configure TELEGRAM_SESSION_FILE, TELEGRAM_API_ID and TELEGRAM_API_HASH first');
  if(fs.existsSync(file)) throw new Error('Session file already exists; move it aside deliberately before authenticating again');
  process.umask(0o077);
  const rl=readline.createInterface({input:process.stdin,output:process.stdout});
  const client=new TelegramClient(new StringSession(''),id,hash,{connectionRetries:5}); client.setLogLevel('none');
  try {
    await client.start({phoneNumber:()=>rl.question('Telegram phone number: '),phoneCode:()=>rl.question('Telegram login code (private terminal only): '),password:()=>rl.question('Telegram 2FA password (private terminal only): '),onError:()=>{throw new Error('Telegram login failed');}});
    fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
    fs.writeFileSync(file,client.session.save(),{mode:0o600,flag:'wx'});
    console.log('Private Telegram session saved. Keep this file on the backend host.');
  } finally {rl.close(); await client.destroy();}
})().catch(()=>{console.error('Telegram setup failed. Check credentials, session path and account login in a private terminal.');process.exitCode=1;});
