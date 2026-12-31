// ST-Memoir | 拾忆
const VERSION='0.1.0-alpha.9',ctx=()=>SillyTavern.getContext(),fmt=x=>JSON.stringify(x,null,2)
const names={table:'增量填表',small:'事件与细节',embedding:'向量化'}
const defaults={D:[25,30,25,20],E:[25,20,35,20]}
const active=new Map(),sleep=ms=>new Promise(r=>setTimeout(r,ms))
let cache={},timer,view='overview',generation=0,pageId=0
const messages=()=>ctx().chat
// SillyTavern also uses is_system for ordinary messages hidden by /hide.
function sourceOf(m){
 if(typeof m.mes!=='string'||!m.mes.trim()||Array.isArray(m.extra?.tool_invocations))return 'skip'
 const t=m.extra?.type
 if(t==='comment')return 'comment'
 if(t==='narrator')return 'ai'
 if(m.name==='SillyTavern System'||['help','welcome','empty','generic','slash_commands','formatting','hotkeys','macros','welcome_prompt','assistant_note','assistant_message'].includes(t))return 'system'
 return m.is_user?'user':'ai'
}
const sourceCode={user:'u',ai:'a',system:'s',comment:'c',skip:'x'}
const defaultPolicy={user:true,ai:true}
function selected(m,policy=defaultPolicy,query=false){
 const source=sourceOf(m)
 if(query&&m.is_system&&['ai','user'].includes(source))return false
 return !!policy[source]
}
function asInput(m,floor){
 const source=sourceOf(m)
 return {floor,source,name:m.name,text:m.mes,speaker:source==='user'?'user':'ai'}
}
function identity(){
 const c=ctx(),name=c.getCurrentChatId()
 if(!name)throw Error('请先打开聊天')
 const prefix=(c.groupId?'g:'+c.groupId:'c:'+c.characters[c.characterId]?.avatar)+'/'
 return {scope:prefix,chat:prefix+(c.chatMetadata.integrity||name),alias:prefix+name,parent:c.chatMetadata.main_chat?prefix+c.chatMetadata.main_chat:''}
}
function same(id){try{return identity().chat===id}catch{return false}}
function notify(e){console.warn('[拾忆]',e.message);globalThis.toastr?.warning(e.message||'操作失败','拾忆')}
async function rpc(action,args={}){
 const res=await fetch('/api/plugins/st-memoir/rpc',{method:'POST',headers:ctx().getRequestHeaders(),body:JSON.stringify({...args,action})})
 if(res.status===404)throw Error('未连接后端。请在 plugins 安装 ST-Memoir-Server 并启用服务端插件后重启酒馆。')
 const r=await res.json()
 if(!res.ok)throw Error(action==='syncNative'&&r.error==='未知请求'?'请更新拾忆后端并重启酒馆':r.error||'操作失败')
 return r
}
const memo=new WeakMap()
function fingerprint(m){
 const t=JSON.stringify([m.name,m.is_user,m.mes])
 if(memo.get(m)?.t===t)return memo.get(m).id
 let x=2166136261,y=0
 for(let i=0;i<t.length;i++){x=Math.imul(x^t.charCodeAt(i),16777619);y=Math.imul(y,31)+t.charCodeAt(i)|0}
 const id=x+':'+y+':'+t.length
 memo.set(m,{id,t});return id
}
async function sync(){
 const id=identity(),ms=messages()
 if(!ms.length)throw Error('聊天暂无有效楼层，请等待加载完成或先发送消息')
 const legacyFloors=[],codes=[],hashes=[]
 let hidden=0
 for(const [i,m] of ms.entries()){
  const source=sourceOf(m)
  if(!m.is_system&&typeof m.mes==='string'&&m.mes.trim())legacyFloors.push(i)
  if(m.is_system&&['ai','user'].includes(source))hidden++
  hashes.push(fingerprint(m));codes.push(sourceCode[source])
 }
 const state=await rpc('syncNative',{...id,native:true,legacyFloors,hashes,sources:codes.join('')})
 if(state.first!==0)throw Error('请同步更新拾忆前端和后端')
 state.hidden=hidden
 state.hashes=hashes
 state.sources=codes
 if(!same(id.chat))throw Error('聊天已切换，请重新打开')
 return {...id,...state}
}
async function viaST(chat,job){
 let text='',last=0
 try{
  const response=await ctx().ConnectionManagerRequestService.sendRequest(job.profile,[{role:'user',content:job.prompt}],job.max||4096,{extractData:true,includePreset:false,stream:job.stream!==false},job.sampling||{})
  if(typeof response==='function'){
   for await(const chunk of response()){
    text=chunk.text
    if(Date.now()-last>500){last=Date.now();await rpc('progress',{chat,id:job.id,text})}
   }
  }else text=response?.content??''
  await rpc('progress',{chat,id:job.id,text})
  await rpc('repair',{chat,id:job.id,text,fromProvider:true})
 }catch(e){await rpc('fail',{chat,id:job.id}).catch(()=>{});notify(e)}
}
async function start(state,kind,end,scheduled=false,redoStart=null){
 const {chat,revision,scope}=state
 if(!same(chat))throw Error('聊天已切换')
 const first=redoStart??state.until[kind]+1
 const lo=Math.max(0,first-(kind==='table'?5:0)),slice=[]
 const ms=messages()
 for(let floor=lo;floor<=end;floor++){
  const m=ms[floor]
  if(!m||state.hashes[floor]!==fingerprint(m)||sourceCode[sourceOf(m)]!==state.sources[floor])throw Error('消息已变化，请刷新')
  if(selected(m,state.policies?.[kind]))slice.push(asInput(m,floor))
 }
 const r=await rpc('start',{chat,scope,kind,revision,rulesVersion:state.rulesVersion,start:first,end,scheduled,...(redoStart==null?{}:{redo:true}),messages:slice})
 if(r.prompt)void viaST(chat,r)
 return r.id
}
const kinds=['table','small']
let entryTimer,entryEpoch=0,checking=false,question=null,deferred=null
function delayAuto(){
 return checking||!!question||(deferred&&same(deferred.chat)&&messages().length-1<=deferred.len)
}
function enterChat(){
 clearTimeout(entryTimer);clearTimeout(autoTimer)
 const epoch=++entryEpoch
 question?.close()
 question=null;deferred=null;checking=false
 const c=ctx()
 if(!c.getCurrentChatId?.())return
 const {chat}=identity()
 checking=true
 entryTimer=setTimeout(async()=>{
  try{
   if(epoch!==entryEpoch||!same(chat)||!messages().length||ctx().isGenerating?.())return
   const {ver,config}=await rpc('config')
   if(epoch!==entryEpoch||!same(chat)||ver!==VERSION||!kinds.some(k=>config.assign[k]))return
   const s=await sync()
   if(epoch===entryEpoch&&!active.has(chat)&&kinds.some(k=>s.plan[k].count))askRun(s,config,true)
  }catch(e){if(epoch===entryEpoch)console.warn('[拾忆] 进度检查',e.message)}
  finally{if(epoch===entryEpoch)checking=false}
 },550)
}
const jobNames={table:'记忆表格',small:'小总结'}
function askRun(s,config,onEntry=false){
 if(!same(s.chat)||question||active.has(s.chat))return
 const items=kinds.filter(k=>config.assign[k])
 const due=items.filter(k=>s.plan[k].count>0)
 const dialog=make('dialog','mm-ask')
 dialog.id='st-memoir-ask'
 dialog.setAttribute('aria-label','拾忆 · 立即总结')
 const total=due.reduce((n,k)=>n+s.plan[k].count,0)
 dialog.append(make('small','','拾忆　·　酒馆末楼 #'+s.len))
 dialog.append(make('h3','',total?'有 '+total+' 批记忆待处理':'当前没有到期任务'))
 const limits={}
 for(const k of due){
  const p=s.plan[k]
  limits[k]=p.projected
  dialog.append(make('p','',jobNames[k]+'　'+p.start+'–'+p.projected+' 楼　·　'+p.count+' 批'))
 }
 const controls=make('div','mm-actions')
 const close=()=>{
  if(question!==dialog)return
  question=null;dialog.close()
 }
 const later=()=>{
  if(onEntry)deferred={chat:s.chat,len:s.len}
  close()
 }
 dialog.oncancel=e=>{e.preventDefault();later()}
 dialog.onclose=()=>{if(question===dialog)question=null;dialog.remove()}
 if(total){
  dialog.append(make('small','','只处理到期范围，含酒馆已隐藏的剧情。按正则页的来源设置发送给绑定模型，可能产生费用。'))
  controls.append(button('稍后',later),button('立即总结',()=>{
   if(!same(s.chat)){close();return}
   if(ctx().isGenerating?.()){dialog.querySelector('h3').textContent='请等待本轮生成结束';return}
   close();deferred=null
   void maintain(limits).catch(notify)
  },true))
 }else{
  dialog.append(make('p','',items.length?'如需提前处理尚未到期的楼层，请点对应任务旁的「提前」。':'请先在「连接」中为任务绑定模型。'))
  controls.append(button('知道了',close))
  if(!items.length)controls.append(button('配置模型',()=>{close();return show('settings')},true))
 }
 dialog.append(controls)
 question=dialog
 document.body.append(dialog);dialog.showModal()
}
let autoTimer
function wakeAuto(){
 clearTimeout(autoTimer)
 if(!ctx().chatMetadata?.memoirAuto||!ctx().getCurrentChatId())return
 const {chat}=identity()
 autoTimer=setTimeout(()=>{
  if(same(chat)&&messages().length&&!ctx().isGenerating?.())void maintain().catch(notify)
 },350)
}
async function maintain(manual=false,sent=false){
 if(!manual&&(!ctx().chatMetadata?.memoirAuto||delayAuto()))return
 const {chat}=identity()
 if(active.has(chat)){
  active.get(chat).again=true
  return
 }
 const run={again:false,initialLength:messages().length}
 const control=win.open&&view==='overview'?main.querySelector?.('.mm-now'):null
 if(control){control.disabled=true;control.textContent='处理中…'}
 active.set(chat,run)
 const failed=new Set()
 let changed=false
 try{
  while(same(chat)&&(manual||ctx().chatMetadata.memoirAuto)){
   // MESSAGE_SENT arrives before the assistant starts streaming. Subsequent
   // passes wait for a finished message rather than counting a partial reply.
   if(!sent&&ctx().isGenerating?.())break
   sent=false
   run.again=false
   const s=await sync()
   if(!manual&&(!ctx().chatMetadata.memoirAuto||delayAuto()))break
   const tasks=kinds.filter(k=>s.plan[k].ready&&!failed.has(k)&&(!manual||s.plan[k].end<=manual[k]))
   if(!tasks.length)break
   const results=await Promise.allSettled(tasks.map(async k=>{
    const id=await start(s,k,s.plan[k].end,true)
    for(let j=0;j<1200;j++){
     await sleep(1000)
     if(!same(chat))return
     const row=(await rpc('logs',{chat})).find(l=>l.id===id)
     if(row?.status==='done'){changed=true;return}
     if(!['running','browser'].includes(row?.status))throw Error(row?.error||'后台任务中止')
    }
    throw Error('等待超时，请检查任务日志')
   }))
   results.forEach((result,i)=>{
    if(result.status==='rejected'){
     failed.add(tasks[i])
     notify(Error(names[tasks[i]]+' · '+result.reason.message))
    }
   })
  }
 }finally{
  active.delete(chat)
  if(control){control.disabled=false;control.textContent='立即总结'}
  if(same(chat)){
   if((run.again||manual&&changed&&messages().length>run.initialLength)&&!failed.size)wakeAuto()
   if(changed&&!failed.size)globalThis.toastr?.success('到期批次已处理','拾忆')
   if(win.open&&view==='overview'){
    const now=main.querySelector?.('.mm-now')
    if(now){now.disabled=false;now.textContent='立即总结'}
    if(changed&&!main.querySelector?.('details[open]')&&!document.activeElement?.matches?.('input,textarea,select'))void show('overview')
   }
  }
 }
}
function keepCount(m){
 return Number.isSafeInteger(m.memoirKeep)&&m.memoirKeep>=0?m.memoirKeep:5
}
function retained(state,length,keep){
 const cursor=state.until.small
 const covered=state.covered??(cursor>=0?[[0,cursor]]:[])
 const hide=[],bridge=[],missing=[]
 let next=0
 for(const [lo,hi] of covered){
  if(!Number.isInteger(lo)||!Number.isInteger(hi)||lo<next||lo>hi||hi>length||hi>cursor)return {hide:[],bridge:[],missing:[[0,length]]}
  if(lo>next)missing.push([next,lo-1])
  next=hi+1
 }
 if(next<=length)missing.push([next,length])
 for(const [lo,hi] of [...covered].reverse()){
  const n=Math.min(keep,hi-lo+1)
  if(n)bridge.unshift([hi-n+1,hi])
  if(hi-n>=lo)hide.push([lo,hi-n])
  keep-=n
 }
 return {hide,bridge,missing}
}
async function extract(pattern,query){
 if(!pattern)return ''
 const url=URL.createObjectURL(new Blob(['onmessage=e=>{const m=new RegExp(e.data[0],"mu").exec(e.data[1]);postMessage(m?.slice(1).join(" ")||"")}'],{type:'text/javascript'}))
 const w=new Worker(url)
 try{return await new Promise(r=>{w.onmessage=e=>r(e.data);w.onerror=()=>r('');setTimeout(()=>r(''),200);w.postMessage([pattern,query])})}
 finally{w.terminate();URL.revokeObjectURL(url)}
}
globalThis.stMemoirContext=async(core,size,abort,type)=>{
 const id=++generation
 cache={}
 if(!ctx().chatMetadata.memoirOn||['quiet','impersonate'].includes(type))return
 try{
  const s=await sync(), c=ctx()
  const available=messages().slice(0,type==='swipe'?-1:undefined)
  if(type==='swipe'&&Object.values(s.until).some(x=>x>=available.length))return
  if(!s.queryWindow)throw Error('请更新拾忆后端并重启酒馆，以启用摘要召回')
  const batch=[],left={...s.queryWindow}
  if(s.policies?.query?.user===false)left.user=0
  for(let i=available.length-1;i>=0&&(left.ai||left.user);i--){
   if(!selected(available[i],s.policies?.query,true))continue
   const item=asInput(available[i],i)
   if(!left[item.speaker])continue
   left[item.speaker]--
   batch.unshift(item)
  }
  const cleaned=batch.length?(await rpc('cleanQuery',{scope:s.scope,rulesVersion:s.rulesVersion,messages:batch})).messages:[]
  if(!same(s.chat)||id!==generation)return
  const q=cleaned.filter(m=>m.text.trim()).map(m=>m.name+' '+m.text).join('\n')
  const ex=q&&await extract(c.chatMetadata.memoirPattern,q)
  const r=await rpc('recall',{chat:s.chat,scope:s.scope,rulesVersion:s.rulesVersion,revision:s.revision,query:q+(ex?'\n'+ex:'')})
  if(!same(s.chat)||id!==generation)return
  cache={chat:s.chat,...r}
  if(r.warning)globalThis.toastr?.warning(r.warning,'拾忆')
  if(c.chatMetadata.memoirHide&&core!==c.chat&&r.until.small>=0){
   const {hide}=retained(r,available.length-1,keepCount(c.chatMetadata))
   if(!hide.length)return
   // The interceptor sees only visible messages. Match the entire visible
   // sequence before removing anything, preserving tools and injections.
   const visible=[],indexes=[]
   for(let i=0;i<available.length;i++)if(!available[i].is_system)visible.push(i)
   for(let i=0;i<core.length;i++)if(!core[i].is_system)indexes.push(i)
   if(visible.length!==indexes.length)return
   const remove=new Set()
   for(const [lo,hi] of hide)for(let i=lo;i<=hi;i++)remove.add(i)
   for(let i=0;i<visible.length;i++){
    const m=available[visible[i]],item=core[indexes[i]]
    if((item.original_mes??item.mes)!==m.mes||item.name!==m.name||!!item.is_user!==!!m.is_user||fingerprint(m)!==s.hashes[visible[i]])return
   }
   for(let i=visible.length-1;i>=0;i--)if(remove.has(visible[i]))core.splice(indexes[i],1)
  }
 }catch(e){notify(e)}
}
function reg(name,key){
 const c=ctx(),handler=()=>cache.chat&&same(cache.chat)&&ctx().chatMetadata.memoirOn?cache[key]||'':''
 if(c.registerMacro)c.registerMacro(name,handler,'拾忆 · '+name)
 else c.macros.register(name,{handler,description:'拾忆 · '+name})
}
const make=(tag,cls='',value)=>{
 const el=document.createElement(tag)
 if(cls)el.className=cls
 if(value!=null)el.textContent=value
 return el
}
const win=make('dialog','memoir'),head=make('header'),tabs=make('nav'),main=make('div','memoir-main')
function button(label,fn,primary=false){
 const el=make('button',primary?'strong':'',label)
 el.type='button'
 el.onclick=async()=>{
  el.disabled=true
  try{await fn()}catch(e){notify(e);if(win.open)main.prepend(make('p','warn',e.message))}
  finally{el.disabled=false}
 }
 return el
}
// A real button supplies touch, Space and Enter. Its artwork lives in an isolated tree.
function switchRow(parent,label,value){
 const el=make('button','mm-switch')
 el.type='button'
 el.setAttribute('role','switch')
 el.setAttribute('aria-label',label)
 const track=make('span','mm-track')
 track.setAttribute('aria-hidden','true')
 const root=track.attachShadow({mode:'closed'})
 const style=make('style','',`
 :host{display:inline-flex;align-items:center;justify-content:center}
 .rail{display:block;width:var(--rail-w,40px);height:var(--rail-h,23px);padding:3px;box-sizing:border-box;
   background:var(--rail-off,#b9bfbd);border-radius:99px;transition:background .16s}
 .rail::after{content:"";display:block;height:100%;aspect-ratio:1;background:white;border-radius:100%;
   box-shadow:0 1px 3px #0003;transition:transform .16s}
 :host([data-on="true"]) .rail{background:var(--rail-on,#337869)}
 :host([data-on="true"]) .rail::after{transform:translateX(calc(var(--rail-w,40px) - var(--rail-h,23px)))}
 @media(prefers-reduced-motion:reduce){.rail,.rail::after{transition:none}}
 `)
 root.append(style,make('span','rail'))
 el.append(make('span','mm-label',label),track)
 let on
 function set(next){
  on=!!next
  el.setAttribute('aria-checked',String(on))
  track.dataset.on=String(on)
 }
 set(value)
 el.onclick=()=>{
  const next=!on
  if(el.onToggle?.(next)!==false)set(next)
 }
 parent.append(el)
 return el
}
function input(parent,label,value='',type='text',choices=[]){
 const f=make('label'),el=make(type==='area'?'textarea':type==='select'?'select':'input')
 f.append(make('span','',label))
 if(type==='select')for(const [id,name] of choices)el.add(new Option(name,id))
 else if(type==='area')el.rows=6
 else el.type=type
 el.value=value??''
 if(type==='password')el.autocomplete='new-password'
 f.append(el);parent.append(f);return el
}
function row(parent,...children){const d=make('div','row');d.append(...children);parent.append(d)}
function card(parent,title,body){
 const el=make('section')
 if(title)el.append(make('h4','',title))
 if(body)el.append(make('p','',body))
 parent.append(el);return el
}
function download(obj,name){
 const blob=URL.createObjectURL(new Blob([fmt(obj)],{type:'application/json'}))
 const a=make('a');a.href=blob;a.download=name+'.json';a.click();setTimeout(()=>URL.revokeObjectURL(blob),2000)
}
function parseJSON(text){try{return JSON.parse(text)}catch{throw Error('JSON 格式有误，请检查引号与逗号')}}
// Static paths only. Dynamic chat and model text always go through textContent.
const art={
 book:'M12 6C9 3 5 3 2 4v15c4-1 7 0 10 2 3-2 6-3 10-2V4c-3-1-7-1-10 2Zm0 0v15M17 4v8l1.5-1 1.5 1V4',
 close:'M5 5l14 14M19 5 5 19',
 flask:'M9 3h6M10 3v7l-6 9q-.5 2 2 2h12q2.5 0 2-2l-6-9V3M7 15q2-2 5 0t5 0',
 table:'M4 4h16q1 0 1 1v14q0 1-1 1H4q-1 0-1-1V5q0-1 1-1zM3 9h18M3 14.5h18M9 9v11',
 small:'M16 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9l-6-6v6h6M8 13h8M8 17h5',
 embedding:'M12 2 2 8l10 6 10-6-10-6ZM2 12l10 6 10-6M2 16l10 6 10-6',
 arrow:'m9 6 6 6-6 6'
}
function icon(key){
 const el=make('i','mm-icon')
 el.setAttribute('aria-hidden','true')
 el.innerHTML='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path d="'+art[key]+'"/></svg>'
 return el
}
function fold(parent,title,copy){
 const d=make('details','mm-fold')
 d.append(make('summary','',title))
 if(copy)d.append(make('p','',copy))
 parent.append(d)
 return d
}
function progressEditor(task,s){
 const editor=fold(task,'校正进度','填写已处理到的酒馆楼号，填 -1 从开场白 #0 重新开始。回退时整批重做，向前跳过的楼层不会生成记忆。')
 const base={chat:s.chat,revision:s.revision,until:s.until,len:s.len}
 const kind=input(editor,'调整任务','small','select',kinds.map(k=>[k,jobNames[k]+' · '+(s.until[k]<0?'尚未处理':'#'+s.until[k])]))
 const target=input(editor,'处理到第几楼（含）',s.until.small,'number')
 target.inputMode='numeric';target.min=-1;target.max=s.len;target.step=1
 const note=make('p')
 const change=async(action,args={})=>{
  if(!same(s.chat)||active.has(s.chat)||ctx().isGenerating?.())throw Error('请在当前聊天空闲时调整进度')
  return rpc(action,{...base,...args})
 }
 async function finish(){
  if(!same(s.chat))return
  generation++;cache={};deferred={chat:s.chat,len:s.len}
  await show('overview')
 }
 const save=button('预览调整',async()=>{
  try{
   const k=kind.value,n=+target.value
   if(!target.value||!Number.isInteger(n)||n< -1||n>s.len)throw Error('请填写 -1 到 '+s.len+' 之间的整数')
   const args={kind:k,target:n}
   const p=await change('previewProgress',args)
   if(!same(s.chat)||k!==kind.value||n!==+target.value||!editor.open)return
   const details=[]
   if(p.target!==n)details.push('第 '+n+' 楼位于一批中间，这一批需要完整重做。')
   const toText=n=>n<0?'尚未处理':'#'+n
   details.push(jobNames[k]+'进度将从「'+toText(p.from)+'」改到「'+toText(p.target)+'」。')
   if(p.target<s.len)details.push('下次从第 '+(p.target+1)+' 楼开始。')
   if(p.skip)details.push('第 '+p.skip[0]+'–'+p.skip[1]+' 楼将跳过本任务。'+(k==='small'?'这段原文不会隐藏。':''))
   for(const type of kinds)if(p.effects[type])details.push('移出'+jobNames[type]+' '+p.effects[type]+' 批。')
   if(p.effects.manual)details.push('同时移出 '+p.effects.manual+' 份后续手动表格快照。')
   details.push('不删除聊天原文。仅保留最近一次调整备份，记忆更新前可以撤销。')
   note.textContent=details.join('\n')
   if(!confirm(note.textContent+'\n确认调整进度？'))return
   await change('setProgress',{...args,confirmed:p.target})
   await finish()
  }catch(e){note.textContent=e.message}
 },true)
 function reset(){
  target.value=s.until[kind.value]
  target.max=s.len
  note.textContent=''
 }
 kind.onchange=reset
 target.oninput=()=>{note.textContent=''}
 editor.append(note)
 const buttons=[save]
 if(s.canUndo)buttons.push(button('撤销上次调整',async()=>{
  try{
   if(!confirm('恢复上次调整前的进度和记忆？'))return
   await change('undoProgress')
   await finish()
  }catch(e){note.textContent=e.message}
 }))
 row(editor,...buttons)
}
function scheduleEditor(task,config,s,titles){
 const editor=fold(task,'周期与顺延','全局设置。顺延只推迟触发，不扩大本批范围。剧情追踪随填表一起更新。')
 const fields={}
 for(const k of kinds){
  const box=make('div','mm-cycle')
  box.append(make('b','',titles[k]))
  const period=input(box,'周期（楼）',config.period[k],'number')
  const delay=input(box,'顺延（楼）',config.delay[k],'number')
  period.min=1;period.max=2000;delay.min=0
  for(const el of [period,delay])el.inputMode='numeric'
  const sample=make('small')
  function preview(){
   const p=+period.value,d=+delay.value
   if(!period.value||!delay.value||!Number.isInteger(p)||p<1||p>2000||!Number.isSafeInteger(d)||d<0){
    sample.textContent='周期填 1–2000 的整数，顺延填非负整数'
    return false
   }
   const end=(Math.floor(Math.max(0,s.until[k])/p)+1)*p
   sample.textContent='第 '+[end+d,end+p+d,end+2*p+d].join('、')+' 楼触发 · 下批 '+(s.until[k]+1)+'–'+end+' 楼'
   return true
  }
  period.oninput=delay.oninput=preview
  preview()
  fields[k]={period,delay,preview}
  box.append(sample);editor.append(box)
 }
 const status=make('p')
 editor.append(status,button('保存周期与顺延',async()=>{
  const period={},delay={}
  for(const k of kinds){
   const f=fields[k]
   if(!f.preview()){status.textContent='请检查'+titles[k]+'的周期和顺延';return}
   period[k]=+f.period.value;delay[k]=+f.delay.value
  }
  await rpc('saveSchedule',{period,delay})
  globalThis.toastr?.success('已保存周期与顺延','拾忆')
  wakeAuto()
  await show('overview')
 },true))
}
function overview(s,m,config,ver){
 const {chat}=s
 const cover=card(main,'酒馆末楼 #'+s.len+'　·　共 '+(s.len+1)+' 条')
 const count=k=>messages().filter(m=>selected(m,s.policies?.[k])).length
 cover.append(make('p','','小总结可用 '+count('small')+' 条 · 填表可用 '+count('table')+' 条'+(s.hidden?'\n酒馆已隐藏的剧情共 '+s.hidden+' 条，按来源设置处理。':'')))
 cover.className='mm-cover'
 const counts=make('div','counts')
 s.counts.forEach((v,i)=>{const b=make('span','',['事件','细节','追踪中'][i]);b.prepend(make('b','',v));counts.append(b)})
 cover.append(counts)
 const grid=make('div','mm-grid')
 main.append(grid)
 const f=card(grid,'记忆设置')
 const hint=make('span','mm-hint','自动保存')
 hint.setAttribute('role','status')
 f.children[0].append(hint)
 function toggle(key,title,description,warning){
  const el=switchRow(f,title,m[key])
  el.classList.add('mm-setting')
  if(description)el.children[0].append(make('small','',description))
  el.onToggle=next=>{
   if(!same(chat)||next&&warning&&!confirm(warning))return false
   const old=m[key]
   try{
    m[key]=next
    ctx().saveMetadataDebounced()
    hint.textContent='已保存'
    if(key==='memoirAuto'){deferred=null;wakeAuto()}
   }catch(e){m[key]=old;notify(e);return false}
  }
  return el
 }
 toggle('memoirOn','启用召回','生成前检索相关往事，最多 25 个事件')
 const hide=toggle('memoirHide','隐藏已总结原文','启用召回后生效，未总结正文不额外隐藏','请先确认已开启召回，并在世界书或预设中加入记忆宏。只从生成请求中隐藏已总结的旧楼层。')
 const keepBox=make('div','mm-keep')
 const keep=input(keepBox,'保留已总结正文（楼）',keepCount(m),'number')
 keep.min=0;keep.step=1;keep.inputMode='numeric'
 const info=make('small')
 keepBox.append(info);f.append(keepBox)
 function previewKeep(){
  const n=+keep.value
  if(!keep.value||!Number.isSafeInteger(n)||n<0){
   info.textContent='请填写非负整数'
   return false
  }
  const {hide,bridge,missing}=retained(s,s.len,n)
  const ranges=rows=>rows.length>4?'共 '+rows.reduce((n,[lo,hi])=>n+hi-lo+1,0)+' 条':rows.map(([a,b])=>rangeLabel(a,b)).join('、')
  const parts=[]
  if(!n)parts.push('衔接关闭')
  if(bridge.length)parts.push('衔接'+ranges(bridge))
  if(missing.length)parts.push('未总结'+ranges(missing)+'，不额外隐藏')
  if(hide.length&&!bridge.length&&!missing.length)parts.push('全部正文均已总结，将全部隐藏')
  info.textContent=parts.join(' · ')
  return true
 }
 keep.oninput=()=>{
  if(!same(chat)||!previewKeep())return
  const old=m.memoirKeep
  try{
   m.memoirKeep=+keep.value
   ctx().saveMetadataDebounced()
   hint.textContent='已保存'
  }catch(e){m.memoirKeep=old;keep.value=keepCount(m);previewKeep();notify(e)}
 }
 keep.onblur=()=>{if(!previewKeep()){keep.value=keepCount(m);previewKeep()}}
 previewKeep()
 keepBox.hidden=!m.memoirHide
 const toggleHide=hide.onToggle
 hide.onToggle=next=>{
  if(toggleHide(next)===false)return false
  keepBox.hidden=!next
 }
 toggle('memoirAuto','自动维护','自动填表、总结并补齐到期批次，可能产生费用','将从已保存的进度开始补齐历史，按来源设置发送聊天素材（含酒馆已隐藏的剧情），可能产生费用。继续？')
 const opts=fold(f,'注入宏与召回关键词','将以下两个宏各放进世界书或预设一次。')
 opts.append(make('pre','','{{memory_table}}\n{{memory_recall}}'))
 const re=input(opts,'补充关键词正则 · 读取捕获组，留空关闭',m.memoirPattern)
 opts.append(button('保存关键词规则',()=>{
  if(!same(chat))throw Error('聊天已切换')
  if(re.value)new RegExp(re.value,'mu')
  m.memoirPattern=re.value
  ctx().saveMetadataDebounced()
  globalThis.toastr?.success('已保存关键词规则','拾忆')
 }))
 const task=card(grid,'记忆任务')
 const titles={table:'记忆表格',small:'小总结',embedding:'向量索引'}
 scheduleEditor(task,config,s,titles)
 progressEditor(task,s)
 const now=button(active.has(chat)?'处理中…':'立即总结',async()=>{
  if(!same(chat))throw Error('聊天已切换')
  if(ctx().isGenerating?.())throw Error('请等待本轮生成结束')
  const {config:latest}=await rpc('config')
  askRun(await sync(),latest)
 },true)
 now.classList.add('mm-now')
 now.disabled=active.has(chat)
 task.children[0].append(now)
 for(const k of Object.keys(titles)){
  const assigned=!!config.assign[k],vec=k==='embedding',plan=s.plan[k]
  const last=vec?0:plan.manualEnd
  const ready=vec||last>=plan.start
  const desc=make('div','mm-description')
  let info=assigned?s.index:'未绑定向量模型'
  if(!vec){
   info='每 '+config.period[k]+' 楼 · 顺延 '+config.delay[k]+' 楼'
   if(assigned){
    const when=plan.ready?'已到期':'第 '+plan.trigger+' 楼触发'
    info+='\n下批 '+plan.start+'–'+plan.end+' 楼 · '+when
   }
  }
  desc.append(make('b','',titles[k]))
  if(!vec){
   const label=s.until[k]>=0?'进度至第 '+s.until[k]+' 楼':'尚未处理'
   desc.append(make('small','mm-progress',label))
  }
  desc.append(make('small','',info))
  const btn=button(!assigned?'配置':vec?'补建':ready?(plan.ready?'执行':'提前'):'等待',async()=>{
   if(!assigned)return show('settings')
   if(vec){await rpc('build',{chat});return show()}
   if(!plan.ready&&!confirm('尚未到期，手动处理第 '+plan.start+'–'+last+' 楼？后续继续按原定周期触发。'))return
   await start(s,k,last);await show('logs')
  })
  btn.disabled=assigned&&!ready
  btn.setAttribute('aria-label',titles[k]+' · '+btn.textContent)
  btn.className=assigned&&ready?'mm-run':'mm-link'
  if(!assigned)btn.append(icon('arrow'))
  const line=make('div','mm-job')
  line.append(icon(k),desc,btn);task.append(line)
 }
 if(s.fork!=null)task.append(make('p','','分支已复制前 '+s.fork+' 条共有消息内的有效批次'))
 main.append(make('div','mm-version','前端 '+VERSION+'　·　后端 '+ver))
}

async function show(which=view,selectedJob){
 clearTimeout(timer)
 const epoch=++pageId
 view=which
 main.dataset.view=which
 if(!win.open)win.showModal()
 if(typeof getComputedStyle==="function"){
  const rgb=getComputedStyle(win).color.match(/[0-9.]+/g)?.slice(0,3).map(Number)
  win.dataset.tone=rgb&&rgb[0]*.299+rgb[1]*.587+rgb[2]*.114>145?"dark":"light"
 }
 for(const b of tabs.children)b.classList.toggle('current',b.dataset.key===which)
 main.replaceChildren(make('p','','正在读取…'));main.scrollTop=0
 try{
  const {ver,config,admin}=await rpc('config')
  if(epoch!==pageId)return
  if(ver!==VERSION)throw Error('版本不同，请同时更新前后端。前端 '+VERSION+' · 后端 '+ver)
  main.replaceChildren()
  if(which==='prompts')return await promptPanel(config,epoch)
  if(which==='settings')return settings(config,admin)
  if(which==='rules')return await rulesPanel(epoch)
  if(which==='demo'){
   const box=card(main,'离线试用 · 4 条示例切片','小林在车站包扎伤口，手帕上的刺绣和站外的末班车分别记在两条细节里。试试只问刺绣，或搜索「大雾」。不会读取聊天或调用模型。')
   const q=input(box,'测试查询','银白莲花')
   const result=make('div');main.append(result)
   async function preview(){
    const r=await rpc('demo',{query:q.value})
    result.replaceChildren()
    const output=card(result,r.chosen.length+' 个事件 · '+r.chosen.reduce((n,c)=>n+c.details.length,0)+' 条细节','以下是召回宏将提供的 YAML。')
    output.append(make('pre','',r.yaml||'没有命中'))
    const d=make('details');d.append(make('summary','','查看评分依据'),make('pre','',fmt(r.channels)));output.append(d)
   }
   box.append(button('本地检索',preview,true))
   return await preview()
  }
  const s=await sync(),chat=s.chat,m=ctx().chatMetadata
  if(epoch!==pageId)return
  if(which==='overview')overview(s,m,config,ver)
  else if(which==='logs')await logs(chat,epoch,selectedJob)
  else if(which==='library')await library(chat,s,epoch)
  else if(which==='record')await record(chat,config,epoch)
 }catch(e){if(epoch===pageId)main.replaceChildren(make('p','warn',e.message),button('重试',()=>show()))}
}

async function promptPanel(c,epoch){
 const data=await rpc('promptPlans')
 if(epoch!==pageId)return
 const titles={small:'小总结',table:'增量填表',test:'连接测试'}
 const panel=card(main,'提示词方案','每个任务独立选用方案，保存后对当前酒馆用户的所有聊天生效。')
 const task=input(panel,'任务','small','select',Object.entries(titles))
 const picker=input(panel,'查看方案','','select')
 const state=make('p','mm-plan-state'),editor=make('div','mm-plan-editor')
 const footer=make('div','rules-footer'),status=make('p','', '内置方案只读')
 const key=()=>task.value
 const entries=()=>[...data.builtins,...data.custom].filter(p=>p.task===key())
 const current=()=>entries().find(p=>p.id===picker.value)
 const dirty=()=>{status.textContent='有未保存的改动'}
 const display=p=>(data.builtins.includes(p)?'内置 · ':'自定义 · ')+p.name
 function create(copy){
  const origin=current()
  const prefix=copy?origin.name.slice(0,48)+' · 副本':titles[key()]+'方案'
  let n=1
  while([...data.builtins,...data.custom].some(p=>p.name===prefix+' '+n))n++
  const p={id:'p'+Date.now().toString(36)+Math.random().toString(36).slice(2,9),task:key(),name:prefix+' '+n,text:copy?origin.text:''}
  data.custom.push(p)
  render(p.id);dirty()
 }
 panel.append(state)
 row(panel,button('＋ 新建方案',()=>create(false)),button('复制为自定义',()=>create(true)))
 panel.append(editor)
 function render(id=data.active[key()]){
  const all=entries()
  picker.replaceChildren(...all.map(p=>new Option(display(p),p.id)))
  picker.value=id
  const p=current(),builtin=data.builtins.includes(p)
  editor.replaceChildren()
  const describe=()=>{state.textContent='当前选用 · '+all.find(x=>x.id===data.active[key()]).name}
  describe()
  if(!builtin){
   const name=input(editor,'方案名称',p.name)
   name.maxLength=60
   name.oninput=()=>{p.name=name.value;picker.options[picker.selectedIndex].textContent=display(p);describe();dirty()}
  }
  const text=input(editor,builtin?'内置提示词 · 只读':'提示词正文',p.text,'area')
  text.rows=16;text.readOnly=builtin;text.spellcheck=false
  if(!builtin)text.oninput=()=>{p.text=text.value;dirty()}
  const selected=data.active[key()]===id
  const use=button(selected?'已选用':'选用此方案',()=>{data.active[key()]=id;render(id);dirty()},!selected)
  use.disabled=selected
  const actions=[use]
  if(!builtin)actions.push(button('删除方案',()=>{
   if(selected)throw Error('请先选用同一任务的其他方案')
   if(confirm('删除「'+p.name+'」？保存全部方案后生效。')){
    data.custom.splice(data.custom.indexOf(p),1)
    render();dirty()
   }
  }))
  row(editor,...actions)
  if(key()!=='test'){
   const root=key()==='small'?'Memory、Thing、Floor、Tag、Content':'Operations 与操作行'
   editor.append(make('p','','保留 '+root+' 等输出格式。{{start}} 和 {{end}} 会替换为本批首末楼号，缺少时自动补充楼层范围。'))
   const after=fold(editor,'调用时追加的内容','先追加「连接」中的补充提示词，再附上清洗后的素材。可在日志查看实际发送的完整提示词。')
   after.append(make('pre','',c.extra?.[key()]||'（无补充提示词）'),make('p','',key()==='small'?'本批原文与此前最多 25 条事件摘要。':'当前表格、锁定路径、本批原文和此前最多 5 楼参考消息。'))
  }else editor.append(make('p','','仅用于生成模型的连接测试。向量服务单独测试维度。'))
 }
 picker.onchange=()=>render(picker.value)
 task.onchange=()=>render()
 const save=button('保存全部方案',async()=>{
  const payload=()=>({active:data.active,custom:data.custom})
  const snapshot=fmt(payload())
  try{
   const saved=await rpc('savePromptPlans',{...payload(),version:data.version})
   data.version=saved.version
   status.textContent=snapshot===fmt(payload())?'方案已保存':'有未保存的改动'
  }catch(e){status.textContent=e.message;throw e}
 },true)
 footer.append(status,save);main.append(footer)
 render()
}

// An empty control omits the parameter. Zero is an explicit value.
function numberFields(parent,source,defs){
 const grid=make('div','mm-param-grid'),fields=[]
 parent.append(grid)
 for(const [key,label,min,max,placeholder,decimal] of defs){
  const f=input(grid,label,source[key]??'','number')
  f.min=min;f.step=decimal?'any':1;f.inputMode=decimal?'decimal':'numeric'
  if(max!=null)f.max=max
  f.placeholder=placeholder||'留空不传'
  fields.push({f,key,label})
 }
 return ()=>{
  const values={}
  for(const {f,key,label} of fields){
   if(!f.checkValidity())throw Error('请检查「'+label+'」的数值与范围')
   if(f.value!=='')values[key]=Number(f.value)
  }
  return values
 }
}
const generationFields=[
 ['max','最大输出 Token',1,null,'默认 4096'],['temperature','温度',0,null,'',true],
 ['topK','Top K',0],['topP','Top P',0,1,'0–1',true],
]
const retriesField=['retries','失败重试（0–3）',0,3,'默认 0']
function generationSettings(parent,p){
 const readNumbers=numberFields(parent,p,generationFields)
 const retryBox=make('div');parent.append(retryBox)
 const retries=numberFields(retryBox,p,[retriesField])
 let stream=p.stream!==false
 switchRow(parent,'流式输出',stream).onToggle=v=>{stream=v}
 parent.append(make('p','','采样项留空时不传，填 0 会发送 0。请按模型支持情况设置，部分接口不接受 Top K。'))
 return {update:st=>{retryBox.hidden=st},read:()=>({...readNumbers(),...(!retryBox.hidden?retries():{}),stream})}
}
function taskOverrides(parent,src){
 const title=fold(parent,'单独设置生成参数','留空沿用连接参数。重试仅用于直连接口。')
 const read=numberFields(title,src,[...generationFields,retriesField].map(d=>{const a=[...d];a[4]='跟随连接';return a}))
 const stream=input(title,'流式输出',src.stream==null?'':String(src.stream),'select',[['','跟随连接'],['true','开启'],['false','关闭']])
 const model=input(title,'覆盖模型 ID 或酒馆连接 ID',src.model||'')
 model.placeholder='跟随连接'
 return ()=>({...read(),...(stream.value?{stream:stream.value==='true'}:{}),...(model.value.trim()?{model:model.value.trim()}:{})})
}

function settings(c,admin){
 const profiles=ctx().extensionSettings?.connectionManager?.profiles||[]
 const form=card(main,'连接中心','密钥保存在酒馆用户目录。外部接口接收相应的正文或向量化文本。请使用可信接口。'+(admin?'':' 非管理员限用酒馆连接。'))
 const list=make('div'),refs=[]
 form.append(list)
 const bindings=card(main,'任务绑定','在概览的「周期与顺延」中设置时间。填表另读此前 5 楼作参考。')
 const selects={},extra={},overrides={}
 function choices(){
  for(const [key,el] of Object.entries(selects)){
   const old=el.dataset.ready?el.value:c.assign[key]||''
   el.dataset.ready='1'
   el.replaceChildren(new Option('停用',''))
   for(const r of refs)if((key==='embedding')===(r.kind.value==='embed'))el.add(new Option(r.name.value,r.id))
   el.value=old
   if(el.selectedIndex<0)el.selectedIndex=0
  }
 }
 function add(p){
  const item=make('details')
  item.open=!p.id
  item.append(make('summary','',p.name||'新连接'))
  const name=input(item,'连接名称',p.name||'我的连接')
  const kind=input(item,'协议',p.kind||'st','select',[['st','酒馆连接配置'],...(admin?[['openai','OpenAI 兼容'],['gemini','Gemini 原生'],['anthropic','Anthropic 原生'],['embed','OpenAI 兼容 Embedding']]:[])])
  const local=make('div'),remote=make('div')
  item.append(local,remote)
  const st=input(local,'酒馆连接 · 调用时需保持页面打开',p.model,'select',profiles.map(x=>[x.id,x.name]))
  if(!p.model&&profiles.length)st.selectedIndex=0
  const url=input(remote,'API 根地址（含版本路径）',p.url)
  const key=input(remote,p.hasKey?'密钥 · 留空保留，输入 - 清除':'密钥',null,'password')
  const model=input(remote,'模型 ID',p.kind==='st'?'':p.model)
  const gen=make('div'),vec=make('div')
  item.append(gen,vec)
  const generation=generationSettings(gen,p)
  const readVector=numberFields(vec,p,[['dimensions','向量维度',1,null,'模型默认'],['batch','每批切片（1–32）',1,32,'默认 8']])
  const queryPrefix=input(vec,'查询前缀',p.queryPrefix),docPrefix=input(vec,'文档前缀',p.docPrefix)
  const ref={id:p.id||('c'+Date.now()+Math.floor(Math.random()*1000)),name,kind,read:()=>{
   const opt=kind.value==='embed'?{...readVector(),queryPrefix:queryPrefix.value||(p.queryPrefix==null?undefined:''),docPrefix:docPrefix.value||(p.docPrefix==null?undefined:'')}:generation.read()
   return {...opt,name:name.value,id:ref.id,kind:kind.value,url:kind.value==='st'?'':url.value.trim(),key:key.value,model:kind.value==='st'?st.value:model.value.trim()}
  }}
  refs.push(ref)
  function update(){
   local.hidden=kind.value!=='st';remote.hidden=!local.hidden
   gen.hidden=kind.value==='embed';vec.hidden=!gen.hidden;generation.update(!local.hidden)
   url.placeholder=({openai:'https://api.openai.com/v1',gemini:'https://generativelanguage.googleapis.com/v1beta',anthropic:'https://api.anthropic.com/v1',embed:'https://api.openai.com/v1'})[kind.value]||''
   choices()
  }
  kind.onchange=update;name.onchange=choices;update()
  row(item,button('测试已保存连接',async()=>{
   if(kind.value==='st'){
    const saved=c.profiles.find(x=>x.id===ref.id)
    if(saved?.kind!=='st')throw Error('请先保存连接')
    const plans=await rpc('promptPlans')
    const content=[...plans.builtins,...plans.custom].find(x=>x.task==='test'&&x.id===plans.active.test).text
    const params=Object.fromEntries(Object.entries({temperature:saved.temperature,top_k:saved.topK,top_p:saved.topP}).filter(([,v])=>Number.isFinite(v)))
    const data=await ctx().ConnectionManagerRequestService.sendRequest(saved.model,[{role:'user',content}],128,{stream:false,extractData:true,includePreset:false},params)
    if(!data?.content)throw Error('未收到正文')
    item.append(make('p','',data.content.slice(0,200)))
   }else item.append(make('p','',(await rpc('test',{profile:ref.id})).text))
  }),button('移除',()=>{refs.splice(refs.indexOf(ref),1);item.remove();choices()}))
  list.append(item)
 }
 c.profiles.forEach(add)
 form.append(button('＋ 新建连接',()=>add({})))
 for(const [k,n] of Object.entries(names)){
  selects[k]=input(bindings,n,c.assign[k],'select')
  if(k!=='embedding'){
   const group=fold(bindings,n+' · 参数与补充提示词','主提示词可在「提示词」页查看或新建方案。')
   overrides[k]=taskOverrides(group,c.overrides?.[k]||{})
   extra[k]=input(group,'补充提示词',c.extra?.[k])
  }
 }
 choices()
 const more=fold(card(main),'高级设置','每行一条词典记录，例如 ALIAS|本名|别名 或 RELATION|称呼者|哥哥|姓名。')
 const dict=input(more,'词典',c.dict,'area')
 const locks=input(more,'锁定路径 · 一行一条，例如 人物>姓名>基础信息',c.locks.join('\n'),'area')
 const options=input(more,'评分参数 · 最多 25 个事件',fmt({min:42,detail:46,sim:.35,limit:25,graph:true,prf:true,weights:defaults,...c.options}),'area')
 const save=button('保存全部连接与参数',async()=>{
  const cfg={profiles:refs.map(r=>r.read()),extra:{},assign:{},dict:dict.value,locks:locks.value.split('\n').filter(Boolean),overrides:{...c.overrides},options:parseJSON(options.value)}
  for(const k in selects){
   cfg.assign[k]=selects[k].value
   if(extra[k]){cfg.extra[k]=extra[k].value;cfg.overrides[k]=overrides[k]()}
  }
  if(cfg.profiles.some(p=>!p.model||p.kind!=='st'&&!p.url))throw Error('请填写连接地址和模型')
  await rpc('save',{config:cfg});wakeAuto();globalThis.toastr?.success('配置已保存','拾忆');await show()
 },true)
 save.classList.add('save');main.append(save)
}
function rangeLabel(start,end){
 return '第 '+start+(start===end?'':'–'+end)+' 楼'
}
function sourceLabel(r){
 const spans=[]
 for(const n of r.floors){
  if(spans.length&&spans.at(-1)[1]+1===n)spans.at(-1)[1]=n
  else spans.push([n,n])
 }
 return spans.map(([a,b])=>rangeLabel(a,b)).join('、')
}
async function idleChat(chat){
 if(!same(chat)||active.has(chat)||ctx().isGenerating?.())throw Error('请在当前聊天空闲时操作')
 const s=await sync()
 if(s.chat!==chat)throw Error('聊天已切换')
 return s
}
async function finishLibrary(chat){
 if(!same(chat))return
 generation++;cache={}
 await show('library')
}
function sliceLibrary(data,chat){
 const box=card(main,'记忆切片','展开事件可编辑正文、细节或重做所属的小总结。')
 const rows=new Map(data.rows.map(r=>[r.id,r]))
 const parts=new Map(),ranges=new Map()
 for(const b of data.batches)for(const id of b.events)ranges.set(id,b)
 for(const d of data.rows)if(d.parent){
  if(!parts.has(d.parent))parts.set(d.parent,[])
  parts.get(d.parent).push(d)
 }
 const events=data.rows.filter(r=>!r.parent).reverse()
 const undo=data.undoRedo
 if(undo)box.append(button('撤销重做 · '+rangeLabel(undo.start,undo.end),async()=>{
  if(!confirm('恢复这次重做前的事件、细节和引用？'))return
  await idleChat(chat)
  await rpc('undoRedo',{chat,id:undo.id,revision:data.revision})
  await finishLibrary(chat)
 }))
 if(!events.length){box.append(make('p','','完成小总结后，事件会按来源楼层显示在这里。'));return}
 const q=input(box,'查找正文、标签或楼层')
 const list=make('div');box.append(list)
 function edit(d,r){
  const panel=fold(d,r.parent?'编辑细节':'编辑事件')
  panel.ontoggle=()=>{
   if(!panel.open||panel.dataset.ready)return
   panel.dataset.ready='1'
   const body=input(panel,'正文',r.content,'area'),tags=input(panel,'标签 · JSON',fmt(r.tags),'area')
   panel.append(button('保存这条记忆',async()=>{
    await rpc('edit',{chat,revision:data.revision,id:r.id,content:body.value,tags:parseJSON(tags.value),previous:r})
    await finishLibrary(chat)
   }))
  }
 }
 function render(limit=40){
  list.replaceChildren()
  const query=q.value.trim()
  const match=events.filter(r=>!query||r.floors.includes(Number(query))||[r,...parts.get(r.id)||[]].some(v=>v.content.includes(query)||v.tags.flat().join(' ').includes(query)))
  list.append(make('p','',match.length+' 个事件'))
  for(const r of match.slice(0,limit)){
   const d=make('details','mm-slice')
   const title=make('summary'),lead=make('span')
   const details=parts.get(r.id)||[]
   lead.append(make('small','',sourceLabel(r)+'　·　'+details.length+' 条细节'),make('span','',r.content.slice(0,80)+(r.content.length>80?'…':'')))
   title.append(lead);d.append(title)
   d.ontoggle=()=>{
    if(!d.open||d.dataset.ready)return
    d.dataset.ready='1'
    const b=ranges.get(r.id),label=rangeLabel(b.start,b.end)
    const redo=button('重做小总结 · '+label,async()=>{
     if(!confirm('将'+label+'的原文按当前正则清洗后发给小总结模型，可能产生费用。会重新生成这段的全部 '+b.events.length+' 个事件，预览确认后才替换。其他楼层和表格保持原样。'))return
     const current=await idleChat(chat)
     if(current.revision!==data.revision)throw Error('记忆已变化，请重新打开')
     const id=await start(current,'small',b.end,false,b.start)
     if(same(chat))await show('logs',id)
    })
    row(d,redo)
    d.append(make('p','mm-text',r.content),make('p','',r.tags.map(t=>t.slice(1).join(' · ')).join('　')))
    for(const [id,why] of r.related||[])if(rows.has(id))d.append(make('p','',why+' · '+rows.get(id).content))
    edit(d,r)
    for(const part of details){
     d.append(make('p','mm-text',part.content))
     edit(d,part)
    }
   }
   list.append(d)
  }
  if(match.length>limit)list.append(button('继续显示',()=>render(limit+40)))
 }
 render();q.oninput=()=>render()
}
async function library(chat,s,epoch){
 const data=await rpc('data',{chat})
 if(epoch!==pageId)return
 const editor=card(main,'常驻表格','剧情追踪随填表更新，只保留重要进展和未决事项。可编辑各层级，锁定路径可防止模型改写。')
 const plots=Object.entries(data.table.剧情追踪||{})
 const track=fold(editor,'剧情追踪 · '+plots.length+' 条',plots.length?'':'暂时没有进行中的剧情。')
 for(const [title,plot] of plots)track.append(make('b','',title),make('p','',typeof plot==='string'?plot:fmt(plot)))
 if(data.legacyStories?.length){
  const old=fold(editor,'旧版故事线存档','仅供查阅和导出。要继续追踪，可把仍有效的进展写进表格。')
  for(const r of data.legacyStories)old.append(make('b','',r.title),make('p','',[r.content,r.pending].filter(Boolean).join('\n')))
 }
 const panel=fold(editor,'编辑表格与导出')
 const area=input(panel,'编辑 JSON · 注入自动转 YAML',fmt(data.table),'area')
 area.rows=12
 row(panel,button('保存表格',async()=>{
  await rpc('table',{chat,value:parseJSON(area.value),previous:data.table,revision:data.revision})
  await finishLibrary(chat)
 },true),button('导出本聊天数据',()=>download(data,'Memoir')))
 if(data.archived)panel.append(button('导出最近一次因改楼失效的批次',async()=>download(await rpc('archive',{chat}),'Memoir-Archive')))
 sliceLibrary(data,chat)
 const words=card(main,'本聊天词典','每行一条。示例 ALIAS|船长|老张 或 SYNONYM|身体状态|受伤|挂彩,负伤。')
 const dict=input(words,'本地规则',data.localDict,'area')
 words.append(button('保存聊天词典',async()=>{
  await rpc('localDict',{chat,value:dict.value,previous:data.localDict})
  await show()
 }))
 if(data.dictionary.length)words.append(make('pre','',data.dictionary.join('\n')))
}
function reviewRedo(parent,chat,j){
 const {before,after,targets}=j.review
 const panel=card(parent,'核对重做结果 · '+rangeLabel(j.start,j.end),'旧切片仍在使用。替换只更新这段小总结和选定的引用，进度、后续正文与表格不变。')
 const describe=r=>sourceLabel(r)+' · '+r.content
 const events=after.filter(r=>!r.parent)
 const options=[['','请选择'],...events.map(r=>[r.id,describe(r)]),['drop','解除这条关联']]
 const links={}
 for(const [title,rows] of [['新切片',after],['原切片',before]]){
  const group=fold(panel,title+' · '+rows.filter(r=>!r.parent).length+' 个事件')
  group.open=rows===after
  for(const r of rows){
   group.append(make('p',r.parent?'':'mm-text',r.parent?'细节 · '+r.content:describe(r)))
   group.append(make('small','',r.tags.map(t=>t.join(' · ')).join('　')))
  }
 }
 for(const [id,refs] of Object.entries(targets)){
  panel.append(make('p','','原事件「'+before.find(r=>r.id===id).content+'」仍被引用。'))
  for(const r of refs)panel.append(make('p','',r.why+' · '+r.content))
  links[id]=input(panel,'将以上引用指向','', 'select',options)
 }
 const note=make('p')
 panel.append(note)
 row(panel,button('放弃重做',async()=>{
  if(!same(chat)||!confirm('放弃本次预览，继续使用原记忆？'))return
  await rpc('discardRedo',{chat,id:j.id})
  await show('library')
 }),button('确认替换',async()=>{
  try{
   const choices={}
   for(const [id,el] of Object.entries(links)){
    if(!el.value)throw Error('请先选择引用去向')
    choices[id]=el.value==='drop'?null:el.value
   }
   await idleChat(chat)
   await rpc('applyRedo',{chat,id:j.id,revision:j.revision,links:choices})
   await finishLibrary(chat)
  }catch(e){note.textContent=e.message}
 },true))
}
async function record(chat,c,epoch){
 const original=await rpc('record',{chat})
 if(epoch!==pageId)return
 if(!original){card(main,'还没有真实召回','开启召回并在预设里加入宏后，正常生成一轮即可查看。');return}
 const box=card(main,'重新试算','使用同一查询与本地向量，不发 API 请求。仅保留上次真实结果。')
 if(original.opts)delete original.opts.budget
 const opt=input(box,'评分配置',fmt({min:42,detail:46,limit:25,weights:defaults,...original.opts}),'area')
 const output=make('div');main.append(output)
 function paint(r,trial){
  output.replaceChildren()
  if(trial){
   const diff=(a,b)=>a.chosen.filter(x=>!b.chosen.some(y=>x.id===y.id)).map(x=>sourceLabel(x.item)+' '+x.item.content.slice(0,30)).join('、')||'无'
   card(output,'试算差异','新增 '+diff(r,original)+' · 移除 '+diff(original,r))
  }
  const n=r.chosen.reduce((sum,e)=>sum+e.details.length,0)
  const text=card(output,r.chosen.length+' 个事件 · '+n+' 条细节 · 覆盖 '+r.coverage+' 楼',r.warning||'宏输出共 '+r.yaml.length+' 字符，不含表格。')
  text.append(make('pre','',r.yaml||'没有相关事件'))
  const score=card(output,'入选理由与落选记录','raw 中的数值为各路原始分和名次。direct / graph / prf 分别对应直接、扩散和反馈分。')
  for(const item of [...r.chosen,...r.skipped]){
   const d=make('details')
   d.append(make('summary','',(item.out?'入选 ':'落选 ')+sourceLabel(item.item)+' · '+(item.final??item.score).toFixed(1)+'　'+item.item.content.slice(0,35)),make('pre','',fmt(item)));score.append(d)
  }
  const d=make('details');d.append(make('summary','','输入、反馈与四路候选'),make('pre','',fmt({query:r.query,expanded:r.expanded,channels:r.channels,table:r.table})));score.append(d)
 }
 row(box,button('重新试算',async()=>paint(await rpc('trial',{chat,opts:parseJSON(opt.value)}),true),true),button('真实结果',()=>paint(original,false)),button('导出记录',()=>download(original,'Memoir-Recall')))
 paint(original,false)
}
async function logs(chat,epoch,selectedJob){
 const jobTitle=j=>(j.redo?'重做小总结':names[j.kind]||'历史任务')+' · '+rangeLabel(j.start,j.end)
 const status=j=>({review:'待确认',done:'已完成',running:'生成中',browser:'酒馆生成中',failed:'失败',interrupted:'已中断',discarded:'已放弃',undone:'已撤销'}[j.status]||j.status)
 const labels=new Map()
 const arr=await rpc('logs',{chat})
 if(epoch!==pageId)return
 if(!arr.length){card(main,'暂无日志','到概览选择下一批任务，或开启自动维护。');return}
 const body=card(main,'任务日志','按聊天保存最近 25 次任务。日志含本批原文，请勿公开分享。')
 body.append(button('清除已结束日志',async()=>{
  if(!confirm('删除本聊天已结束的任务日志？待确认的重做预览也会清除，已入库记忆不受影响。'))return
  await rpc('clearLogs',{chat});await show()
 }))
 const details=make('div');main.prepend(details)
 let selected
 async function pick(id){
  selected=id;clearTimeout(timer)
  const j=await rpc('log',{chat,id})
  if(epoch!==pageId||selected!==id)return
  const pending=['running','browser'].includes(j.status)
  details.replaceChildren()
  if(labels.has(id))labels.get(id).textContent=jobTitle(j)+' · '+status(j)
  if(j.status==='review')reviewRedo(details,chat,j)
  const detail=card(details,jobTitle(j),j.error||status(j))
  detail.append(make('pre','',fmt({方案:j.planName,model:j.model,firstMs:j.first,totalMs:j.ms,usage:j.usage,preview:j.preview})))
  if(j.outputRules?.length)detail.append(make('p','','模型返回规则在收齐后执行。流式预览为原始内容，手动修复直接解析，不重复处理。'))
  if(j.originalOutput!=null){
   const raw=make('details');raw.append(make('summary','','清洗前的模型返回'),make('pre','',j.originalOutput));detail.append(raw)
  }
  const edit=input(detail,'模型返回',j.output,'area');edit.readOnly=!kinds.includes(j.kind)||!['failed','interrupted'].includes(j.status)
  const req=make('details');req.append(make('summary','','完整提示词'),make('pre','',j.prompt));detail.append(req)
  if(!edit.readOnly)detail.append(button('重新解析并提交',async()=>{await rpc('repair',{chat,id,text:edit.value});await show('logs',id)},true))
  detail.append(button('导出日志',()=>download(j,'Memoir-Log')))
  if(pending)timer=setTimeout(()=>pick(id).catch(notify),650)
 }
 for(const j of arr){
  const btn=button(jobTitle(j)+' · '+status(j),async()=>{await pick(j.id);main.scrollTop=0})
  labels.set(j.id,btn);body.append(btn)
 }
 await pick(selectedJob||arr.find(j=>j.status==='review')?.id||arr[0].id)
}
function install(){
 const c=ctx()
 reg('memory_table','table');reg('memory_recall','yaml')
 const brand=make('b','mm-brand','拾忆')
 brand.prepend(icon('book'))
 brand.append(make('em','','Memoir'))
 const demo=button('离线试用',()=>show('demo'))
 demo.prepend(icon('flask'))
 const close=button('关闭',()=>win.close())
 close.className='mm-close'
 close.setAttribute('aria-label','关闭')
 close.append(icon('close'))
 head.append(brand,demo,close)
 for(const [id,name] of Object.entries({overview:'概览',library:'记忆库',record:'上次召回',logs:'日志',rules:'正则',prompts:'提示词',settings:'连接'})){
  const b=button(name,()=>show(id));b.dataset.key=id;tabs.append(b)
 }
 win.id='st-memoir-panel'
 win.setAttribute('aria-label','拾忆 · 记忆管理')
 win.append(head,tabs,main);win.onclose=()=>{clearTimeout(timer);pageId++;main.replaceChildren()}
 document.body.append(win)
 // The wand is rendered asynchronously in some SillyTavern builds.
 function mount(){
  const host=document.querySelector('#extensionsMenu')
  if(!host)return false
  if(document.querySelector('#st-memoir-wand'))return true
  const open=make('div','list-group-item flex-container flexGap5')
  open.id='st-memoir-wand'
  open.tabIndex=0
  open.setAttribute('role','button')
  open.append(make('div','fa-solid fa-book-open extensionsMenuExtensionButton'),make('span','','拾忆'))
  open.onclick=()=>show('overview')
  open.onkeydown=e=>{if(['Enter',' '].includes(e.key)){e.preventDefault();open.click()}}
  host.append(open)
  return true
 }
 if(!mount()){
  const watcher=new MutationObserver(()=>{if(mount())watcher.disconnect()})
  watcher.observe(document.body,{childList:true,subtree:true})
 }
 c.eventSource.on(c.eventTypes.CHAT_CHANGED,()=>{generation++;cache={};if(win.open)win.close();enterChat()})
 if(c.eventTypes.MESSAGE_SENT)c.eventSource.on(c.eventTypes.MESSAGE_SENT,()=>{
  clearTimeout(autoTimer)
  clearTimeout(entryTimer);entryEpoch++;checking=false
  void maintain(false,true).catch(notify)
 })
 for(const key of ['GENERATION_ENDED','MESSAGE_RECEIVED','MESSAGE_EDITED','MESSAGE_DELETED','MESSAGE_SWIPED']){
  if(c.eventTypes[key])c.eventSource.on(c.eventTypes[key],wakeAuto)
 }
 enterChat()
}
install()

async function rulesPanel(epoch){
 let scope=''
 try{scope=identity().scope}catch{}
 const draft=await rpc('rules',{scope})
 if(epoch!==pageId)return
 if(!draft.supportsSummary)throw Error('请先更新拾忆后端并重启酒馆，以保存摘要设置')
 const stages=[['table','填表'],['small','小总结'],['query','召回查询'],['output','模型返回']]
 const sources=[['ai','AI 消息'],['user','用户消息']]
 draft.presets??=[]
 draft.bindings??={}
 draft.localBindings??={}
 const assignment=card(main,'任务分配')
 const scopeTitle=scope?(scope.startsWith('g:')?'本群聊':'本角色卡'):''
 const target=input(assignment,'应用范围',scope?'local':'global','select',[['global','全局默认'],...(scope?[['local',scopeTitle]]:[])])
 const bindList=make('div','mm-bindings')
 assignment.append(bindList)
 const legacy=()=>[['global','原有规则 · 全局'],...(scope?[['local','原有规则 · '+scopeTitle]]:[])]
 const intro=card(main,'正则预设','先提取保留，再排除，最后替换。')
 const group=input(intro,'正在编辑',scope?'local':'global','select',legacy())
 const activePreset=()=>draft.presets.find(p=>p.id===group.value)
 const nameArea=make('div','mm-name')
 fold(assignment,'如何分配预设','用户消息默认跟随任务，可单独分配预设。预设内仍需开启对应的消息来源。独立通知和注释放行后按 AI 规则清洗，正文内的标记用正则排除。选择原有规则时，按每条规则开启的环节执行全局和角色卡规则。所有命名预设在当前酒馆用户内共享，角色卡可单独分配。')
 function refresh(id=group.value){
  group.replaceChildren()
  for(const [key,label] of [...legacy(),...draft.presets.map(p=>[p.id,p.name])])group.add(new Option(label,key))
  group.value=id
  nameArea.replaceChildren()
  const p=activePreset()
  if(p){
   const edit=input(nameArea,'预设名称',p.name)
   edit.maxLength=50
   edit.oninput=()=>{
    p.name=edit.value
    for(const el of [group,...bindList.querySelectorAll('select')]){
     for(const opt of el.options)if(opt.value===p.id)opt.textContent=p.name
    }
    changed()
   }
   nameArea.append(button('删除预设',()=>{
    if([draft.bindings,draft.localBindings].some(x=>Object.values(x).includes(p.id)))throw Error('请先在任务分配中解除该预设')
    if(!confirm('删除预设「'+p.name+'」？保存后生效。'))return
    draft.presets.splice(draft.presets.indexOf(p),1)
    refresh(scope?'local':'global');changed()
   }))
  }
  bindings()
  render()
 }
 function bindings(){
  bindList.replaceChildren()
  const local=target.value==='local'
  const selected=local?draft.localBindings:draft.bindings
  const named=draft.presets.map(p=>[p.id,p.name])
  const options=[['legacy','原有规则'],['off','不清洗'],...named]
  function choose(parent,key,label,items,fallback){
   const inherit=items.find(x=>x[0]===draft.bindings[key])?.[1]||items.find(x=>x[0]===fallback)?.[1]
   const choices=local?[['','跟随全局 · '+inherit],...items]:items
   const select=input(parent,label,selected[key]||(local?'':fallback),'select',choices)
   select.onchange=()=>{
    if(select.value)selected[key]=select.value
    else delete selected[key]
    stage.value=key.split(':').at(-1);preview.value='actual'
    if(key.startsWith('user:'))speaker.value='user'
    changed()
   }
   return select
  }
  function flag(parent,key,label,update){
   const value=selected[key]??draft.bindings[key]??false
   const sw=switchRow(parent,label,value)
   sw.onToggle=next=>{
    selected[key]=next
    stage.value=key.split(':').at(-1);preview.value='actual'
    if(key.startsWith('omit:'))speaker.value='user'
    update?.(next);changed()
    if(local&&reset)reset.hidden=false
   }
   const reset=local?button('恢复跟随全局 · '+label,()=>{delete selected[key];bindings();changed()}):null
   if(reset){reset.hidden=selected[key]==null;parent.append(reset)}
   return value
  }
  function queryFields(box,omit){
   const settings={...draft.bindings,...selected}
   const counts=make('div','mm-query-counts')
   box.append(counts)
   const keys=['userCount','aiCount','summaryRegex','bodyFallback']
   const reset=local?button('条数与摘要设置跟随全局',()=>{
    for(const k of keys)delete selected[k]
    bindings();changed()
   }):null
   function edit(k,value){
    selected[k]=value
    if(reset)reset.hidden=false
    stage.value='query';preview.value='actual'
    speaker.value=k==='userCount'?'user':'ai'
    changed()
   }
   let userCount
   for(const [key,label] of [['userCount','用户消息（条）'],['aiCount','AI 摘要（条）']]){
    const field=input(counts,label,settings[key]??1,'number')
    field.min=0;field.max=20;field.step=1;field.inputMode='numeric'
    field.oninput=()=>edit(key,field.value===''?'':Number(field.value))
    if(key==='userCount'){
     field.disabled=omit
     userCount=field
    }
   }
   box.append(make('p','','各取最近 0–20 条，填 0 跳过该来源。按原楼序合并为一次查询。'))
   const area=fold(box,'摘要正则','直接匹配 AI 原消息，取第一个捕获组，无捕获组时取整段匹配。留空沿用任务预设的提取规则。')
   const pattern=input(area,'表达式 · 不加两端斜杠',settings.summaryRegex?.pattern??'','area')
   pattern.rows=3;pattern.spellcheck=false
   pattern.placeholder=String.raw`例如 【摘要】([\s\S]*?)【结束】`
   const flags=input(area,'标记 · 可用 g、i、m、s、u',settings.summaryRegex?.flags??'g')
   flags.autocapitalize='off';flags.spellcheck=false
   pattern.oninput=flags.oninput=()=>edit('summaryRegex',{pattern:pattern.value,flags:flags.value})
   const fallback=switchRow(box,'无摘要时用小总结正则提取正文',settings.bodyFallback??false)
   fallback.onToggle=v=>edit('bodyFallback',v)
   box.append(make('p','','未命中时只对本楼回退。没有可用的提取规则或正文仍为空，就跳过本楼。'))
   if(reset){reset.hidden=!keys.some(k=>selected[k]!=null);box.append(reset)}
   return userCount
  }
  for(const [key,title] of stages){
   if(key==='output'){choose(bindList,key,title,options,'legacy');continue}
   const box=make('div','mm-sources')
   const lead=make('b','',title)
   box.append(lead);bindList.append(box)
   choose(box,key,'任务预设',options,'legacy')
   const user=choose(box,'user:'+key,'用户预设',[['follow','跟随任务'],...options],'follow')
   let userCount
   user.disabled=flag(box,'omit:'+key,'排除用户消息',v=>{user.disabled=v;if(userCount)userCount.disabled=v})
   if(key==='query')userCount=queryFields(box,user.disabled)
   const extra=fold(box,'系统通知与注释','默认跳过。放行后，这些消息可能发送到配置的模型。')
   flag(extra,'system:'+key,'纳入系统通知')
   flag(extra,'comment:'+key,'纳入独立注释')
  }

 }
 function createPreset(copy,forUser=false){
  const rules=copy?JSON.parse(JSON.stringify(current())):[]
  for(const r of rules){
   r.stages=stages.map(x=>x[0])
   if(!r.sources.length)r.sources=['ai']
  }
  const id='p'+Date.now().toString(36)+Math.random().toString(36).slice(2,8)
  let n=1
  const userOnly=forUser||(copy&&!!activePreset()?.userOnly)
  const prefix=userOnly?'用户预设 ':'预设 '
  while(draft.presets.some(p=>p.name===prefix+n))n++
  draft.presets.push({id,name:prefix+n,rules,userOnly})
  if(userOnly)speaker.value='user'
  preview.value='edited';refresh(id);changed()
  nameArea.querySelector('input')?.select()
 }
 target.onchange=bindings
 intro.append(nameArea)
 row(intro,button('＋ 新建预设',()=>createPreset(false)),button('＋ 用户预设',()=>createPreset(false,true)),button('复制为预设',()=>createPreset(true)))
 const status=make('p')
 const list=make('div','rule-list')
 const editor=card(main,'清洗规则')
 fold(editor,'顺序与适用范围','只处理副本，保存后从下一次任务生效。多条保留规则分别匹配原文，合并重叠区间。未设保留规则就从整段开始。拖动序号或点上下移可调整同阶段顺序。')
 const picker=make('input')
 picker.type='file';picker.accept='.json,application/json';picker.hidden=true
 const lab=card(main,'清洗测试','使用草稿试跑，不调用外部模型。')
 const preview=input(lab,'测试方式','actual','select',[['edited','当前预设或原有规则'],['actual','按任务分配']])
 preview.onchange=()=>test()
 const stage=input(lab,'测试环节','small','select',stages)
 const speaker=input(lab,'消息来源','ai','select',sources)
 const sample=input(lab,'清洗前 · 可粘贴一楼原文','题外话\n<正文>站台的灯亮了。<status>天气晴</status>列车进站了。</正文>','area')
 const result=make('pre','test-result'),report=make('p'),trace=make('p')
 let seq=0,delay
 async function test(){
  const id=++seq
  clearTimeout(delay)
  speaker.disabled=stage.value==='output'
  try{
   const key=stage.value,flags={...draft.bindings,...draft.localBindings}
   const user=speaker.value==='user'&&key!=='output'
   const own=user&&flags['user:'+key]
   const picked=own&&own!=='follow'?own:flags[key]||'legacy'
   const edited=preview.value==='edited'
   const use=edited?(activePreset()?group.value:'legacy'):picked
   const localBindings=edited?{...draft.localBindings,[key]:use,['user:'+key]:'follow',['omit:'+key]:false}:draft.localBindings
   const out=await rpc('testRules',{...draft,localBindings,edited,stage:key,speaker:speaker.value,text:sample.value})
   if(id!==seq||epoch!==pageId)return
   if(out.excluded){result.textContent='（已排除）';report.textContent='此来源已排除或条数为 0';trace.textContent='';return}
   result.textContent=out.text||'（空）'
   report.textContent=(out.via||draft.presets.find(p=>p.id===use)?.name||(use==='off'?'不清洗':'原有规则'))+' · '+sample.value.length+' → '+out.text.length+' 字符'
   if(!out.text.trim())report.textContent+=stage.value==='query'?' · 此楼不参与召回查询':' · 此结果会暂停提交'
   trace.textContent=out.steps.map(s=>s.mode==='extract'?'保留 · '+s.name+' 命中 '+s.count+' 处':({merge:'',remove:'排除 · ',replace:'替换 · '}[s.mode]||'')+s.name+' '+s.before+' → '+s.after).join('\n')||'无适用规则'
  }catch(e){if(id===seq){result.textContent='';trace.textContent='';report.textContent=e.message}}
 }
 function schedule(){seq++;clearTimeout(delay);delay=setTimeout(()=>{if(epoch===pageId)void test()},350)}
 function changed(){status.textContent='有未保存的改动';schedule()}
 const current=()=>activePreset()?.rules||draft[group.value]
 const modes=[['extract','① 提取保留'],['remove','② 排除'],['replace','③ 替换']]
 const stageName=k=>modes.find(x=>x[0]===k)[1]
 const fresh=()=>({name:'新规则',pattern:'',flags:'g',replacement:'',mode:'remove',enabled:true,sources:['ai'],stages:['table','small','query']})
 function add(template={}){
  const rule={...fresh(),...template}
  if(activePreset()?.userOnly)rule.sources=['user']
  if(activePreset())rule.stages=stages.map(x=>x[0])
  current().push(rule);render(rule);changed()
 }
 function move(from,to){
  const arr=current()
  if(from===to||to<0||to>=arr.length||arr[from].mode!==arr[to].mode)return
  const [r]=arr.splice(from,1);arr.splice(to,0,r)
  render(r);changed()
 }
 function render(focus){
  list.replaceChildren()
  if(!current().length)list.append(make('p','','本组暂无规则。可添加正文提取示例，先在下方试跑。'))
  current().sort((a,b)=>modes.findIndex(x=>x[0]===a.mode)-modes.findIndex(x=>x[0]===b.mode))
  current().forEach((r,i)=>{
   const item=make('div','rule-item'),line=make('div','rule-line')
   const handle=make('span','rule-handle','⠿ '+(i+1))
   const d=make('details')
   d.open=r===focus
   const title=make('summary','',stageName(r.mode)+' · '+r.name)
   d.append(title)
   const enabled=switchRow(line,'启用',r.enabled)
   enabled.onToggle=next=>{r.enabled=next;changed()}
   const up=button('上移',()=>move(i,i-1)),down=button('下移',()=>move(i,i+1))
   up.disabled=current()[i-1]?.mode!==r.mode;down.disabled=current()[i+1]?.mode!==r.mode
   line.prepend(handle)
   line.append(up,down,button('删除',()=>{
    if(!confirm('从草稿删除「'+r.name+'」？'))return
    current().splice(i,1);render();changed()
   }))
   handle.onpointerdown=e=>{
    handle.setPointerCapture(e.pointerId)
    item.classList.add('dragging')
    let target=i
    function reset(){
     item.classList.remove('dragging')
     list.children[target]?.classList.remove('target')
     handle.onpointermove=handle.onpointerup=handle.onpointercancel=null
    }
    handle.onpointermove=ev=>{
     list.children[target]?.classList.remove('target')
     const box=main.getBoundingClientRect()
     if(ev.clientY<box.top+36)main.scrollTop-=20
     if(ev.clientY>box.bottom-36)main.scrollTop+=20
     const n=[...list.children].findIndex(el=>el.getBoundingClientRect().bottom>ev.clientY)
     target=n<0?current().length-1:n
     list.children[target]?.classList.add('target')
    }
    handle.onpointercancel=reset
    handle.onpointerup=()=>{reset();move(i,target)}
   }
   function bind(key,label,type='text',choices=[]){
    const el=input(d,label,r[key],type,choices)
    el.oninput=()=>{r[key]=el.value;title.textContent=stageName(r.mode)+' · '+(r.name||'未命名');changed()}
    return el
   }
   bind('name','规则名称')
   const mode=bind('mode','操作','select',modes)
   const pattern=bind('pattern','表达式 · 不带 / /','area')
   pattern.rows=3;pattern.spellcheck=false
   bind('flags','标记 · g 全局，i 忽略大小写，m 多行，s 跨行，u Unicode')
   const options=make('div')
   const whole=switchRow(options,'保留完整匹配（含外层标签）',r.whole)
   const fallback=switchRow(options,'全部未命中时允许沿用原文',r.fallback)
   options.append(make('p','','默认取第一捕获组，没有捕获组则保留完整匹配。仅当所有适用的保留规则均允许时才沿用原文，否则暂停总结或跳过该楼召回。'))
   whole.onToggle=next=>{r.whole=next;changed()}
   fallback.onToggle=next=>{r.fallback=next;changed()}
   options.hidden=r.mode!=='extract';d.append(options)
   const replacement=bind('replacement','替换文本 · 支持 $1、$2 等捕获组','area')
   replacement.rows=3
   mode.onchange=()=>{r.mode=mode.value;render(r);changed()}
   replacement.parentElement.hidden=r.mode!=='replace'
   for(const [key,choices] of [['stages',stages],['sources',sources]]){
    if(key==='stages'&&activePreset())continue
    d.append(make('p','',key==='stages'?'应用环节':'消息来源 · 仅填表、小总结、召回'))
    const checks=make('div','rule-checks')
    for(const [k,label] of choices){
     const check=switchRow(checks,label,r[key].includes(k))
     check.onToggle=next=>{r[key]=next?[...r[key],k]:r[key].filter(v=>v!==k);changed()}
    }
    d.append(checks)
   }
   item.append(line,d);list.append(item)
  })
 }
 group.onchange=()=>{preview.value='edited';refresh();schedule()}
 picker.onchange=async()=>{
  try{
   const f=picker.files[0]
   if(!f)return
   if(f.size>2000000)throw Error('规则文件太大')
   const imported=parseJSON(await f.text())
   if(imported.format!=='memoir-rules-1'||!Array.isArray(imported.rules))throw Error('请选择拾忆正则组 JSON')
   const key=group.value,merged=[...current(),...imported.rules]
   await rpc('testRules',{global:merged,local:[],stage:'small',speaker:'ai',text:''})
   if(epoch!==pageId||key!==group.value)return
   if(activePreset())activePreset().rules=merged;else draft[key]=merged
   render();changed()
   status.textContent='已追加 '+imported.rules.length+' 条到草稿，检查后请保存'
  }catch(e){status.textContent=e.message}
  finally{picker.value=''}
 }
 editor.append(button('＋ 添加规则',()=>add(),true))
 const examples=fold(editor,'使用示例规则')
 row(examples,button('＋ 排除状态栏示例',()=>add({name:'排除状态栏',mode:'remove',pattern:'<status>[\\s\\S]*?</status>'})),button('＋ 保留正文示例',()=>add({name:'保留正文',mode:'extract',pattern:'<正文>([\\s\\S]*?)</正文>'})))
 editor.append(list,picker)
 row(editor,button('导入到本组',()=>picker.click()),button('导出本组',()=>download({format:'memoir-rules-1',rules:current()},'Memoir-Rules')))
 sample.oninput=schedule;stage.onchange=speaker.onchange=test
 row(lab,button('试跑草稿',test),button('读取所选来源最近一楼',()=>{
  const m=messages().filter(x=>sourceOf(x)===speaker.value&&!x.is_system).at(-1)
  if(!m)throw Error('没有对应的聊天消息')
  sample.value=m.mes;return test()
 }))
 lab.append(report,result,trace)
 const footer=make('div','rules-footer')
 const save=button('保存全部规则',async()=>{
  const snapshot=fmt([draft.global,draft.local,draft.presets,draft.bindings,draft.localBindings])
  const response=await rpc('saveRules',{scope,...draft}).catch(e=>{status.textContent=e.message;throw e})
  draft.rulesVersion=response.rulesVersion
  status.textContent=snapshot===fmt([draft.global,draft.local,draft.presets,draft.bindings,draft.localBindings])?'规则已保存':'有未保存的改动'
 },true)
 footer.append(status,save);main.append(footer)
 refresh();await test()
}
