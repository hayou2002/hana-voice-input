import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import {timingSafeEqual} from 'node:crypto';

const [dir,nonce,port,proxy]=process.argv.slice(2);

if(!/^[a-f0-9]{32}$/.test(nonce)||!path.isAbsolute(dir)||!/^\d{5}$/.test(port))throw Error('invalid runtime parameters');
const file=path.join(dir,nonce+'.auth');
let phase='entry';
function note(error){
 const code=['EADDRINUSE','EACCES','EPERM','ENOENT','ERR_MODULE_NOT_FOUND','MODULE_NOT_FOUND'].includes(error?.code)?error.code:phase;
 try{fs.writeFileSync(file+'.stage',code,{flag:'wx',mode:0o600})}catch{}
}
process.once('uncaughtExceptionMonitor',note);
phase='auth';
const secret=Buffer.from('Bearer '+fs.readFileSync(file,'utf8'));
phase='engine';
const {DoubaoCredentials,DoubaoSession,speechAgent}=await import('./engine.mjs');
const agent=speechAgent(Number(proxy||0));
const logger={info(){},warn(){},error(){}};
const auth=new DoubaoCredentials(dir,logger,agent);
const legacy=new DoubaoCredentials(path.join(dir,'service'),logger);
let registered;
const sessions=new Map();
function release(id){const row=sessions.get(id);sessions.delete(id);row?.session?.close();}
const server=http.createServer(async(req,res)=>{
 const send=(code,x={})=>{res.writeHead(code,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(x));};
 const key=Buffer.from(req.headers.authorization||'');
 if(req.headers.origin!==undefined||req.headers.host!==`127.0.0.1:${port}`||req.method!=='POST'||key.length!==secret.length||!timingSafeEqual(key,secret))return send(403);
 const match=/^\/(open|audio|read|finish|close|health)\/([a-f0-9]{32})$/.exec(req.url);
 if(!match)return send(404);
 const [,op,id]=match;
 if(op==='health')return send(200,{ready:true});
 let row=sessions.get(id);
 try{
   if(op==='open'){
     if(row||sessions.size>=4)return send(409);
     row={at:Date.now(),text:'',unstable:'',done:false};sessions.set(id,row);
     registered??=Promise.resolve(auth.load()||legacy.load()||auth.ensure()).catch(e=>{registered=null;throw e});
     const credentials=await registered;
     if(sessions.get(id)!==row)return send(410);
     row.session=new DoubaoSession({credentials,logger,agent,language:'auto',onPartial:(text,unstable)=>Object.assign(row,{text,unstable})});
     await row.session.open();
     return send(200,{});
   }
   if(op==='close'){release(id);return send(200)}
   if(!row?.session||row.failed||(!row.finishing&&row.session.closed))throw Error('closed');
   row.at=Date.now();
   if(op==='audio'||op==='finish'){
     if(row.finishing)return send(409);
     let data='';for await(const chunk of req){data+=chunk;if(data.length>800000)throw Error('size')}
     const bytes=Buffer.concat([row.tail||Buffer.alloc(0),Buffer.from(data,'base64')]);
     let offset=0;
     for(;offset<bytes.length&&(offset+640<=bytes.length||op==='finish');offset+=640){
       const pcm=new Int16Array(320);bytes.copy(Buffer.from(pcm.buffer),0,offset,offset+640);row.session.pushPcm(pcm);
     }
     row.tail=Buffer.from(bytes.subarray(offset));
     if(op==='finish'){
       row.finishing=true;
       row.session.finish().then(text=>Object.assign(row,{text,unstable:'',done:true})).catch(()=>{row.failed=true});
     }
   }
   send(200,{text:row.text,unstable:row.unstable,done:row.done});
 }catch{release(id);send(502,{stage:op==='open'?(row?.session?'连接豆包失败，请核对本机代理端口':'设备注册失败，请检查网络'):op==='finish'?'提交失败':'语音连接中断'})}
});
server.on('upgrade',(_,socket)=>socket.destroy());
setInterval(()=>{for(const [id,row] of sessions)if(Date.now()-row.at>20000)release(id)},5000).unref();
phase='listen';
server.listen(Number(port),'127.0.0.1',()=>{process.off('uncaughtExceptionMonitor',note);console.log('VOICE_READY')});
