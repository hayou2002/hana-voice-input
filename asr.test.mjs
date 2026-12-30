import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as wait} from 'node:timers/promises';
import {live,dictation,batch,segments} from './voice-input/asr.mjs';
test('更正前文、追加、最终替换',async()=>{
 const writes=[]; const ui=dictation({async insertText(x){writes.push(x)}},'s','d',assert.fail);
 let source; const session=await live(async opts=>{source=opts;return {finish:()=> '今天，去北京。',close(){}}},{},ui);
 for(const text of ['今天去','今天，去','今天，去北京']){source.onText(text);await wait(0)}
 session.commit();session.commit();await wait(5);source.onText('迟到');
 assert.deepEqual(writes.map(x=>x.text),['今天去','今天，去','今天，去北京','今天，去北京。']); assert.equal(writes.at(-1).final,true);
});
test('慢输入框不让旧草稿覆盖最终文本',async()=>{
 const writes=[];const ui=dictation({async insertText(x){await wait(3);writes.push(x.text)}},'s','d',assert.fail);
 const done=ui.onPartial({text:'甲'});ui.onPartial({text:'乙'});ui.onFinal({text:'丙'});await done;assert.deepEqual(writes,['甲','丙']);
});
test('通话挂断后不再发送音频或文字',async()=>{
 const c=new AbortController();let source;const s=await live(async opts=>{source=opts;return {write:assert.fail,close(){}}},{signal:c.signal},{onPartial:assert.fail,onFinal:assert.fail,onError:assert.fail});c.abort();await s.pushAudio(new Uint8Array(2));source.onText('甲');s.commit();s.close();
});
test('长录音低能量切点、采样连续、乱序合并、限流重试',async()=>{
 const pcm=new Int16Array(110*16000).fill(5000);pcm.fill(0,38*16000,39*16000);
 let end=0;for await(const part of segments([pcm])){assert.equal(part.start,end);assert.deepEqual(part.pcm,pcm.slice(part.start,part.end));end=part.end;if(!part.index)assert.ok(end>=38*16000&&end<=39*16000)}assert.equal(end,pcm.length);
 let count=0,peak=0,retried=false;
 const text=await batch([pcm],async({index})=>{if(index===1&&!retried){retried=true;throw Object.assign(Error(),{code:'ETIMEDOUT'})}peak=Math.max(peak,++count);await wait(index?1:12);count--;return String(index)},{concurrency:2});assert.equal(text,'0\n1\n2');assert.equal(peak,2);assert.ok(retried);
});
test('失败段不能静默跳过',async()=>{await assert.rejects(batch([new Int16Array(400)],async()=>{throw Error()}),/第 1 段/)});
