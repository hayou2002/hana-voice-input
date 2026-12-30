'use strict';
const el=id=>document.getElementById(id);
const statusLine=document.querySelector('[role=status]');
const mode=new URLSearchParams(location.search).get('hana-theme-appearance');
const media=matchMedia('(prefers-color-scheme: dark)');
const theme=m=>document.documentElement.dataset.mode=m|| (media.matches?'dark':'light');
theme(mode);media.addEventListener('change',()=>{if(!mode&&!sdk)theme()});
let sdk,settings,busy=false;
async function request(path,change){
 if(!sdk){
  const {hana}=await import('./assets/sdk.js');
  const update=()=>theme(hana.theme.getSnapshot().appearance);
  hana.theme.subscribe(update);update();sdk=hana;
 }
 const response=await sdk.api.fetch(path,{method:change?'POST':'GET',cache:'no-store',signal:AbortSignal.timeout(path==='/health'?100000:8000),...(change?{headers:{'Content-Type':'application/json'},body:JSON.stringify(change)}:{})});
 if(!response.ok)throw Error('HTTP '+response.status);
 const data=await response.json();
 if(path==='/settings'&&(typeof data?.consent!=='boolean'||!Number.isInteger(data.proxyPort)))throw Error('设置格式异常');
 return data;
}
function render(){
 for(const id of ['consent','save','port'])el(id).disabled=busy||!settings;
 el('health').disabled=busy||!settings?.ready||!settings?.consent;
 if(!settings)return;
 el('permission').hidden=settings.ready!==false;
 el('grant').textContent=settings.consent?'已同意':'待确认';
 el('grant').dataset.ok=String(settings.consent);
 el('mode').textContent=settings.proxyPort?'代理 · '+settings.proxyPort:'直连';
 el('consent').dataset.granted=String(settings.consent);
 el('consent').textContent=settings.consent?'撤回同意':'同意发送设备信息和音频';
 el('health').textContent=settings.consent?'检查本地识别服务':'请先确认语音与隐私';
}
async function sync(change){
 if(busy)return;
 busy=true;el('reload').hidden=true;render();
 statusLine.textContent=change?'正在保存…':'正在读取设置…';
 try{
  let data;
  try{data=await request('/settings',change)}catch(err){if(!change)throw err;data=await request('/settings')}
  settings=data;el('port').value=data.proxyPort||'';
  const saved=change&&Object.entries(change).every(([k,v])=>data[k]===v);
  statusLine.textContent=!change?'':saved?'设置已保存':'未能保存，已显示实际设置。';
  if(saved&&change.consent===true){el('privacy').open=false;el('privacy').querySelector('summary').focus()}
 }catch{
  settings=null;el('grant').textContent='待核实';el('mode').textContent='待核实';
  el('consent').textContent='请重新读取设置';
  statusLine.textContent=change?'保存结果待确认，请重新读取。':'暂时无法读取设置。';el('reload').hidden=false;
 }finally{busy=false;render()}
}
for(const panel of document.querySelectorAll('[data-load]'))panel.ontoggle=()=>{if(panel.open&&!settings&&!busy)sync()};
el('reload').onclick=()=>sync();
el('consent').onclick=()=>sync({consent:!settings.consent});
document.querySelector('form').onsubmit=e=>{e.preventDefault();if(settings&&!busy)sync({proxyPort:Number(el('port').value)})};
el('health').onclick=async()=>{
 if(busy)return;busy=true;render();statusLine.textContent='正在检查本地服务…';
 try{const data=await request('/health',{});statusLine.textContent=Number.isFinite(data.ms)?`本地服务已就绪（${data.ms} 毫秒）。`:data.error||'检查失败'}
 catch{statusLine.textContent='检查未完成，请稍后重试。'}finally{busy=false;render()}
};
