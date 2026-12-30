// Transport contract: open({signal,language,onText,onFailure}) -> {write,finish,close}.
// onText is always the whole current hypothesis, never an append-only delta.
export function live(open, {signal, language, sampleRate = 16000}, events) {
  if (sampleRate !== 16000) throw Error('需要 16 kHz PCM16');
  const controller = new AbortController();
  let state = 'opening', stream, timer, last = '';
  function close() {
    if (state === 'closed') return;
    state = 'closed'; clearTimeout(timer);
    signal?.removeEventListener('abort', close);
    controller.abort(); stream?.close();
  }
  function fail(e) {
    if (state === 'closed') return;
    const report = state !== 'opening'; close();
    if (report) events.onError(e instanceof Error ? e : Error('转写失败'));
  }
  let lastTail = '';
  function onText(text, unstable = '') {
    if (state === 'closed' || typeof text !== 'string') return;
    // Hana dictation reads text first. Keep the entire current hypothesis there.
    const tail = unstable && text.endsWith(unstable) ? unstable : '';
    if (text === last && tail === lastTail) return;
    last = text; lastTail = tail;
    events.onPartial(tail ? {text, unstable:tail} : {text});
  }
  signal?.throwIfAborted(); signal?.addEventListener('abort',close,{once:true});
  timer=setTimeout(close,9400);
  return (async () => {
    try {
      stream = await open({signal:controller.signal, language, onText, onFailure:fail});
      if (controller.signal.aborted) { stream.close(); throw Error('连接已取消'); }
      clearTimeout(timer); state = 'live';
    } catch (error) { close(); throw error; }
    let queue=Promise.resolve();
    return {
      async pushAudio(bytes) {
        if (state !== 'live') return;
        const frame=bytes.slice();
        queue=queue.then(()=>state!=='closed' && stream.write(frame)).catch(fail);
        await queue;
      },
      commit() {
        if (state !== 'live') return;
        state = 'finishing'; timer = setTimeout(() => fail(Error('等待最终文字超时')), 9400);
        queue.then(() => state === 'finishing' && stream.finish()).then(text => {
          if (state === 'closed') return;
          if (typeof text !== 'string') throw Error('未收到最终结果');
          close(); events.onFinal({text});
        }).catch(fail);
      }, close
    };
  })();
}

// One queue per dictation; superseded drafts are dropped, final cannot be overtaken.
export function dictation(composer, sessionId, dictationId, onError) {
  let pending, busy = false, ended = false;
  async function render(text, final) {
    if (ended) return;
    ended = final; pending = {sessionId,dictationId,text,final};
    if (busy) return;
    busy = true;
    try {
      while (pending) {
        const next = pending; pending = undefined;
        await composer.insertText(next);
      }
    } catch (error) { ended = true; pending = undefined; onError(error); }
    finally { busy = false; }
  }
  return {onPartial: ({text}) => render(text,false), onFinal: ({text}) => render(text,true), onError};
}

// Async iterator of mono 16 kHz PCM16 blocks. Keep only one analysis window.
export async function* segments(blocks, signal) {
  const rate = 16000, max = 45*rate, window = new Int16Array(max);
  let size = 0, start = 0, index = 0;
  function take(n) {
    const part = {index:index++,start,end:start+n,pcm:window.slice(0,n)};
    window.copyWithin(0,n,size); size -= n; start += n; return part;
  }
  for await (const block of blocks) {
    signal?.throwIfAborted();
    if (!(block instanceof Int16Array)) throw Error('需要 PCM16 采样');
    for (let pos=0; pos<block.length;) {
      const n = Math.min(max-size,block.length-pos);
      window.set(block.subarray(pos,pos+n),size); size+=n; pos+=n;
      if (size !== max) continue;
      let cut=max, best=300*300;
      for(let i=35*rate;i<=max-3200;i+=800) {
        let power=0;
        for(let j=i;j<i+3200;j++) power+=window[j]**2;
        if(power/3200<best){ best=power/3200; cut=i+1600; }
      }
      yield take(cut);
    }
  }
  if (size) yield take(size);
}

export async function batch(blocks, recognize, {signal, concurrency=1, progress=()=>{}}={}) {
  const controller = new AbortController(), running = new Set(), results = [];
  const all = signal ? AbortSignal.any([signal,controller.signal]) : controller.signal;
  const limit = concurrency === 2 ? 2 : 1;
  let completed=0;
  async function run(part) {
    for(let attempt=0;;attempt++) {
      all.throwIfAborted();
      try {
        const text = await recognize(part,all);
        all.throwIfAborted();
        if(typeof text !== 'string') throw Error('转写结果无效');
        results[part.index] = text.trim(); break;
      } catch(e) {
        if(all.aborted) throw all.reason;
        if(attempt || !['ETIMEDOUT','ECONNRESET'].includes(e.code)) throw Error(`第 ${part.index+1} 段（${part.start/16000} 秒）未完成：${/^(连接豆包失败|设备注册失败|提交失败|语音连接中断|识别服务异常|语音运行时启动失败)/.test(e.message)?e.message:"请检查受管运行时和网络"}`,{cause:e});
      }
    }
    progress({completed:++completed,index:part.index});
  }
  try {
    for await (const part of segments(blocks,all)) {
      all.throwIfAborted();
      const job=run(part).catch(e=>controller.abort(e)).finally(()=>running.delete(job));
      running.add(job);
      if(running.size>=limit) await Promise.race(running);
      all.throwIfAborted();
    }
    await Promise.all(running); all.throwIfAborted();
    if(!results.some(Boolean)) throw Error('没有识别到语音');
    return results.filter(Boolean).join('\n');
  } finally { controller.abort(); await Promise.allSettled(running); }
}
