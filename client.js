// ST-Memoir | 拾忆
const VERSION='0.1.0-alpha.19.1',ctx=()=>SillyTavern.getContext(),fmt=x=>JSON.stringify(x,null,2)
const compatibleServer=ver=>ver==='0.1.0-alpha.9'||ver==='0.1.0-alpha.10'||ver==='0.1.0-alpha.11'||ver==='0.1.0-alpha.18'||ver==='0.1.0-alpha.19'||ver===VERSION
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
 if(m.is_system&&(source==='user'||query))return false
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
let feedbackTimer
function feedback(text,type='info'){
 const msg=String(text||'操作失败')
 globalThis.toastr?.[type]?.(msg,'拾忆',{escapeHtml:true,timeOut:1800})
 // A top-layer dialog obscures toasts attached to document.body.
 if(win.open){
  const hint=win.querySelector?.('.mm-feedback')||make('div','mm-feedback')
  hint.setAttribute('role','status');hint.textContent=msg
  if(!hint.parentElement)win.append(hint)
  clearTimeout(feedbackTimer)
  feedbackTimer=setTimeout(()=>hint.remove?.(),2000)
 }
}
async function ask(text){
 const c=ctx(),safe=String(text).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('\n','<br>')
 let answer
 if(c.Popup?.show?.confirm)answer=await c.Popup.show.confirm('拾忆',safe)
 else if(c.callGenericPopup)answer=await c.callGenericPopup(safe,c.POPUP_TYPE?.CONFIRM??2)
 else throw Error('当前酒馆未提供原生确认框')
 return answer===true||answer===1
}
function notify(e){console.warn('[拾忆]',e.message);feedback(e.message,'warning')}
async function rpc(action,args={}){
 if(!args.scope&&(args.chat||action==='config')){
  try{const id=identity();if(!args.chat||args.chat===id.chat)args={scope:id.scope,chat:id.chat,...args}}catch{}
 }
 const res=await fetch('/api/plugins/st-memoir/rpc',{method:'POST',headers:ctx().getRequestHeaders(),body:JSON.stringify({...args,action})})
 if(res.status===404)throw Error('未连接后端。请在 plugins 安装 ST-Memoir-Server 并启用服务端插件后重启酒馆。')
 const r=await res.json()
 if(!res.ok)throw Error(action==='syncNative'&&r.error==='未知请求'?'请更新拾忆后端并重启酒馆':r.error||'操作失败')
 return r
}
const memo=new WeakMap()
function fingerprint(m){
 const old=memo.get(m)
 if(old&&old.name===m.name&&old.user===m.is_user&&old.mes===m.mes&&typeof m.mes==='string')return old.id
 const t=JSON.stringify([m.name,m.is_user,m.mes])
 let x=2166136261,y=0
 for(let i=0;i<t.length;i++){x=Math.imul(x^t.charCodeAt(i),16777619);y=Math.imul(y,31)+t.charCodeAt(i)|0}
 const id=x+':'+y+':'+t.length
 memo.set(m,{id,name:m.name,user:m.is_user,mes:m.mes});return id
}
async function sync(resumeIndex=false,forGeneration=false){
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
 const state=await rpc('syncNative',{...id,native:true,resumeIndex,forGeneration,legacyFloors,hashes,sources:codes.join('')})
 if(state.first!==0)throw Error('请同步更新拾忆前端和后端')
 state.hidden=hidden
 state.hashes=hashes
 state.sources=codes
 if(!same(id.chat))throw Error('聊天已切换，请重新打开')
 return {...id,...state}
}
// Only consume a structured text result. Never execute a model-supplied function.
async function decodeReply(res,progress=()=>{},metadata={}){
 let output='',closed=false,truncated=false,usage,size=0
 const calls=new Map()
 const tool=(i,name,args)=>{
  const entry=calls.get(i)||{name:'',args:''}
  if(name)entry.name=name
  if(typeof args==='string')entry.args+=args
  else if(args&&Object.keys(args).length)entry.args=JSON.stringify(args)
  size+=typeof args==='string'?args.length:0
  calls.set(i,entry)
 }
 const add=p=>{
  if(!p||p.error||p.type==='error')throw modelError(p?.error?.code||p?.status||0,JSON.stringify(p?.error||p))
  const a=p.choices?.[0],g=p.candidates?.[0],m=a?.delta||a?.message
  const reason=a?.finish_reason||p.finish_reason||g?.finishReason||p.delta?.stop_reason||p.stop_reason||p.promptFeedback?.blockReason||(m?.refusal?'refusal':null)
  if(reason)metadata.reason=reason
  if(!output&&(m?.reasoning_content||m?.reasoning||p.delta?.thinking||p.content_block?.type==='thinking'||g?.content?.parts?.some(x=>x.thought)))progress('','思考中')
  if(reason&&!['stop','STOP','end_turn','stop_sequence','tool_calls','tool_use','function_call'].includes(reason))truncated=true
  if(reason||p.type==='message_stop')closed=true
  if(p.usage||p.usageMetadata||p.message?.usage){
   const values=p.usage||p.usageMetadata||p.message?.usage
   metadata.usage=usage={...usage,...JSON.parse(JSON.stringify(values,(_,x)=>typeof x==='number'||typeof x==='object'?x:undefined))}
  }
  for(const [i,t] of (m?.tool_calls||[]).entries())tool(t.index??i,t.function?.name,t.function?.arguments)
  if(p.content_block?.type==='tool_use')tool(p.index,p.content_block.name,p.content_block.input)
  if(p.delta?.partial_json)tool(p.index,'',p.delta.partial_json)
  // ST wraps non-streaming Claude and Gemini replies in choices and also
  // preserves their native blocks, which can hold the only tool result.
  const blocks=p.responseContent?.parts??(Array.isArray(p.content)?p.content:null)
  let token=blocks??m?.content??a?.text??p.delta?.text??p.content??g?.content?.parts??p.response??p.text??''
  if(Array.isArray(token)){
   token=token.filter(x=>!x.thought&&x.type!=='thinking'&&x.type!=='redacted_thinking').map((x,i)=>{
    if(x.functionCall)tool(i,x.functionCall.name,x.functionCall.args)
    if(x.type==='tool_use')tool(i,x.name,x.input)
    return x.text||''
   }).join('')
  }
  if(typeof token==='string'&&token)output+=token
  if(output.length+size>1500000)throw Error('响应超出上限')
  if(token)progress(output)
 }
 if(typeof res==='function'){
  for await(const chunk of res()){
   if(typeof chunk.text==='string'){output=chunk.text;progress(output)}
   if(output.length>1500000)throw Error('响应超出上限')
  }
  closed=true
 }else if(res?.headers?.get('content-type')?.includes('event-stream')){
  const decoder=new TextDecoder(),reader=res.body.getReader()
  let buf=''
  const read=block=>{
   const data=block.split(/\r?\n/).filter(l=>l.startsWith('data:')).map(l=>l.slice(5).trim()).join('\n')
   if(data==='[DONE]')closed=true
   else if(data)add(JSON.parse(data))
  }
  try{
   for(;;){
    const {value,done}=await reader.read()
    buf+=decoder.decode(value,{stream:!done})
    const frames=buf.split(/\r?\n\r?\n/)
    buf=frames.pop()
    for(const frame of frames)read(frame)
    if(done)break
   }
   if(buf.trim())read(buf)
  }finally{reader.releaseLock()}
 }else{add(typeof res?.json==='function'?await res.json():res);closed=true}
 if(/safety|refusal|content_filter|blocklist|prohibited/i.test(metadata.reason||''))throw Error('模型拒答或内容过滤，未写入记忆')
 if(truncated||!closed)throw Error(/length|max_tokens/i.test(metadata.reason||'')?'响应截断，输出达到上限，保留预览，未写入记忆':'响应截断或缺少结束标志，保留预览，未写入记忆')
 if(calls.size){
  const [call]=calls.values()
  if(calls.size!==1||call.name!=='submit_story_output')throw Error('未收到可识别的工具正文')
  try{output=JSON.parse(call.args).response}catch{throw Error('工具返回不完整')}
 }
 if(typeof output!=='string'||!output.trim()||output.length>1500000)throw Error('模型返回空响应或超出长度上限')
 return {output,usage}
}
function maxOutputError(message){
 const s=String(message)
 if(/context length|context window|上下文|input tokens|prompt tokens/i.test(s))return
 const m=s.match(/(?:max[_ ]?(?:completion[_ ]?)?tokens|maxOutputTokens|max[_ ]output[_ ]tokens)[^\n]{0,110}?(?:less than or equal to|at most|must be <=|maximum(?: allowed)?(?: value)?(?: is| of)?|cannot exceed|<=|不得超过|上限为|\[\s*1\s*,)\s*[:=]?\s*(\d{2,8})\b/i)
 return m?+m[1]:undefined
}
function modelError(status,message){
 const s=String(message||'')
 const limit=maxOutputError(s)
 const type=limit?'超过模型输出上限':/context length|context window|input tokens|上下文/i.test(s)?'上下文超限':status===429?'请求频率或配额受限':status>=500?'上游服务异常':status===401||status===403?'鉴权失败':/refusal|content_filter|safety/i.test(s)?'模型拒答或内容过滤':'模型拒绝请求，请检查参数'
 return Object.assign(Error(type+(status?' · HTTP '+status:'')),{limit,http:status,retry:!limit&&(status===429||status>=500)})
}
async function generateReply(job,progress=()=>{},metadata={}){
 let cfg=job.native||job,adjusted=false,retries=0
 for(let attempt=1;;attempt++){
  Object.assign(metadata,{attempt,reason:'',http:null,usage:null})
  progress('','等待响应')
  try{
   let response
   if(job.native){
    const headers=new Headers(ctx().getRequestHeaders())
    headers.set('X-Memoir-Request',cfg.ticket)
    response=await fetch('/api/plugins/st-memoir/api/backends/chat-completions/generate',{
     method:'POST',headers,body:JSON.stringify(cfg.args),cache:'no-store',signal:AbortSignal.timeout(1200000)
    })
    metadata.http=response.status
    if(!response.ok)throw modelError(response.status,await response.text())
   }else response=await ctx().ConnectionManagerRequestService.sendRequest(job.profile,job.messages??[{role:'user',content:job.prompt}],job.max||65536,{extractData:false,includePreset:false,stream:job.stream!==false},job.sampling||{})
   return {...await decodeReply(response,progress,metadata),attempt}
  }catch(e){
   const max=e.limit||maxOutputError(e.message)
   if(max&&!adjusted&&job.id&&max<(cfg.args?.max_tokens||job.max||65536)){
    const replacement=await rpc('limitRetry',{id:job.id,chat:job.chat,max})
    adjusted=true;job={...job,...replacement};cfg=job.native||job
    continue
   }
   if(retries>=(cfg.retries??0)||!(e.retry||e instanceof TypeError||/status (429|5\d\d)/.test(e.message)))throw e
   const delay=cfg.retryDelay??[3,10,30][retries]
   retries++
   progress('',(e.http?'HTTP '+e.http+' · ':'')+'等待重试至 '+(Date.now()+delay*1000))
   await sleep(1000*delay)
  }
 }
}
async function testProfile(profile){
 const result=await rpc('test',{profile})
 return result.native?(await generateReply(result)).output.slice(0,200):result.text
}
const liveJobs=new Map()
// Save only handles when navigating away. Closing the panel leaves the request alive.
globalThis.addEventListener?.('pagehide',event=>{
 if(!event.persisted)try{sessionStorage.setItem('memoir.interrupted',JSON.stringify([...liveJobs]))}catch{}
})
async function recoverJobs(){
 try{
  const saved=JSON.parse(sessionStorage.getItem('memoir.interrupted')||'[]')
  sessionStorage.removeItem('memoir.interrupted')
  for(const [id,chat] of saved)await rpc('interruptJob',{id,chat}).catch(()=>{})
 }catch{}
}
async function viaST(chat,job){
 let last=0,pending,final='',stage=''
 const meta={}
 liveJobs.set(job.id,chat)
 const preview=(text,next='生成正文')=>{
  final=text
  if(!pending&&(stage!==next||Date.now()-last>1000)){
   stage=next;last=Date.now()
   pending=rpc('progress',{chat,id:job.id,text,stage,...meta}).catch(()=>{}).finally(()=>{pending=null})
  }
 }
 try{
  const {output,usage,attempt}=await generateReply({...job,chat},preview,meta)
  await pending
  if(output.length>5000)await rpc('progress',{chat,id:job.id,stage:'解析校验',text:output,...meta}).catch(()=>{})
  await rpc('repair',{chat,id:job.id,text:output,fromProvider:true,...meta,usage,attempt})
  if(same(chat))feedback('生成完成，可在任务日志查看结果','success')
 }catch(e){
  await pending
  const error=e.name==='TimeoutError'?'请求超时':e instanceof SyntaxError?'响应格式错误，无法解析 JSON':e.message
  await rpc('fail',{chat,id:job.id,text:final,error,...meta}).catch(()=>{})
  notify(e)
 }finally{liveJobs.delete(job.id)}
}
function stageText(j){
 const stage=(j.stage||'等待响应').replace(/等待重试至 (\d+)/,(_,n)=>Math.max(0,Math.ceil((+n-Date.now())/1000))+' 秒后重试')
 const running=['running','browser'].includes(j.status)
 return [j.status==='interrupted'?'已中断':stage,((running?Date.now()-j.at:j.ms??0)/1000).toFixed(1)+' 秒',j.first!=null?'首字 '+j.first+' ms':'',(j.chars??j.output?.length??0)+' 字',j.attempt?'第 '+j.attempt+' 次':'',j.http?'HTTP '+j.http:'',j.reason].filter(Boolean).join(' · ')
}
async function start(state,kind,end,scheduled=false,redoStart=null,options={}){
 const {chat,revision,scope}=state
 if(!same(chat))throw Error('聊天已切换')
 const first=options.from??redoStart??state.until[kind]+1
 const lo=Math.max(0,first-(kind==='table'?5:0)),slice=[]
 const ms=messages(),hiddenUsers=[]
 for(let floor=lo;floor<=end;floor++){
  const m=ms[floor]
  if(!m||state.hashes[floor]!==fingerprint(m)||sourceCode[sourceOf(m)]!==state.sources[floor])throw Error('消息已变化，请刷新')
  if(m.is_system&&sourceOf(m)==='user')hiddenUsers.push(floor)
  if(selected(m,state.policies?.[kind]))slice.push(asInput(m,floor))
 }
 const r=await rpc(options.preview?'preview':'start',{...options,chat,scope,kind,revision,rulesVersion:state.rulesVersion,start:first,end,scheduled,...(redoStart==null?{}:{redo:true}),messages:slice,hiddenUsers})
 if(options.preview)return r
 if(r.prompt&&(r.native||r.profile))void viaST(chat,r)
 return r.id
}
const kinds=['table','small']
function effective(c,scopes=[]){
 const cfg={...c,globalSchedule:{period:c.period,delay:c.delay}}
 for(const k of ['assign','period','delay','plans'])cfg[k]=Object.assign({},c[k],...scopes.map(x=>x[k]))
 return cfg
}
function autoAllowed(k,m=ctx().chatMetadata){return m['memoirAuto_'+k]??!!m.memoirAuto}
function autoOn(){return kinds.some(k=>autoAllowed(k))}
function ownedFloors(){
 return messages().flatMap((m,i)=>m.is_system&&m.extra?.stMemoirHidden===true?[i]:[])
}
let hideChain=Promise.resolve(),hideTimer
function reconcileHide(chat,mode='sync'){
 const action=async()=>{
  if(!same(chat)||!ctx().saveChat)return
  if(ctx().isGenerating?.()){
   if(mode==='sync'){scheduleHide(chat);return}
   throw Error('请等待酒馆生成结束')
  }
  const state=await sync()
  if(!state.nativeHide||!same(chat))return
  const c=ctx(),m=c.chatMetadata,ms=messages()
  const enabled=m.memoirHide!==false
  if(ms.length!==state.hashes.length||ms.some((x,i)=>state.hashes[i]!==fingerprint(x)))throw Error('聊天已变化，请重试')
  const {hide}=retained(state,state.len,keepCount(m))
  const want=new Set()
  for(const [a,b] of hide)for(let i=a;i<=b;i++)want.add(i)
  const changes=[]
  for(const [i,msg] of ms.entries()){
   const owned=msg.extra?.stMemoirHidden===true
   const eligible=want.has(i)
   const hidden=!!msg.is_system
   const remove=owned&&(!eligible||mode==='restore'||!hidden)
   const add=eligible&&!hidden&&(enabled||mode==='apply')&&mode!=='restore'
   if(!remove&&!add)continue
   changes.push({msg,i,previous:msg.is_system,extra:msg.extra})
   msg.extra={...msg.extra}
   if(add)msg.extra.stMemoirHidden=true
   else delete msg.extra.stMemoirHidden
   msg.is_system=add
  }
  if(!changes.length)return
  const paint=()=>{for(const {msg,i} of changes)document.querySelectorAll?.('.mes[mesid="'+i+'"]').forEach(el=>el.setAttribute('is_system',String(!!msg.is_system)))}
  try{
   paint()
   await c.saveChat()
   if(same(chat))c.swipe?.refresh?.()
  }catch(e){
   for(const {msg,previous,extra} of changes){msg.is_system=previous;msg.extra=extra}
   if(same(chat))paint()
   throw e
  }
 }
 hideChain=hideChain.catch(()=>{}).then(action)
 return hideChain
}
function scheduleHide(chat){
 clearTimeout(hideTimer)
 hideTimer=setTimeout(()=>{if(same(chat))void reconcileHide(chat).catch(notify)},750)
}
function hideControls(parent,s,m){
 const panel=fold(parent,'正文隐藏管理','使用酒馆原生隐藏。每次从 #0 查漏补隐藏，关闭时仅恢复拾忆隐藏的楼层。')
 const report=make('p')
 const inspect=()=>{
  const {hide,bridge}=retained(s,s.len,keepCount(m)),owned=ownedFloors()
  const valid=new Set()
  for(const [a,b] of hide)for(let i=a;i<=b;i++)valid.add(i)
  const ranges=v=>v.map(([a,b])=>'#'+a+(b===a?'':'–'+b)).slice(0,8).join('、')||'无'
  report.textContent='拾忆已隐藏 '+owned.length+' 楼 · 其他来源 '+Math.max(0,messages().filter(x=>x.is_system).length-owned.length)+' 楼。应隐藏 '+ranges(hide)+'，衔接 '+ranges(bridge)+'。待恢复 '+owned.filter(i=>!valid.has(i)).length+' 楼。'
 }
 inspect();panel.append(report)
 row(panel,button('检查隐藏状态',inspect),button('立即应用隐藏',async()=>{
  if(!await ask('按小总结进度从 #0 补齐隐藏，包含跳过的楼层？'))return
  await reconcileHide(s.chat,'apply');inspect()
 }))
 panel.append(button('恢复拾忆隐藏的正文',async()=>{
  if(!same(s.chat)||!await ask('恢复本聊天由拾忆隐藏的全部楼层，并关闭自动隐藏？'))return
  await reconcileHide(s.chat,'restore')
  if(same(s.chat)){m.memoirHide=false;ctx().saveMetadataDebounced();await show('overview')}
 }))
}
async function waitJob(chat,id,onUpdate){
 while(same(chat)){
  const j=await rpc('log',{chat,id,brief:true})
  onUpdate?.(j)
  if(!['browser','running'].includes(j.status)){
   if(!['done','staged','review'].includes(j.status))throw Error(j.error||'任务中断，请查看日志')
   if(j.kind==='small'&&j.status==='done')await reconcileHide(chat)
   return j
  }
  await sleep(850)
 }
 throw Error('已切换聊天，后续批次暂停')
}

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
   const {ver,config,scopes}=await rpc('config')
   if(epoch!==entryEpoch||!same(chat)||!compatibleServer(ver))return
   const s=await sync(true)
   if(s.nativeHide)await reconcileHide(chat)
   if(epoch===entryEpoch&&!active.has(chat)&&kinds.some(k=>s.plan[k].count))askRun(s,effective(config,scopes),true)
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
 dialog.id='st-memoir-ask';dialog.dataset.tone=loadUI('tone','light','global')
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
  dialog.append(make('small','','只处理到期范围，含已隐藏的 AI 正文，跳过已隐藏的用户输入。按正则页的来源设置发送给绑定模型，可能产生费用。'))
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
 panelMount.append(dialog);dialog.showModal()
}
let autoTimer
function wakeAuto(){
 clearTimeout(autoTimer)
 if(!autoOn()||!ctx().getCurrentChatId())return
 const {chat}=identity()
 autoTimer=setTimeout(()=>{
  if(same(chat)&&messages().length&&!ctx().isGenerating?.())void maintain().catch(notify)
 },350)
}
async function maintain(manual=false,sent=false){
 if(!manual&&(!autoOn()||delayAuto()))return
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
  while(same(chat)&&(manual||autoOn())){
   // MESSAGE_SENT arrives before the assistant starts streaming. Subsequent
   // passes wait for a finished message rather than counting a partial reply.
   if(!sent&&ctx().isGenerating?.())break
   sent=false
   run.again=false
   const s=await sync()
   if(!manual&&(!autoOn()||delayAuto()))break
   const tasks=kinds.filter(k=>(manual||autoAllowed(k))&&s.plan[k].ready&&!failed.has(k)&&(!manual||s.plan[k].end<=manual[k]))
   if(!tasks.length)break
   const results=await Promise.allSettled(tasks.map(async k=>{
    const id=await start(s,k,s.plan[k].end,true)
    for(let j=0;j<1200;j++){
     await sleep(1000)
     if(!same(chat))return
     const row=(await rpc('logs',{chat,id})).find(l=>l.id===id)
     if(row?.status==='done'){changed=true;if(k==='small')await reconcileHide(chat);return}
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
    if(changed&&!main.querySelector?.('details[open]')&&!(panelMount.activeElement||document.activeElement)?.matches?.('input,textarea,select'))void show('overview')
   }
  }
 }
}
function keepCount(m){
 return Number.isSafeInteger(m.memoirKeep)&&m.memoirKeep>=0?m.memoirKeep:5
}
function retained(state,length,keep){
 const cursor=state.until.small
 const invalid={hide:[],bridge:[],missing:[[0,length]]}
 if(!Number.isSafeInteger(cursor)||cursor< -1||cursor>length||!Number.isSafeInteger(keep)||keep<0)return invalid
 let next=0
 for(const [lo,hi] of state.covered||[]){
  if(!Number.isInteger(lo)||!Number.isInteger(hi)||lo<next||lo>hi||hi>cursor)return invalid
  next=hi+1
 }
 // Progress sets the continuous boundary. Provenance may be sparse.
 const end=Math.max(-1,cursor-keep)
 return {hide:end<0?[]:[[0,end]],bridge:end<cursor?[[end+1,cursor]]:[],missing:cursor<length?[[cursor+1,length]]:[]}
}
async function extract(pattern,query){
 if(!pattern)return ''
 const url=URL.createObjectURL(new Blob(['onmessage=e=>{const m=new RegExp(e.data[0],"mu").exec(e.data[1]);postMessage(m?.slice(1).join(" ")||"")}'],{type:'text/javascript'}))
 const w=new Worker(url)
 try{return await new Promise(r=>{w.onmessage=e=>r(e.data);w.onerror=()=>r('');setTimeout(()=>r(''),200);w.postMessage([pattern,query])})}
 finally{w.terminate();URL.revokeObjectURL(url)}
}
globalThis.stMemoirContext=async(core,size,abort,type)=>{
 if(['quiet','impersonate'].includes(type))return
 const id=++generation
 cache={}
 if(!ctx().chatMetadata.memoirOn)return
 try{
  const s=await sync(false,true), c=ctx()
  const available=messages().slice(0,type==='swipe'?-1:undefined)
  if(type==='swipe'&&Object.values(s.until).some(x=>x>=available.length))return
  // Sync first: editing the chat may have invalidated the last summary.
  if(s.hasMemory===false){
   if(same(s.chat)&&id===generation)cache={chat:s.chat,table:s.tableOnly||'',yaml:''}
   return
  }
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
  if(!s.nativeHide&&c.chatMetadata.memoirHide&&core!==c.chat&&r.until.small>=0){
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
  if(el.disabled)return
  el.disabled=true;el.setAttribute('aria-busy','true')
  const name=String(label).slice(0,32)
  const timer=setTimeout(()=>feedback(name+' · 处理中…'),550)
  try{
   feedback(name)
   await fn()
  }catch(e){notify(e);if(win.open)main.append(make('p','warn',e.message))}
  finally{clearTimeout(timer);el.disabled=false;el.setAttribute('aria-busy','false')}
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
 .rail::after{content:"";display:block;height:100%;aspect-ratio:1;background:var(--thumb,white);border-radius:100%;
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
 el.setState=set
 set(value)
 el.onclick=async()=>{
  if(el.disabled)return
  el.disabled=true
  try{
   const next=!on
   if(await el.onToggle?.(next)!==false){
    set(next);feedback(label+(next?' · 已开启':' · 已关闭'))
   }
  }catch(e){notify(e)}
  finally{el.disabled=false}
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
  generation++;cache={};deferred={chat:s.chat,len:s.len};await reconcileHide(s.chat)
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
   if(p.skip)details.push('第 '+p.skip[0]+'–'+p.skip[1]+' 楼将跳过本任务。'+(k==='small'?'开启隐藏后，跳过的楼层也在连续隐藏范围内。':''))
   for(const type of kinds)if(p.effects[type])details.push('移出'+jobNames[type]+' '+p.effects[type]+' 批。')
   if(p.effects.manual)details.push('同时移出 '+p.effects.manual+' 份后续手动表格快照。')
   details.push('不删除聊天原文。仅保留最近一次调整备份，记忆更新前可以撤销。')
   note.textContent=details.join('\n')
   if(!await ask(note.textContent+'\n确认调整进度？'))return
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
   if(!await ask('恢复上次调整前的进度和记忆？'))return
   await change('undoProgress')
   await finish()
  }catch(e){note.textContent=e.message}
 }))
 row(editor,...buttons)
}
function scheduleEditor(task,config,s,titles){
 const editor=fold(task,'周期与顺延','全局设置。角色或聊天单独设置的周期优先。顺延只推迟触发，不扩大本批范围。剧情追踪随填表一起更新。')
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
  box.append(sample,button('保存'+titles[k]+'周期',async()=>{
   if(!preview())throw Error('请检查周期和顺延')
   await rpc('saveSchedule',{kind:k,period:{[k]:+period.value},delay:{[k]:+delay.value}})
   globalThis.toastr?.success(titles[k]+'周期已保存','拾忆')
  }));editor.append(box)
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
  await show('overview')
 },true))
}
function overview(s,m,config,ver){
 const {chat}=s
 const cover=card(main,'酒馆末楼 #'+s.len+'　·　共 '+(s.len+1)+' 条')
 const count=k=>messages().filter(m=>selected(m,s.policies?.[k])).length
 cover.append(make('p','','小总结可用 '+count('small')+' 条 · 填表可用 '+count('table')+' 条'+(s.hidden?'\n酒馆已隐藏的剧情共 '+s.hidden+' 条，已隐藏的用户输入不参与处理。':'')))
 cover.className='mm-cover'
 const counts=make('div','counts')
 s.counts.forEach((v,i)=>{const b=make('span','',['事件','细节','追踪中'][i]);b.prepend(make('b','',v));counts.append(b)})
 cover.append(counts)
 if(s.nativeHide){
  const links=make('div','row mm-quick')
  links.append(button('初始化向导',()=>show('wizard')),button('批量任务',()=>show('jobs')),button('记忆体检',()=>show('health')))
  main.append(links)
 }
 const grid=make('div','mm-grid')
 main.append(grid)
 const f=card(grid,'记忆设置')
 const hint=make('span','mm-hint','自动保存')
 hint.setAttribute('role','status')
 f.children[0].append(hint)
 function toggle(key,title,description,warning){
  const el=switchRow(f,title,key==='memoirHide'&&s.nativeHide?m[key]!==false:m[key])
  el.classList.add('mm-setting')
  if(description)el.children[0].append(make('small','',description))
  el.onToggle=async next=>{
   if(next&&warning&&!await ask(warning)||!same(chat))return false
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
 toggle('memoirOn','启用召回','生成前检索相关往事，正文和细节共用 Token 预算')
 const hide=toggle('memoirHide','从 #0 连续隐藏原文',s.nativeHide?'独立于召回，写入酒馆原生隐藏状态':'启用召回后生效',s.nativeHide?'将按小总结进度从 #0 连续隐藏酒馆原文。可在正文隐藏管理中恢复。':'确认启用？')
 const keepBox=make('div','mm-keep')
 const keep=input(keepBox,'保留进度末尾正文（楼）',keepCount(m),'number')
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
  if(hide.length&&!bridge.length&&!missing.length)parts.push('进度已到最后一楼，将全部隐藏')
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
 keep.onblur=()=>{if(s.nativeHide&&previewKeep())scheduleHide(s.chat);if(!previewKeep()){keep.value=keepCount(m);previewKeep()}}
 previewKeep()
 keepBox.hidden=s.nativeHide?m.memoirHide===false:!m.memoirHide
 const toggleHide=hide.onToggle
 hide.onToggle=async next=>{
  if(await toggleHide(next)===false)return false
  keepBox.hidden=!next
  if(s.nativeHide){if(next)scheduleHide(s.chat);else await reconcileHide(s.chat,'restore')}
 }
 if(s.nativeHide){
  hideControls(f,s,m)
  for(const k of kinds){
   const sw=switchRow(f,'自动'+(k==='small'?'小总结':'填表'),autoAllowed(k,m))
   sw.onToggle=async v=>{
    if(v&&!await ask('开启后会按自动周期补齐该任务到期批次，可能产生费用。继续？')||!same(chat))return false
    m['memoirAuto_'+k]=v;ctx().saveMetadataDebounced()
    if(v){deferred=null;wakeAuto()}
   }
  }
 }else toggle('memoirAuto','自动维护','自动填表、总结并补齐到期批次，可能产生费用','将从已保存的进度开始补齐历史，按来源设置发送聊天素材（跳过已隐藏的用户输入），可能产生费用。继续？')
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
 scheduleEditor(task,config.globalSchedule||config,s,titles)
 progressEditor(task,s)
 const now=button(active.has(chat)?'处理中…':'立即总结',async()=>{
  if(!same(chat))throw Error('聊天已切换')
  if(ctx().isGenerating?.())throw Error('请等待本轮生成结束')
  const {config:latest,scopes}=await rpc('config')
  askRun(await sync(),effective(latest,scopes))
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
   if(!assigned){settingsJump='bind';return show('settings')}
   if(vec){await rpc('build',{chat});return show()}
   if(!plan.ready&&!await ask('尚未到期，手动处理第 '+plan.start+'–'+last+' 楼？后续继续按原定周期触发。'))return
   const job=await start(s,k,last);if(s.nativeHide&&k==='small')void waitJob(chat,job).catch(notify);await show('logs',job)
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
 capturePage()
 readyPage=false
 uiChat=uiId()
 saveUI('tab',which)
 const pane={manualRecall:'record',logs:'jobs',rules:'prompts',slices:'library',manage:'library'}[which]||which
 saveUI('pane.'+pane,which)
 clearTimeout(timer)
 const epoch=++pageId
 view=which
 main.dataset.view=which
 if(!win.open){win.showModal();document.body.classList?.toggle('st-memoir-open',true)}
 setTone(loadUI('tone','light','global'))
 for(const b of tabs.children)b.classList.toggle('current',b.dataset.key===(['health','wizard'].includes(which)?'overview':pane))
 main.replaceChildren(make('p','','正在读取…'));main.scrollTop=0
 try{
  const {ver,config,admin,capabilities=[],scopes=[]}=await rpc('config')
  if(epoch!==pageId)return
  if(!compatibleServer(ver)&&!capabilities.includes('sites'))throw Error('此版前端需要 Alpha 9 兼容后端。前端 '+VERSION+' · 后端 '+ver)
  main.replaceChildren()
  const modern=capabilities.includes('sites')
  if(which==='settings'&&modern&&['0.1.0-alpha.9','0.1.0-alpha.10','0.1.0-alpha.11'].includes(ver)){
   card(main,'请先更新后端','分开的站点和预设需要 Alpha 12 后端，更新后重启酒馆并刷新页面。')
   return
  }
  if(which==='settings')return modern?await sitePanel(config,admin,scopes,epoch):settings(config,admin)
  if(['prompts','rules'].includes(which))secondary(main,[['prompts','提示词'],['rules','正则']],which)
  if(!modern&&['jobs','health'].includes(which)){card(main,'需要 Alpha 10 后端','其他页面仍可使用。');return}
  if(which==='prompts')return await promptPanel(config,epoch)
  if(which==='rules')return await rulesPanel(epoch)
  if(which==='demo'){
   const box=card(main,'离线试用 · 4 条示例切片','小林在车站包扎伤口，手帕上的刺绣和站外的末班车分别记在两条细节里。试试只问刺绣，或搜索「大雾」。不会读取聊天或调用模型。')
   const q=input(box,'测试查询','银白莲花')
   const result=make('div');main.append(result)
   async function preview(){
    const r=await rpc('demo',{query:q.value})
    result.replaceChildren()
    const output=card(result,selectionLabel(r),'以下是召回宏将提供的 YAML。')
    output.append(make('pre','',r.yaml||'没有命中'))
    const d=make('details');d.append(make('summary','','查看评分依据'),make('pre','',fmt(r.channels)));output.append(d)
   }
   box.append(button('本地检索',preview,true))
   return await preview()
  }
  const s=await sync(),chat=s.chat,m=ctx().chatMetadata
  if(epoch!==pageId)return
  if(['record','manualRecall'].includes(which)){
   secondary(main,[['record','召回记录'],['manualRecall','独立测试']],which)
   if(s.hasMemory===false){
    card(main,'暂无可召回的记忆','写入第一条记忆后即可检索。当前状态表仍会正常使用。')
    return
   }
  }
  if(['jobs','logs'].includes(which))secondary(main,[['jobs','批量任务'],['logs','任务日志']],which)
  if(which==='overview')overview(s,m,effective(config,scopes),ver)
  else if(which==='jobs')await jobsPanel(s,effective(config,scopes),epoch)
  else if(which==='health')await healthPanel(s,epoch)
  else if(which==='wizard')await wizard(s,effective(config,scopes),epoch)
  else if(which==='logs')await logs(chat,epoch,selectedJob,config)
  else if(pane==='library')await library(chat,s,epoch)
  else if(which==='manualRecall')laboratory(chat,config,epoch)
  else if(which==='record')await record(chat,config,epoch)
 }catch(e){if(epoch===pageId)main.replaceChildren(make('p','warn',e.message),button('重试',()=>show()))}
 finally{if(epoch===pageId)restorePage(which)}
}

const messageRoles=[['system','系统'],['user','用户'],['assistant','助手']]
const promptMessage=(title,content,role='user')=>({title,role,content,enabled:true})
function planSequence(task,text){
 if(task==='test')return [promptMessage('连接测试',text)]
 const small=task==='small'
 return [
  promptMessage('任务说明',text||'只处理第 {{start}} 至 {{end}} 楼。'),
  promptMessage('补充提示词','{{extra}}'),
  small?promptMessage('历史记忆','历史记忆\n{{prior}}'):promptMessage('表格与锁定路径','当前表格\n{{table}}\n相关词典\n{{dictionary}}\n锁定路径\n{{locked}}'),
  promptMessage('待处理原文','待处理原文\n{{messages}}'),
 ]
}
function connectionMessages(plans){
 const plan=[...plans.builtins,...plans.custom].find(x=>x.task==='test'&&x.id===plans.active.test)
 if(!plan.messages)return [{role:'user',content:plan.text}]
 return plan.messages.filter(m=>m.enabled!==false&&m.content.trim()).map(({role,content})=>({role,content}))
}
function sequenceEditor(panel,p,readonly,dirty){
 const items=p.messages,small=p.task==='small',test=p.task==='test'
 const macros=test?[]:[['原文','{{messages}}'],...(small?[['前文','{{prior}}']]:[['表格','{{table}}'],['相关词典','{{dictionary}}'],['锁定路径','{{locked}}']]),['起始楼','{{start}}'],['结束楼','{{end}}'],['补充','{{extra}}']]
 const help=fold(panel,'消息顺序与可用变量','按列表顺序发送。标题仅用于管理，停用或展开后为空的消息会跳过。Gemini 和 Anthropic 原生接口会把系统消息单独放到指令区。')
 if(!test){
  help.append(make('p','',macros.map(([name,value])=>value+'　'+name).join('\n')+'\n{{context}} 也代表清洗后的原文。不会在末尾再次追加素材。'))
  help.append(make('p','',small?'每个 Thing 包含 Tag 和 Content，可附 Detail、Related。批次楼层自动绑定，无需填写。':'使用 Operations 与操作行。原文中含最多 5 楼衔接内容。'))
 }
 const count=make('p','mm-plan-state'),note=make('p','warn')
 panel.append(count,note)
 if(small){
  const prior=input(panel,'前文事件数（0–25）',p.priorCount??25,'number')
  prior.min=0;prior.max=25;prior.disabled=readonly
  prior.oninput=()=>{p.priorCount=prior.value===''?-1:prior.valueAsNumber;dirty()}
 }
 const list=make('div','mm-sequence')
 panel.append(list)
 const open=new Set()
 function report(){
  const active=items.filter(m=>m.enabled!==false&&m.content.trim())
  const refs=active.reduce((n,m)=>n+(m.content.match(/\{\{(?:context|messages)\}\}/g)||[]).length,0)
  count.textContent='消息顺序　'+active.length+' / '+items.length+' 条已启用'
  note.textContent=test?'':!refs?'尚未插入原文。请在启用的消息中点「原文」，否则任务无法运行。':refs>1?'原文将发送 '+refs+' 次，请确认是否需要重复插入。':''
  note.hidden=!note.textContent
 }
 function draw(focus){
  list.replaceChildren()
  report()
  for(const [i,m] of items.entries()){
   const d=make('details','mm-message'),summary=make('summary')
   const badge=make('span'),caption=make('b'),preview=make('small')
   const info=make('span','mm-msg-info')
   info.append(caption,preview);summary.append(badge,info)
   d.append(summary);d.open=open.has(m);list.append(d)
   d.ontoggle=()=>{if(d.isConnected)d.open?open.add(m):open.delete(m)}
   function refresh(){
    const label=messageRoles.find(([role])=>role===m.role)[1]
    badge.textContent=(i+1)+' · '+label
    caption.textContent=m.title.trim()||'未命名消息'
    preview.textContent=(m.enabled===false?'已停用 · ':'')+(m.content.trim().replace(/\s+/g,' ').slice(0,90)||'空消息')
    d.dataset.role=m.role;d.dataset.off=String(m.enabled===false)
    report()
   }
   refresh()
   if(!readonly){
    const grid=make('div','mm-param-grid')
    d.append(grid)
    const name=input(grid,'消息名称',m.title),role=input(grid,'角色',m.role,'select',messageRoles)
    name.maxLength=100
    name.oninput=()=>{m.title=name.value;refresh();dirty()}
    role.onchange=()=>{m.role=role.value;refresh();dirty()}
    switchRow(d,'启用消息',m.enabled!==false).onToggle=value=>{m.enabled=value;refresh();dirty()}
   }
   const body=input(d,readonly?'内置提示词 · 只读':'消息正文',m.content,'area')
   body.readOnly=readonly;body.spellcheck=false
   body.rows=m.content.length>300?12:4
   if(readonly)continue
   body.oninput=()=>{m.content=body.value;refresh();dirty()}
   if(macros.length){
    const tools=make('div','mm-macros')
    for(const [label,value] of macros){
     const insert=button(label,()=>{
      body.setRangeText(value,body.selectionStart,body.selectionEnd,'end')
      body.oninput();body.focus()
     })
     insert.title='插入 '+value
     tools.append(insert)
    }
    d.append(tools)
   }
   const move=offset=>{
    items.splice(i,1);items.splice(i+offset,0,m)
    open.add(m);dirty();draw(m)
   }
   const up=button('上移',()=>move(-1)),down=button('下移',()=>move(1))
   up.disabled=i===0;down.disabled=i===items.length-1
   const actions=make('div','mm-msg-tools')
   actions.append(up,down,button('复制',()=>insertAt(i+1,{...m,title:((m.title||'消息').slice(0,95)+' 副本')})),button('删除',async()=>{
    if(m.content.trim()&&!await ask('删除第 '+(i+1)+' 条消息？保存方案后生效。'))return
    items.splice(i,1);open.delete(m);dirty();draw()
   }))
   d.append(actions)
  }
  if(focus)list.children[items.indexOf(focus)]?.scrollIntoView({block:'nearest'})
 }
 function insertAt(i,m){
  items.splice(i,0,m);open.add(m);dirty();draw(m)
 }
 if(!readonly){
  const add=button('＋ 添加消息',()=>insertAt(items.length,promptMessage('','')),true)
  const tools=[add]
  if(!test)tools.push(button('＋ 原文',()=>insertAt(items.length,promptMessage('待处理原文','{{messages}}'))))
  if(small)tools.push(button('＋ 前文',()=>insertAt(items.length,promptMessage('历史记忆','{{prior}}'))))
  row(panel,...tools)
 }
 draw()
}

let pendingPlan
const ruleDrafts=new Map()
async function promptPanel(c,epoch){
 const data=pendingPlan?.data||await rpc('promptPlans')
 if(epoch!==pageId)return
 const original=pendingPlan?.original||structuredClone({custom:data.custom,active:data.active})
 const titles={small:'小总结',table:'增量填表',test:'连接测试'}
 const panel=card(main,'提示词方案','每个任务独立选用方案，保存后对当前酒馆用户的所有聊天生效。')
 if(!data.multiMessage)panel.append(make('p','warn','更新拾忆后端到 Alpha 11 并重启酒馆后可使用多消息编辑器。'))
 const task=input(panel,'任务',pendingPlan?.task||loadUI('planTask','small'),'select',Object.entries(titles))
 const picker=input(panel,'查看方案','','select')
 const state=make('p','mm-plan-state'),editor=make('div','mm-plan-editor')
 const footer=make('div','rules-footer'),status=make('p','', '内置方案只读')
 const key=()=>task.value
 const entries=()=>[...data.builtins,...data.custom].filter(p=>p.task===key())
 const current=()=>entries().find(p=>p.id===picker.value)
 const dirty=()=>{pendingPlan={data,original,task:task.value,id:picker.value};status.textContent='有未保存的改动'}
 const display=p=>(data.builtins.includes(p)?'内置 · ':'自定义 · ')+p.name
 function create(copy){
  const origin=current()
  const prefix=copy?origin.name.slice(0,48)+' · 副本':titles[key()]+'方案'
  let n=1
  while([...data.builtins,...data.custom].some(p=>p.name===prefix+' '+n))n++
  const p={id:'p'+Date.now().toString(36)+Math.random().toString(36).slice(2,9),task:key(),name:prefix+' '+n,text:copy?origin.text:''}
  if(data.multiMessage){
   p.messages=copy&&origin.messages?origin.messages.map(m=>({...m})):planSequence(p.task,p.text)
   p.priorCount=copy?origin.priorCount??25:25
   delete p.text
  }
  data.custom.push(p)
  render(p.id);dirty()
 }
 panel.append(state)
 row(panel,button('＋ 新建方案',()=>create(false)),button('复制为自定义',()=>create(true)))
 panel.append(editor)
 function render(id=data.active[key()]){
  const all=entries()
  picker.replaceChildren(...all.map(p=>new Option(display(p),p.id)))
  picker.value=all.some(x=>x.id===id)?id:data.active[key()]
  saveUI('planTask',task.value);saveUI('plan.'+task.value,picker.value)
  const p=current(),builtin=data.builtins.includes(p)
  editor.replaceChildren()
  const describe=()=>{state.textContent='当前选用 · '+all.find(x=>x.id===data.active[key()]).name}
  describe()
  if(!builtin){
   const name=input(editor,'方案名称',p.name)
   name.maxLength=60
   name.oninput=()=>{p.name=name.value;picker.options[picker.selectedIndex].textContent=display(p);describe();dirty()}
  }
  if(p.messages)sequenceEditor(editor,p,builtin,dirty)
  else{
   const text=input(editor,builtin?'内置提示词 · 只读':'提示词正文',p.text,'area')
   text.rows=16;text.readOnly=builtin;text.spellcheck=false
   if(!builtin){
    text.oninput=()=>{p.text=text.value;dirty()}
    if(data.multiMessage)editor.append(button('转换为多条消息',()=>{
     p.messages=planSequence(p.task,p.text);p.priorCount=25;delete p.text
     render(id);dirty()
    }))
   }
  }
  const selected=data.active[key()]===id
  const use=button(selected?'已选用':'选用此方案',()=>{data.active[key()]=id;render(id);dirty()},!selected)
  use.disabled=selected
  const actions=[use]
  if(!builtin)actions.push(button('删除方案',async()=>{
   if(selected)throw Error('请先选用同一任务的其他方案')
   if(await ask('删除「'+p.name+'」？保存方案后生效。')){
    data.custom.splice(data.custom.indexOf(p),1)
    render();dirty()
   }
  }))
  row(editor,...actions)
  if(p.messages){
   editor.append(make('p','',builtin?'复制为自定义后即可编辑、排序、添加或删除消息。':'保存后可在「任务」中预览实际请求。'))
  }else if(key()!=='test'){
   const root=key()==='small'?(data.multiMessage?'Memory、Thing、Tag、Content':'Memory、Thing、Floor、Tag、Content'):'Operations 与操作行'
   editor.append(make('p','','保留 '+root+' 等输出格式。{{start}} 和 {{end}} 会替换为本批首末楼号，缺少时自动补充楼层范围。'))
   const after=fold(editor,'调用时追加的内容','先追加「任务绑定」中的补充提示词，再附上清洗后的素材。可在日志查看实际发送的完整提示词。')
   after.append(make('pre','',c.extra?.[key()]||'（无补充提示词）'),make('p','',key()==='small'?'本批原文与此前最多 25 条事件摘要。':'当前表格、锁定路径、本批原文和此前最多 5 楼参考消息。'))
  }else editor.append(make('p','','仅用于生成模型的连接测试。向量服务单独测试维度。'))
 }
 picker.onchange=()=>render(picker.value)
 task.onchange=()=>render()
 let saving=false
 async function savePlans(task){
  if(saving)throw Error('正在保存，请稍候')
  saving=true
  const payload=structuredClone({active:data.active,custom:data.custom})
  if(task){
   payload.active={...original.active,[task]:data.active[task]}
   payload.custom=[...original.custom.filter(p=>p.task!==task),...payload.custom.filter(p=>p.task===task)]
  }
  try{
   const saved=await rpc('savePromptPlans',{...payload,version:data.version})
   data.version=saved.version
   Object.assign(original,payload)
   const clean=Object.keys(titles).every(k=>data.active[k]===original.active[k]&&fmt(data.custom.filter(p=>p.task===k))===fmt(original.custom.filter(p=>p.task===k)))
   if(clean)pendingPlan=null
   status.textContent=clean?'方案已保存':'已保存 · 其他改动尚未保存'
  }catch(e){status.textContent=e.message;throw e}
  finally{saving=false}
 }
 panel.append(button('保存当前任务方案',()=>savePlans(key()),true))
 const save=button('保存全部方案',()=>savePlans(),true)
 footer.append(status,button('放弃修改',async()=>{if(!pendingPlan||await ask('放弃未保存的提示词？')){pendingPlan=null;return show('prompts')}}),save);main.append(footer)
 if(pendingPlan)status.textContent='有未保存的改动'
 render(pendingPlan?.id||loadUI('plan.'+task.value,undefined))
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
 ['max','最大输出 Token',1,null,'软上限 65536'],['temperature','温度',0,null,'',true],
 ['topK','Top K',0],['topP','Top P',0,1,'0–1',true],
]
const retriesField=['retries','失败重试（0–3）',0,3,'默认 0']
function thinkingEditor(parent,source={}){
 const panel=fold(parent,'思考模式','留空跟随服务端默认。手动选择协议，强度可留空。自定义请求体同名字段优先。')
 const fmt=input(panel,'思考参数格式',source?.format||'','select',[['','跟随模型'],['deepseek','DeepSeek'],['openai','OpenAI'],['gemini','Gemini'],['anthropic','Anthropic'],['custom','自定义 JSON']])
 const mode=input(panel,'思考开关',source?.mode||'default','select',[['default','模型默认'],['enabled','开启'],['disabled','关闭']])
 const control=make('div');panel.append(control)
 let effort,budget
 function paint(){
  control.replaceChildren()
  mode.parentElement.hidden=!fmt.value||fmt.value==='custom'
  effort=budget=null
  if(mode.parentElement.hidden||mode.value!=='enabled')return
  const levels={deepseek:['high','max'],openai:['minimal','low','medium','high','xhigh'],gemini:['minimal','low','medium','high'],anthropic:['low','medium','high','max']}[fmt.value]
  const level=levels.includes(source?.effort)?source.effort:''
  effort=input(control,'思考强度',level,'select',[['','模型默认'],...levels.map(x=>[x,x])])
  if(['gemini','anthropic'].includes(fmt.value)){
   budget=input(control,'思考预算（可选）',source?.budget??'','number')
   effort.onchange=()=>{budget.parentElement.hidden=!!effort.value}
   effort.onchange()
  }
 }
 fmt.onchange=mode.onchange=paint;paint()
 return ()=>({format:fmt.value,mode:mode.value,effort:effort?.value||'',budget:budget&&!effort.value&&budget.value?budget.valueAsNumber:undefined})
}
function generationSettings(parent,p){
 const readNumbers=numberFields(parent,p,generationFields)
 const retryBox=make('div');parent.append(retryBox)
 const getThinking=thinkingEditor(parent,p.thinking)
 const retries=numberFields(retryBox,p,[retriesField])
 let stream=p.stream!==false
 switchRow(parent,'流式输出',stream).onToggle=v=>{stream=v}
 parent.append(make('p','','采样项留空时不传，填 0 会发送 0。请按模型支持情况设置，部分接口不接受 Top K。'))
 return {update:st=>{retryBox.hidden=st},read:()=>({...readNumbers(),thinking:getThinking(),...(!retryBox.hidden?retries():{}),stream})}
}
function taskOverrides(parent,src){
 const title=fold(parent,'单独设置生成参数','留空沿用连接参数。重试仅用于直连接口。')
 const read=numberFields(title,src,[...generationFields,retriesField].map(d=>{const a=[...d];a[4]='跟随连接';return a}))
 const stream=input(title,'流式输出',src.stream==null?'':String(src.stream),'select',[['','跟随连接'],['true','开启'],['false','关闭']])
 const model=input(title,'覆盖模型 ID 或酒馆连接 ID',src.model||'')
 model.placeholder='跟随连接'
 return ()=>({...read(),...(stream.value?{stream:stream.value==='true'}:{}),...(model.value.trim()?{model:model.value.trim()}:{})})
}

// Discovery uses only the current form. Saved Memoir credentials never come back to the browser.
function modelRoot(value){
 let u
 try{u=new URL(value.trim())}catch{throw Error('请先填写完整的 API 根地址（含版本路径）')}
 if(!['https:','http:'].includes(u.protocol)||u.username||u.password||u.search||u.hash)throw Error('API 根地址不能带密钥、查询参数或锚点')
 if(u.protocol==='http:'&&!['localhost','127.0.0.1','[::1]'].includes(u.hostname))throw Error('远程服务请使用 HTTPS')
 if(/\/(?:models|embeddings|chat\/completions|messages)\/*$/i.test(u.pathname))throw Error('请填写版本根地址，去掉末尾的接口路径')
 return u.href.replace(/\/+$/,'')
}
function modelEntries(payload,kind){
 const rows=Array.isArray(payload)?payload:payload?.data?.data??payload?.data??payload?.models
 if(!Array.isArray(rows))return []
 const found=[]
 for(const row of rows){
  if(kind==='gemini'&&Array.isArray(row?.supportedGenerationMethods)&&!row.supportedGenerationMethods.includes('generateContent'))continue
  let id=typeof row==='string'?row:row?.id??row?.name
  if(typeof id!=='string')continue
  id=id.trim()
  if(kind==='gemini')id=id.replace(/^models\//,'')
  if(!id||id.length>512||/[\x00-\x1f\x7f]/.test(id))continue
  const label=row?.displayName??row?.display_name??row?.name
  found.push({id,label:typeof label==='string'&&label!==id&&label!=='models/'+id?label.slice(0,180):''})
 }
 return found
}
async function fetchModelList(kind,address,secret,signal){
 const root=modelRoot(address),key=secret==='-'?'':secret.trim()
 const compatible=kind==='openai'||kind==='embed'
 if(!compatible&&kind!=='gemini'&&kind!=='anthropic')throw Error('请选择直连协议')
 const found=new Map(),seen=new Set()
 let cursor=''
 do{
  let endpoint,options
  if(compatible){
   // An explicit nonempty reverse_proxy keeps Tavern's own saved API key out of this request.
   endpoint='/api/backends/chat-completions/status'
   options={method:'POST',headers:ctx().getRequestHeaders(),body:JSON.stringify({chat_completion_source:'openai',reverse_proxy:root,proxy_password:key})}
  }else{
   const gemini=kind==='gemini'
   const url=new URL(root+'/models')
   if(cursor)url.searchParams.set(gemini?'pageToken':'after_id',cursor)
   const headers=gemini?{}:{'anthropic-version':'2023-06-01','anthropic-dangerous-direct-browser-access':'true'}
   if(key)headers[gemini?'x-goog-api-key':'x-api-key']=key
   endpoint=url.href
   options={method:'GET',headers,credentials:'omit',referrerPolicy:'no-referrer'}
  }
  let res
  try{res=await fetch(endpoint,{...options,cache:'no-store',redirect:'error',signal})}
  catch{throw Error(compatible?'酒馆请求失败，请检查连接':'浏览器请求失败，请检查地址、网络或跨域限制')}
  if(!res.ok)throw Error('模型列表请求失败（HTTP '+res.status+'）')
  const payload=await res.json().catch(()=>null)
  if(!payload||payload.error)throw Error('未获取模型列表，请检查地址、密钥和接口支持情况')
  for(const entry of modelEntries(payload,kind))found.set(entry.id,entry)
  cursor=kind==='gemini'?payload.nextPageToken:kind==='anthropic'&&payload.has_more?payload.last_id:''
  if(typeof cursor!=='string'||!cursor||seen.has(cursor)||seen.size>=49)break
  seen.add(cursor)
 }while(!signal?.aborted)
 if(!found.size)throw Error('接口没有返回可用的模型 ID')
 const rank=id=>kind==='embed'&&/embed|bge|e5-|gte-|jina|vector/i.test(id)?0:1
 return [...found.values()].sort((a,b)=>rank(a.id)-rank(b.id)||a.id.localeCompare(b.id,'en',{numeric:true}))
}
function modelPicker(remote,kind,url,key,model,p){
 const area=make('div','mm-picker'),status=make('p'),panel=make('div','mm-model-panel')
 status.setAttribute('role','status')
 const search=input(panel,'搜索模型','','search')
 search.placeholder='输入模型名称或 ID'
 search.autocomplete='off'
 const results=make('div','mm-models')
 panel.append(results)
 panel.hidden=true
 let entries=[],pending
 function render(){
  const q=search.value.trim().toLowerCase()
  const matches=entries.filter(x=>(x.id+' '+x.label).toLowerCase().includes(q))
  results.replaceChildren()
  let shown=0
  function more(){
   for(const {id,label} of matches.slice(shown,shown+60)){
    const b=button(id,()=>{
     model.value=id;panel.hidden=true
     status.textContent='已选择模型，保存连接后生效'
    })
    b.setAttribute('aria-pressed',String(model.value===id))
    if(label)b.append(make('small','',label))
    results.append(b)
    shown++
   }
   if(shown<matches.length){
    const next=button('显示更多',()=>{next.remove();more()})
    results.append(next)
   }
  }
  more();results.scrollTop=0
  status.textContent=matches.length?'匹配 '+matches.length+' / '+entries.length+' 个模型，点选后填入 ID':'未找到匹配的模型，可手填 ID'
 }
 function open(){
  panel.hidden=false;search.value='';render()
 }
 const browse=button('查看列表',open)
 const pull=button('拉取模型',async()=>{
  if(pending){pending.abort();return}
  const token=new AbortController()
  pending=token
  status.textContent='正在拉取模型…'
  const epoch=pageId
  panel.hidden=true
  const timer=setTimeout(()=>token.abort(),20000)
  try{
   const list=await fetchModelList(kind.value,url.value,key.value,token.signal)
   if(token!==pending||pageId!==epoch||token.signal.aborted)return
   entries=list;browse.hidden=false;pull.textContent='刷新模型';open()
  }catch(e){
   if(token!==pending||pageId!==epoch)return
   const saved=p.hasKey&&!key.value&&p.url===url.value.trim()
   status.textContent=(token.signal.aborted?'拉取模型超时':e.message)+'。'+(saved?'已存密钥不会回传，需要鉴权时请重新填写。':'')+'仍可手填模型 ID。'
  }finally{clearTimeout(timer);if(pending===token)pending=null}
 })
 function clear(){
  pending?.abort();pending=null;entries=[];browse.hidden=true;panel.hidden=true
  results.replaceChildren();pull.textContent='拉取模型'
  status.textContent=p.hasKey&&!key.value?'已存密钥不会回传。需要鉴权时，请重新填写密钥再拉取。':''
 }
 search.oninput=render
 url.oninput=key.oninput=clear
 row(area,pull,browse)
 area.append(status,panel);remote.append(area)
 return clear
}

function settings(c,admin){
 entrySettings(main)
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
  const st=input(local,'酒馆连接 · 调用时需保持页面打开',p.model,'select',profiles.map(x=>[x.id,x.name+(x.model?' · '+x.model:'')]))
  if(!p.model&&profiles.length)st.selectedIndex=0
  local.append(make('p','',profiles.length?'使用酒馆连接中选定的模型。切换模型请在酒馆连接管理器中操作。':'请先在酒馆连接管理器保存连接，或选择直连协议。'))
  const url=input(remote,'API 根地址（含版本路径）',p.url)
  const key=input(remote,p.hasKey?'密钥 · 留空保留，输入 - 清除':'密钥',null,'password')
  const model=input(remote,'模型 ID',p.kind==='st'?'':p.model)
  const resetModels=modelPicker(remote,kind,url,key,model,p)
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
   resetModels()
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
    const sequence=connectionMessages(plans)
    const params=Object.fromEntries(Object.entries({temperature:saved.temperature,top_k:saved.topK,top_p:saved.topP}).filter(([,v])=>Number.isFinite(v)))
    const data=await generateReply({profile:saved.model,messages:sequence,max:128,stream:false,sampling:params})
    item.append(make('p','',data.output.slice(0,200)))
   }else item.append(make('p','',await testProfile(ref.id)))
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
 const options=input(more,'评分参数 · 正文和细节共用 Token 预算',fmt({min:42,detail:46,sim:.35,limit:25,tokenLimit:4000,peopleLimit:2,floor:3,common:true,graph:true,prf:true,weights:defaults,...c.options}),'area')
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
function sourceLabel(r,b){
 if(r.batchSource){
  const [lo,hi]=b?[b.start,b.end]:r.range||[r.floors[0],r.floors.at(-1)]
  return '批次 #'+lo+(lo===hi?'':'–'+hi)+' · '+r.floors.length+' 条来源'
 }
 const spans=[]
 for(const n of r.floors){
  if(spans.length&&spans.at(-1)[1]+1===n)spans.at(-1)[1]=n
  else spans.push([n,n])
 }
 return (r.batchSource?'批次 · ':'')+spans.map(([a,b])=>rangeLabel(a,b)).join('、')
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
 await show(['library','manage','slices'].includes(view)?view:'slices')
}
function vectorDocuments(r,prefix=''){
 return [prefix+r.tags.map(t=>t.join(' ')).join('\n'),prefix+r.content]
}
function sliceLibrary(data,chat){
 const box=card(main,'记忆切片','标有「批次」的楼层由程序统一绑定。预览可查看向量文本、关联及批次重做。编辑后自动更新向量。')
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
  if(!await ask('恢复这次重做前的事件、细节和引用？'))return
  await idleChat(chat)
  await rpc('undoRedo',{chat,id:undo.id,revision:data.revision})
  await reconcileHide(chat);await finishLibrary(chat)
 }))
 if(!events.length){box.append(make('p','','完成小总结后，事件会按来源楼层显示在这里。'));return}
 const q=input(box,'查找正文、标签或楼层',loadUI('sliceQuery',''))
 const list=make('div'),bottom=make('div')
 let vectors=data.vectors,timer,onlyFailed=loadUI('failed',false),refreshId=0
 const labels={ready:'已向量化',pending:'等待向量化',running:'向量化中',failed:'向量化失败'}
 const isFailed=r=>vectors?.status?.[r.id]?.state==='failed'
 const watches=new Set()
 const summary=make('p')
 const filter=button(onlyFailed?'查看全部':'只看失败',()=>{
  onlyFailed=!onlyFailed;saveUI('failed',onlyFailed);filter.textContent=onlyFailed?'查看全部':'只看失败';render()
 })
 const retryAll=button('一键重试失败',async()=>{try{await retry()}finally{setTimeout(update,0)}})
 const refreshButton=button('刷新向量状态',refresh)
 box.append(summary,list,bottom)
 if(vectors?.bound)row(bottom,filter,refreshButton,retryAll)
 function update(){
  clearTimeout(timer)
  if(!vectors?.bound){summary.textContent='未绑定可用向量模型';return}
  const counts={ready:0,pending:0,running:0,failed:0}
  for(const v of Object.values(vectors.status))counts[v.state]++
  summary.textContent=vectors.model+' · 已完成 '+counts.ready+' / '+data.rows.length+' · 失败 '+counts.failed+(vectors.busy?' · 向量化中':'')
  retryAll.disabled=!!vectors.busy||!counts.failed
  if(!counts.failed&&!vectors.busy&&onlyFailed){onlyFailed=false;saveUI('failed',false,chat);filter.textContent='只看失败';render()}
  filter.disabled=!onlyFailed&&!counts.failed
  for(const paint of watches)paint()
  if(vectors.busy||vectors.scheduled)timer=setTimeout(()=>void refresh().catch(notify),vectors.busy?1500:3500)
 }
 async function refresh(){
  if(!box.isConnected||!same(chat))return
  clearTimeout(timer)
  const id=++refreshId
  const next=await rpc('vectorStatus',{chat,revision:data.revision})
  if(id!==refreshId||!box.isConnected)return
  vectors=next
  update()
 }
 async function retry(r){
  if(!same(chat))throw Error('聊天已切换')
  await rpc('build',{chat,revision:data.revision,...(r?{retryId:r.id}:{failedOnly:true})})
  await refresh()
 }
 function slice(parent,r,b){
  const wrap=make('div',r.parent?'mm-piece child':'mm-piece'),line=make('div','mm-piece-line')
  const lead=make('div'),actions=make('div','mm-piece-actions'),badge=make('small')
  const title=(r.parent?'细节':'事件')+' · '+sourceLabel(r,b||ranges.get(r.parent))
  lead.append(make('small','',title),make('p','',r.content.slice(0,80)+(r.content.length>80?'…':'')),badge)
  line.append(lead,actions)
  const preview=make('div'),editor=make('div')
  preview.hidden=editor.hidden=true
  wrap.append(line,preview,editor);parent.append(wrap)
  const toggle=(panel,other)=>{
   panel.hidden=!panel.hidden;other.hidden=true;saveUI('slice.'+r.id,panel.hidden?null:panel===preview?'preview':'edit',chat)
   peek.setAttribute('aria-expanded',String(!preview.hidden))
   edit.setAttribute('aria-expanded',String(!editor.hidden))
   if(panel.hidden||panel.dataset.ready)return
   panel.dataset.ready='1'
   if(panel===editor){
    const body=input(panel,'正文',r.content,'area'),tags=input(panel,'标签 · JSON',fmt(r.tags),'area')
    const key='draft.slice.'+r.id,draft=loadUI(key,null,chat)
    if(draft&&draft.previous===fmt(r)){body.value=draft.body;tags.value=draft.tags}
    body.oninput=tags.oninput=()=>saveUI(key,{body:body.value,tags:tags.value,previous:fmt(r)},chat)
    panel.append(button('放弃切片草稿',()=>{body.value=r.content;tags.value=fmt(r.tags);saveUI(key,null,chat)}))
    panel.append(button('保存这条记忆',async()=>{
     if(!same(chat))throw Error('聊天已切换')
     await rpc('edit',{chat,revision:data.revision,id:r.id,content:body.value,tags:parseJSON(tags.value),previous:r})
     saveUI(key,null,chat);saveUI('slice.'+r.id,null,chat)
     await finishLibrary(chat)
    },true))
    return
   }
   panel.append(make('small','','来源楼层　'+r.floors.map(n=>'#'+n).join('、')),make('p','mm-text',r.content),make('pre','',r.tags.map(t=>t.join(' · ')).join('\n')))
   if(r.parent)panel.append(make('p','','所属事件 · '+rows.get(r.parent)?.content))
   for(const [id,why] of r.related||[])panel.append(make('p','',why+' · '+(rows.get(id)?.content||id)))
   if(vectors?.bound){
    const [tags,body]=vectorDocuments(r,vectors.prefix)
    fold(panel,'向量化内容','标签与正文分别发送，已包含文档前缀。保存修改后自动更新。').append(make('pre','',tags),make('pre','',body))
   }
   if(!r.parent&&b){
    const label=rangeLabel(b.start,b.end)
    panel.append(button('重做小总结 · '+label,async()=>{
     if(!await ask('将'+label+'的原文按当前正则清洗后发给小总结模型，可能产生费用。会重新生成这段的全部 '+b.events.length+' 个事件，预览确认后才替换。其他楼层和表格保持原样。'))return
     const current=await idleChat(chat)
     if(current.revision!==data.revision)throw Error('记忆已变化，请重新打开')
     const id=await start(current,'small',b.end,false,b.start)
     if(same(chat))await show('logs',id)
    }))
   }
  }
  const peek=button('预览',()=>toggle(preview,editor)),edit=button('编辑',()=>toggle(editor,preview))
  actions.append(peek,edit)
  const saved=loadUI('slice.'+r.id,null,chat)
  if(saved==='preview')toggle(preview,editor)
  if(saved==='edit')toggle(editor,preview)
  if(vectors?.bound){
   const again=button('重试',async()=>{try{await retry(r)}finally{setTimeout(update,0)}})
   actions.append(again)
   const paint=()=>{
    const v=vectors.status[r.id]
    badge.textContent=(labels[v?.state]||'待更新')+(v?.error?' · '+v.error:'')
    again.hidden=!isFailed(r);again.disabled=!!vectors.busy
   }
   watches.add(paint);paint()
  }
 }
 function render(limit=40){
  saveUI('limit',limit)
  watches.clear();list.replaceChildren()
  const query=q.value.trim()
  const match=events.filter(r=>!onlyFailed||isFailed(r)||parts.get(r.id)?.some(isFailed)).filter(r=>!query||r.floors.includes(Number(query))||[r,...parts.get(r.id)||[]].some(v=>v.content.includes(query)||v.tags.flat().join(' ').includes(query)))
  list.append(make('p','',match.length+' 个事件'))
  for(const r of match.slice(0,limit)){
   const d=make('div','mm-slice')
   slice(d,r,ranges.get(r.id))
   for(const part of parts.get(r.id)||[])if(!onlyFailed||isFailed(part))slice(d,part)
   list.append(d)
  }
  if(match.length>limit)list.append(button('继续显示',()=>render(limit+40)))
 }
 render(loadUI('limit',40));update();q.oninput=()=>{saveUI('sliceQuery',q.value);render()}
}
async function library(chat,s,epoch){
 const data=await rpc('data',{chat})
 if(epoch!==pageId)return
 if(data.meta){
  secondary(main,[['library','常驻表格'],['slices','记忆切片'],['manage','记忆管理']],view)
  if(view==='slices')return sliceLibrary(data,chat)
  treeEditor(main,chat,data)
  if(view==='library')return
  await termManager(chat,data,epoch)
  const panel=card(main,'备份与旧版存档')
  panel.append(button('导出本聊天数据',()=>download(data,'Memoir')))
  if(data.archived)panel.append(button('导出最近一次因改楼失效的批次',async()=>download(await rpc('archive',{chat}),'Memoir-Archive')))
  if(data.legacyStories?.length)fold(panel,'旧版故事线存档').append(make('pre','',fmt(data.legacyStories)))
 }else{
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
 }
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
  if(!same(chat)||!await ask('放弃本次预览，继续使用原记忆？'))return
  await rpc('discardRedo',{chat,id:j.id})
  await show('slices')
 }),button('确认替换',async()=>{
  try{
   const choices={}
   for(const [id,el] of Object.entries(links)){
    if(!el.value)throw Error('请先选择引用去向')
    choices[id]=el.value==='drop'?null:el.value
   }
   await idleChat(chat)
   await rpc('applyRedo',{chat,id:j.id,revision:j.revision,links:choices})
   await reconcileHide(chat);await finishLibrary(chat)
  }catch(e){note.textContent=e.message}
 },true))
}
function scoring(o={}){
 const {budget,...rest}=o
 return {min:42,detail:46,sim:.35,limit:25,tokenLimit:4000,peopleLimit:2,floor:3,common:true,graph:true,prf:true,dual:true,...rest,weights:{...defaults,...rest.weights}}
}
function scoreEditor(parent,official,seed,onChange){
 const body=make('div','mm-score'),notice=make('p','warn')
 parent.append(body)
 const advanced=fold(parent,'高级 JSON')
 const source=input(advanced,'评分参数 · JSON',seed??fmt(scoring(official)),'area')
 notice.hidden=true;parent.append(notice)
 const start=scoring()
 let o
 const update=()=>{source.value=fmt(o);onChange(source.value)}
 function read(){
  const obj=parseJSON(source.value)
  if(!obj||typeof obj!=='object'||Array.isArray(obj))throw Error('需要评分配置对象')
  const x=scoring(obj)
  for(const k of ['E','D']){
   const a=x.weights[k]
   if(!Array.isArray(a)||a.length!==4||!a.some(v=>v>0)||a.some(v=>!Number.isFinite(v)||v<0))throw Error('每组需要四个非负权重，不能全部为零')
  }
  for(const k of ['min','detail','sim','limit','floor','tokenLimit','peopleLimit'])if(!Number.isFinite(x[k])||x[k]<0||x[k]>({sim:1,limit:100,floor:25,tokenLimit:1000000,peopleLimit:25}[k]??100)||['limit','floor','tokenLimit','peopleLimit'].includes(k)&&!Number.isInteger(x[k]))throw Error('请检查各项范围，切片上限为 0–100，预算和保底需为非负整数')
  for(const k of ['prf','graph','dual','common'])if(typeof x[k]!=='boolean')throw Error('请检查评分开关')
  return x
 }
 function refresh(){
  try{o=read();notice.hidden=true}catch(e){notice.textContent=e.message;notice.hidden=false;return false}
  body.replaceChildren()
  function slider(root,label,a,k,max,step,d,after=()=>{}){
   const line=make('div','mm-slider'),name=make('span','',label)
   const range=make('input'),num=make('input')
   range.type='range';num.type='number'
   const set=v=>{a[k]=v;range.value=num.value=v;after();update()}
   for(const field of [range,num]){
    field.setAttribute('aria-label',label+(field===range?'滑块':'数值'))
    field.min=0;field.max=max;field.step=step;field.value=a[k]
    field.oninput=()=>{
     const v=field.valueAsNumber
     if(!Number.isFinite(v)||v<0||v>max||step===1&&!Number.isInteger(v))return
     a[k]=v;(field===range?num:range).value=v;after();update()
    }
    field.onblur=()=>{field.value=a[k]}
   }
   if(k==='tokenLimit'){range.max=16000;range.step=100}
   const reset=button('重置',()=>set(d))
   reset.setAttribute('aria-label','重置'+label)
   line.append(name,range,num,reset);root.append(line)
  }
  for(const [k,label,max,step] of [['min','事件阈值',100,.1],['detail','细节阈值',100,.1],['sim','向量相似度',1,.01],['limit','正文切片上限',100,1],['tokenLimit','Token 预算',1000000,1],['floor','保底事件',25,1],['peopleLimit','人物保底上限',25,1]])slider(body,label,o,k,max,step,start[k])
  for(const [k,label] of [['graph','关联扩散'],['prf','反馈扩展'],['dual','人物与事件双查询'],['common','通用中文词典']])switchRow(body,label,o[k]).onToggle=v=>{o[k]=v;update()}
  body.append(make('small','','向量相似度低于设定值时逐渐降低贡献。每段总结正文占一个切片。命中细节默认带上正文，正文名额用完后仍可单独带入达标细节。细节不另限条数，按最终 YAML 合计 Token。任一预算为 0 即不注入往事。保底事件最多补到设定数量。缺少具体线索且语义相似度偏低时，允许少选或留空，人物保底只用于缺少线索的场景，两项可分别设为 0 关闭。'))
  for(const k of ['E','D']){
   const d=fold(body,(k==='E'?'事件':'细节')+'通道权重'),w=o.weights[k],bar=make('div','mm-stack'),ratio=make('p')
   d.append(bar,ratio)
   function refreshBar(){
    const total=w.reduce((a,b)=>a+b,0)
    ratio.textContent=total?w.map(n=>+(n*100/total).toFixed(1)+'%').join(' / '):'权重不能全为零'
    bar.replaceChildren(...w.map(n=>{const part=make('span');part.style.flex=n+' 0 0';return part}))
   }
   refreshBar()
   ;['标签向量','标签 BM25','正文向量','正文 BM25'].forEach((label,i)=>slider(d,label,w,i,Math.max(...w,100),.1,defaults[k][i],refreshBar))
  }
  return true
 }
 function reset(x){source.value=fmt(scoring(x));refresh();update()}
 source.oninput=()=>{refresh();onChange(source.value)}
 row(parent,button('恢复默认',()=>reset({})),button('恢复正式参数',()=>reset(official)))
 refresh()
 return {read,source,reset,official:x=>{official=x}}
}
const tokenCount=s=>Math.ceil((s.match(/[\u3000-\u9fff]/g)||[]).length*.75+s.length/4)
const channelNames=['Tag 向量','Tag BM25','正文向量','正文 BM25']
function detailCount(groups){return (groups||[]).reduce((n,c)=>n+c.details.length,0)}
function selectionLabel(r){
 const alone=detailCount(r.standalone)
 return r.chosen.length+' 个事件 · '+(detailCount(r.chosen)+alone)+' 条细节'+(alone?'（含 '+alone+' 条独立细节）':'')
}
function explainScore(parent,r,e){
 const num=x=>x==null?'未使用':Number(x).toFixed(2)
 const notes=make('div','mm-explain')
 if(e.coverageBonus||e.consensus||e.adjustment)notes.append(make('p','','主题覆盖 +'+num(e.coverageBonus||0)+'　通道一致 +'+num(e.consensus||0)+'　语境 '+num(e.adjustment||0)))
 if(e.note)notes.append(make('p','',e.note))
 if(e.intent)notes.append(make('b','mm-good','覆盖问题 '+e.intent+' · '+r.parts[e.intent-1]))
 for(const [name,values] of [['命中',e.hits],['弱词降权',e.weakHits],['标签',e.evidence],['扩展命中',e.related],['语境线索',e.clues]])if(values?.length)notes.append(make('p','',name+'　'+values.join('、')))
 if(e.resultMatch)notes.append(make('p','mm-good','追问结果　动作和后果在同一语境中出现'))
 if(e.backupBlocked)notes.append(make('p','','保底依据不足　分数偏低，缺少具体线索或较强的语义匹配'))
 if(e.detailDiscount>0)notes.append(make('p','','细节降权 −'+num(e.detailDiscount)+'　其他候选有明确线索，本条仅语义相似'))
 if(e.acts?.length)notes.append(make('p','','动作　'+e.acts.map(x=>x.from+' → '+x.to+(x.secondary?'（次要线索）':'')).join('、')))
 if(e.quoteMatch){
  const {actual,actor,kind}=e.quoteMatch
  notes.append(make('p','','引语　'+(actual.actor||'说话人待定')+' '+(actor>0?'+':'')+actor+'　意图 '+(actual.kind||'待定')+' +'+kind))
 }
 if(e.attributePoints||e.stage)notes.append(make('p','','属性线索 '+num(e.attributePoints)+'　阶段 '+(e.stage>0?'相符':e.stage<0?'不符':'未确定')))
 if(e.expansionGain)notes.append(make('p','','扩展候选增益 '+num(e.expansionGain)+'，与其他匹配增益取最大值 '+num(e.gain)))
 if(e.trusted!=null&&e.trusted<e.base)notes.append(make('p','','语义校准后基础分 '+num(e.trusted)))
 if(e.inherited)notes.append(make('p','','正文带入前独立分 '+num(e.independentScore)))
 const kinds=e.parent?'D':'E',actual=e.actual??r.effective?.[kinds]
 if(e.combined!=null)notes.prepend(make('p','mm-good','基础检索 '+num(e.base)+'　综合相关性 '+num(e.combined)+'　最终入选评分 '+num(e.final??e.score)))
 for(const [i,name] of channelNames.entries()){
  const v=e.raw?.[name]
  const line=make('div','mm-stat')
  line.append(make('span','',name),make('span','',actual?.[i]===0?(r.opts?.weights?.[kinds]?.[i]===0?'未启用':'本轮无贡献'):v?v[0]+' · 第 '+v[1]+' 名':'未命中'),make('b','',actual?actual[i].toFixed(1)+'%':''))
  notes.append(line)
  const trace=e.traces?.[name]
  if(trace){
   const position=(value,rank)=>num(value)+(rank?' · 第 '+rank+' 名':'')
   notes.append(make('small','','完整 '+position(trace.full,trace.fullRank)+(trace.focus==null?'':'　去人物 '+position(trace.focus,trace.focusRank))+(trace.trust!=null&&trace.focus!=null?'　完整查询可信度 '+num(trace.trust*100)+'%':'')+(trace.attenuation<1?'　衰减后保留 '+num(trace.attenuation*100)+'%':'')))
  }
 }
 if(e.combined!=null){
  if(e.proofScore!=null)notes.append(make('p','','事件与命中细节一起入选时按 '+num(e.proofScore)+' 分参与排序'))
  notes.append(make('p','','直接 '+num(e.direct)+'　语义保底分 '+num(e.semanticFloor)+'　细节支持 +'+num(e.detailGain||0)),
   make('p','','扩散 +'+num(e.graph)+'　反馈 +'+num(e.feedbackBonus)+'　冲突 −'+num(e.penalty)+'　去重 −'+num(e.deduction||0)))
 }else notes.append(make('p','','基础 '+num(e.base)+'　直接 '+num(e.direct)+'　扩散 '+num(e.graph)+'　反馈 '+num(e.prf)),make('p','','去除人物后相似度　'+num(e.semantic)),make('p','','冲突扣分 '+num(e.penalty)+'　去重扣分 '+num(e.deduction??0)))
 if(e.path)notes.append(make('p','','扩散路径　'+e.path.map(id=>r.paths?.[id]||'关联切片').join(' → ')))
 rawPanel(notes,'原始评分数据',e)
 parent.append(notes)
}
function lazyScore(panel,r,e){
 panel.addEventListener('toggle',()=>{if(panel.open&&!panel.querySelector('.mm-explain'))explainScore(panel,r,e)})
}
function rankPanel(parent,r,base){
 const entries=x=>[...x.chosen,...x.skipped],earlier=new Map(entries(base).map((e,i)=>[e.id,{e,i}]))
 const n=x=>detailCount(x.chosen)+detailCount(x.standalone),delta=x=>(x>0?'+':'')+x
 const info=card(parent,'入选 '+selectionLabel(r),r.query+' · '+(r.ms!=null?r.ms+' ms · ':'')+(r.vector===false?'关键词与结构化检索':r.dual?'双查询向量':r.vector?'使用查询向量':'召回记录'))
 info.append(make('p','',(r.events!=null?'记忆库 '+r.events+' 个事件 · '+r.details+' 条细节 · ':'')+'候选 '+r.candidateCount+' 条 · YAML 约 '+tokenCount(r.yaml)+' Token'))
 if(r.budget)info.append(make('small','',(r.standalone?'正文切片 ':'切片 ')+r.budget.slices+' / '+r.budget.limit+'　·　预计 Token '+r.budget.tokens+' / '+r.budget.tokenLimit))
 if(r!==base)info.append(make('p','','相较首次结果　事件 '+delta(r.chosen.length-base.chosen.length)+'　细节 '+delta(n(r)-n(base))+'　Token '+delta(tokenCount(r.yaml)-tokenCount(base.yaml))))
 if(r.warning)info.append(make('p','warn',r.warning))
 const count=r.chosen.filter(x=>x.fallback).length
 info.append(make('small','','含保底 '+count+' 个 · '+(r.cached?'复用缓存':'首次检索')+' · 覆盖 '+r.coverage+' 楼'))
 const steps=fold(info,'检索过程')
 if(r.people?.length)steps.append(make('p','','人物　'+r.people.join('、')))
 if(r.focus)steps.append(make('p','','去除人物后的查询　'+r.focus))
 if(r.topics?.length)steps.append(make('p','','本地主题　'+r.topics.join(' ／ ')))
 for(const [i,t] of (r.parts||[]).entries())steps.append(make('p','','问题 '+(i+1)+'　'+t))
 if(r.extra?.length)fold(steps,'词典扩展 · '+r.extra.length).append(...r.extra.map(x=>make('p','',x.source+' · '+(x.type==='ACTION'?'动作':'概念')+'　'+x.from+' → '+x.to)))
 for(const [type,w] of Object.entries(r.effective||{}))steps.append(make('p','',(type==='E'?'事件':'细节')+'查询权重　'+w.map((v,i)=>channelNames[i]+' '+v.toFixed(1)+'%').join(' · ')))
 if(r.times)steps.append(make('small','',Object.entries(r.times).map(([k,n])=>k+' '+n.toFixed(1)+' ms').join(' · ')))
 fold(info,'召回宏预览').append(make('pre','',r.yaml||'没有入选事件'))
 if(r.standalone?.length){
  const group=card(parent,'独立细节 · '+detailCount(r.standalone)+' 条','以下细节已单独注入，所属事件的总结正文未注入。')
  for(const e of r.standalone)for(const d of e.details){
   const p=fold(group,sourceLabel(e.item)+' · '+d.content.slice(0,44))
   p.append(make('p','mm-good',d.content))
   lazyScore(p,r,{...d,parent:e.id})
  }
 }
 const hits=card(parent,'事件排名'),filters=make('div','mm-sub'),list=make('div')
 hits.append(filters,list)
 function render(mode){
  filters.replaceChildren();list.replaceChildren()
  for(const m of ['全部','仅变化','仅入选'])filters.append(button(m,()=>{saveUI('filter.'+view,m);render(m)},m===mode))
  for(const [i,e] of entries(r).entries()){
   const old=earlier.get(e.id),picked=!!e.out
   const score=x=>(x.final??x.score).toFixed(1)
   const change=!old?'新增候选':!!old.e.out!==picked?picked?'新入选':'移出':old.i!==i?'原 #'+(old.i+1):score(old.e)!==score(e)?'原 '+score(old.e):fmt(old.e.details.map(x=>x.id))!==fmt(e.details.map(x=>x.id))?'细节变化':''
   if(mode==='仅变化'&&!change||mode==='仅入选'&&!picked)continue
   const p=fold(list,''),top=make('div','mm-rank')
   top.append(make('b',picked?'mm-good':'mm-muted','#'+(i+1)+' · '+score(e)+' · '+(e.reason||'入选')+(change?' · '+change:'')),make('small','',sourceLabel(e.item)),make('span','',e.item.content.slice(0,55)))
   p.firstElementChild.append(top)
   p.append(make('small','','来源楼层　'+e.item.floors.map(f=>'#'+f).join('、')),make('p','',e.item.content))
   for(const d of e.details)p.append(make('p','mm-good','细节 · '+d.content))
   lazyScore(p,r,e)
  }
  if(mode!=='仅入选')for(const {e} of earlier.values())if(!entries(r).some(x=>x.id===e.id))list.append(make('p','','退出候选 · '+e.item.content.slice(0,55)))
  if(!list.children.length)list.append(make('p','','没有符合条件的事件'))
 }
 render(loadUI('filter.'+view,'全部'))
 const scores=card(parent,'四路候选 · 前 100 条','展开查看原始分、名次和本轮实际权重。')
 for(const e of r.channels){
  const item=fold(scores,(e.parent?'细节':'事件')+' · '+e.reason+' · '+e.content.slice(0,44))
  item.firstElementChild.className=['入选','独立入选'].includes(e.reason)?'mm-good':'mm-muted'
  lazyScore(item,r,e)
 }
 if(r.expanded?.length)fold(scores,'反馈扩展词').append(make('p','',r.expanded.map(x=>x[0]).join('、')))
}
function laboratory(chat,c,epoch,original){
 const real=!!original,key=real?'lastReal':'lastManual'
 const stored=loadUI(key,{},chat)
 const old=real&&stored.at!==original.at?{}:stored
 let base=original||old.base,last=old.last||base,seq=0,timer,busy=false
 const box=card(main,real?'重新试算':'独立测试 · 手动查询',real?'使用上次真实查询与缓存向量，试算不改动原记录。':'查询仅请求检索向量。调整参数后自动本地试算，不写入正文或真实记录。')
 const query=real?null:input(box,'手动查询',old.text||'','area')
 const advanced=fold(box,'临时评分配置','拖动后自动试算。应用前可与首次结果对照。')
 const controls=scoreEditor(advanced,c.options,old.options,changed)
 const out=make('div'),status=make('p')
 const search=button('查询',()=>run(false),true),replay=button('重新试算',()=>run(true),real)
 const apply=button('应用至正式配置',async()=>{
  if(settingsDraft?.changes?.has('more:options'))throw Error('请先处理设置中未保存的评分参数')
  const opts=controls.read()
  if(!same(chat)||!await ask('将已试算参数应用至所有聊天？'))return
  await rpc('save',{section:'more',module:'more:options',siteMode:true,config:{options:opts}})
  c.options=opts;controls.official(opts)
  if(settingsDraft){settingsDraft.c.options=opts;delete settingsDraft.optionsText}
  feedback('已更新正式评分参数','success')
 })
 const valid=()=>base&&(real||query.value.trim()===base.query)
 function check(){
  search.disabled=busy;replay.disabled=busy||!valid()
  try{apply.disabled=busy||!valid()||fmt(controls.read())!==fmt(scoring(last.opts))}catch{apply.disabled=true}
 }
 function persist(){saveUI(key,{at:original?.at,base:real?undefined:base,last:last===base?undefined:last,options:controls.source.value,text:query?.value},chat)}
 function paint(){out.replaceChildren();if(last)rankPanel(out,last,base);check();persist()}
 function changed(){
  clearTimeout(timer);seq++;check();persist()
  busy=false;check();if(valid())timer=setTimeout(()=>run(true).catch(e=>{status.textContent=e.message}),360)
 }
 async function run(replayMode){
  if(epoch!==pageId||!same(chat))return
  if(!real&&!query.value.trim())throw Error('请先输入查询内容')
  const opts=controls.read(),id=++seq
  clearTimeout(timer);busy=true;check()
  status.textContent=replayMode?'本地试算中…':'正在查询…'
  try{
   const result=await rpc(real?'trial':'manualRecall',{chat,query:query?.value,opts,replay:replayMode})
   if(epoch!==pageId||id!==seq||!same(chat))return
   if(result.noMemory){
    base=last=null;status.textContent='记忆库已清空，已跳过召回。';paint();return
   }
   if(!replayMode)base=result
   last=result;status.textContent=replayMode?'本地试算完成 · 复用原查询，无新增模型请求':'查询完成'
   paint()
  }catch(e){if(id===seq)status.textContent=e.message;throw e}
  finally{if(id===seq){busy=false;check()}}
 }
 if(query)query.oninput=()=>{clearTimeout(timer);seq++;busy=false;status.textContent=valid()?'':'输入后点击查询';check();persist()}
 row(advanced,apply)
 if(real)row(box,replay,button('真实结果',()=>{seq++;busy=false;clearTimeout(timer);last=base;paint();status.textContent='显示真实结果'}),button('导出记录',()=>download(original,'Memoir-Recall')))
 else row(box,search,replay)
 box.append(status);main.append(out)
 if(old.base||old.last)status.textContent='已恢复上次结果。缓存失效时请重新查询。'
 paint()
}
async function record(chat,c,epoch){
 const original=await rpc('record',{chat})
 if(epoch!==pageId)return
 if(!original){card(main,'还没有真实召回','开启召回并在预设里加入宏后，正常生成一轮即可查看。');return}
 laboratory(chat,c,epoch,original)
}
function rawPanel(parent,title,object){
 const d=fold(parent,title)
 d.ontoggle=()=>{
  if(!d.open||d.childElementCount>1)return
  const txt=fmt(object)
  d.append(make('pre','',txt),button('复制数据',async()=>{await navigator.clipboard.writeText(txt);feedback('已复制','success')}))
 }
 return d
}
function retryBox(detail,chat,j,c){
 if(!j.sequence)return
 const send=async (profileId,params)=>{
  if(!same(chat)||!await ask('按原消息重新请求，可能计费。只对本次生效，确定继续？'))return
  await sync()
  const r=await rpc('retryJob',{chat,id:j.id,profileId,params})
  if(j.sandbox){
   const key='trial.'+j.kind
   saveUI(key,{...loadUI(key,{},chat),id:r.id},chat)
  }
  void viaST(chat,r)
  await show('logs',r.id)
 }
 detail.append(button('原参数重试',()=>send()))
 const panel=fold(detail,'调整参数后重试','沿用原请求消息，不更改已保存的预设。')
 const profile=input(panel,'临时预设','','select',[['','原预设'],...presetOptions(c,j.kind)])
 const box=make('div');panel.append(box)
 let read
 function draw(){
  const params=profile.value?c.profiles.find(x=>x.id===profile.value):{...j.params,max:j.params?.requested}
  box.replaceChildren()
  read=generationSettings(box,params).read
 }
 profile.onchange=draw;draw()
 panel.append(button('使用临时参数重试',()=>send(profile.value,read())))
}
async function logs(chat,epoch,selectedJob,c){
 const jobTitle=j=>(j.redo?'重做小总结':names[j.kind]||'历史任务')+' · '+rangeLabel(j.start,j.end)
 const status=j=>({staged:'试跑待确认',review:'待确认',done:'已完成',running:'生成中',browser:'酒馆生成中',failed:'失败',interrupted:'已中断',discarded:'已放弃',undone:'已撤销'}[j.status]||j.status)
 const labels=new Map()
 const arr=await rpc('logs',{chat})
 if(epoch!==pageId)return
 if(!arr.length){card(main,'暂无日志','到概览选择下一批任务，或开启自动维护。');return}
 const body=card(main,'任务日志','按聊天保存最近 25 次任务。日志含本批原文，请勿公开分享。')
 body.append(button('清除已结束日志',async()=>{
  if(!await ask('删除本聊天已结束的任务日志？待确认的重做预览也会清除，已入库记忆不受影响。'))return
  await rpc('clearLogs',{chat});await show()
 }))
 const details=make('div');body.before(details)
 let selected,live
 async function pick(id){
  if(selected!==id)live=null
  selected=id;saveUI('log',id,chat);clearTimeout(timer)
  const j=await rpc('log',{chat,id,brief:!!live})
  if(epoch!==pageId||selected!==id)return
  const pending=['running','browser'].includes(j.status)
  if(pending&&live){
   live.progress.textContent=stageText(j)
   live.raw.textContent=j.output
   timer=setTimeout(()=>pick(id).catch(notify),950)
   return
  }
  live=null
  details.replaceChildren()
  if(labels.has(id))labels.get(id).textContent=jobTitle(j)+' · '+status(j)
  if(j.status==='review')reviewRedo(details,chat,j)
  if(j.status==='staged')stageReview(details,chat,j)
  const detail=card(details,jobTitle(j),j.error||status(j))
  const progress=make('p',j.error?'mm-muted':'mm-good',stageText(j))
  detail.append(make('p','',[j.planName,j.model].filter(Boolean).join(' · ')),progress)
  if(pending){
   const raw=make('pre','',j.output.slice(-1200))
   live={progress,raw};detail.append(raw)
   timer=setTimeout(()=>pick(id).catch(notify),950)
   return
  }
  rawPanel(detail,'诊断信息 · 已隐藏原文',{任务:j.kind,状态:j.status,阶段:j.stage,结束原因:j.reason,HTTP:j.http,参数:j.params,耗时:j.ms,首字:j.first,次数:j.attempt,用量:j.usage})
  if(j.kind==='small'&&j.status==='done'){
   const vector=make('p');detail.append(vector)
   const poll=async()=>{
    if(epoch!==pageId||selected!==id)return
    const v=await rpc('indexProgress',{chat})
    vector.textContent=v.index
    if(v.busy&&epoch===pageId&&selected===id)timer=setTimeout(()=>poll().catch(notify),1000)
   }
   void poll().catch(notify)
  }
  if(['failed','interrupted'].includes(j.status))retryBox(detail,chat,j,c)
  if(j.outputRules?.length)detail.append(make('p','','模型返回规则在收齐后执行。流式预览为原始内容，手动修复直接解析，不重复处理。'))
  if(j.edited)detail.append(make('p','','已按编辑结果写入'),make('pre','',j.kind==='table'?fmt(j.acceptedTable):j.output))
  if(j.originalOutput!=null){
   const raw=make('details');raw.append(make('summary','','清洗前的模型返回'),make('pre','',j.originalOutput));detail.append(raw)
  }
  const edit=input(detail,'模型返回',j.output,'area');edit.readOnly=!kinds.includes(j.kind)||!['failed','interrupted'].includes(j.status)
  const req=make('details');req.append(make('summary','','完整提示词'),button('复制完整请求',()=>copyMemoir(j.prompt)),make('pre','',j.prompt));detail.append(req)
  if(!edit.readOnly)detail.append(button('重新解析并提交',async()=>{await rpc('repair',{chat,id,text:edit.value});if(j.kind==='small'&&!j.sandbox&&!j.redo)await reconcileHide(chat);await show('logs',id)},true))
  detail.append(button('导出日志',()=>download(j,'Memoir-Log')))

 }
 for(const j of arr){
  const btn=button(jobTitle(j)+' · '+status(j),async()=>{await pick(j.id);main.scrollTop=0})
  labels.set(j.id,btn);body.append(btn)
 }
 await pick(selectedJob||arr.find(j=>j.id===loadUI('log',null,chat))?.id||arr.find(j=>j.status==='review')?.id||arr[0].id)
}
let floating
function entryPrefs(){
 const p=loadUI('entry',{},'global')
 const float=p?.float===true
 return {wand:!float||p?.wand!==false,float}
}
function entrySettings(parent){
 const area=card(parent,'拾忆入口','本机立即生效，至少保留一个入口。长按或直接拖动书本即可调整位置，松手后自动靠边。')
 for(const [key,name] of [['wand','魔棒入口'],['float','悬浮窗入口']]){
  switchRow(area,name,entryPrefs()[key]).onToggle=value=>{
   const next={...entryPrefs(),[key]:value}
   if(!next.wand&&!next.float){feedback('请至少保留一个入口','warning');return false}
   saveUI('entry',next,'global')
   refreshEntries()
  }
 }
}
function openMemoir(){feedback('打开拾忆');return show(loadUI('tab','overview',uiId()))}
function refreshEntries(){
 const p=entryPrefs()
 const wand=document.querySelector('#st-memoir-wand')
 if(wand)wand.hidden=!p.wand
 if(p.float&&!floating)floating=makeFloating()
 if(floating){
  floating.el.hidden=!p.float
  if(p.float)floating.snap()
 }
}
function makeFloating(){
 const el=make('button')
 el.id='st-memoir-float';el.type='button';el.title='拾忆'
 el.setAttribute('aria-label','打开拾忆')
 el.dataset.tone=win.dataset.tone||loadUI('tone','light','global')
 el.append(icon('book'));panelMount.append(el)
 let drag,blockClick=false,tapped=false
 const viewport=globalThis.visualViewport
 const bounds=()=>{
  const x=viewport?.offsetLeft||0,y=viewport?.offsetTop||0
  const w=viewport?.width||innerWidth,h=viewport?.height||innerHeight
  return {x:x+6,y:y+8,w:Math.max(0,w-56),h:Math.max(0,h-60)}
 }
 const clamp=(v,max)=>Math.max(0,Math.min(max,v))
 function place(x,y){el.style.left=x+'px';el.style.top=y+'px'}
 function snap(){
  if(el.hidden||drag)return
  const b=bounds(),p=loadUI('floatPosition',{},'global')
  place(b.x+(p?.left?0:b.w),b.y+b.h*(Number.isFinite(p?.y)?clamp(p.y,1):.62))
 }
 el.addEventListener('pointerdown',e=>{
  if(e.button!==0||!e.isPrimary||drag)return
  blockClick=tapped=false
  const r=el.getBoundingClientRect()
  drag={id:e.pointerId,x:e.clientX,y:e.clientY,l:r.left,t:r.top}
  el.setPointerCapture(e.pointerId)
 })
 el.addEventListener('pointermove',e=>{
  if(drag?.id!==e.pointerId)return
  const dx=e.clientX-drag.x,dy=e.clientY-drag.y
  if(!blockClick&&Math.hypot(dx,dy)<6)return
  blockClick=true
  const b=bounds()
  place(b.x+clamp(drag.l+dx-b.x,b.w),b.y+clamp(drag.t+dy-b.y,b.h))
 })
 function finish(e){
  if(drag?.id!==e.pointerId)return
  tapped=e.type==='pointerup'&&e.pointerType==='touch'&&!blockClick
  drag=null
  if(blockClick&&e.type==='pointerup'){
   const r=el.getBoundingClientRect(),b=bounds()
   saveUI('floatPosition',{left:r.left<b.x+b.w/2,y:clamp((r.top-b.y)/(b.h||1),1)},'global')
  }
  snap()
 }
 for(const type of ['pointerup','pointercancel','lostpointercapture'])el.addEventListener(type,finish)
 // WebViews can suppress the click immediately following a drag.
 el.addEventListener('touchend',e=>{
  if(e.cancelable)e.preventDefault()
  if(tapped&&!e.touches.length){tapped=false;blockClick=true;void openMemoir()}
 },{passive:false})
 el.oncontextmenu=e=>e.preventDefault()
 el.onclick=e=>{if(!blockClick||!e.detail)void openMemoir();blockClick=false}
 globalThis.addEventListener('resize',snap)
 viewport?.addEventListener('resize',snap)
 viewport?.addEventListener('scroll',snap)
 return {el,snap}
}

function install(){
 void recoverJobs()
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
 art.moon='M21 13a9 9 0 1 1-10-10 7 7 0 0 0 10 10Z'
 art.sun='M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5'
 const theme=button('日夜主题',()=>{const t=win.dataset.tone==='dark'?'light':'dark';saveUI('tone',t,'global');setTone(t)})
 theme.className='mm-theme'
 head.append(brand,demo,theme,close)
 globalThis.addEventListener?.('pagehide',capturePage)
 let foldTimer
 main.addEventListener?.('toggle',()=>{if(readyPage){clearTimeout(foldTimer);foldTimer=setTimeout(capturePage,220)}},true)
 for(const [id,name] of Object.entries({overview:'概览',library:'记忆库',record:'召回',jobs:'任务',prompts:'方案',settings:'设置'})){
  const b=button(name,()=>show(loadUI('pane.'+id,id)));b.dataset.key=id;tabs.append(b)
 }
 win.id='st-memoir-panel'
 win.setAttribute('aria-label','拾忆 · 记忆管理')
 win.append(head,tabs,main);win.onclose=()=>{if(win.open)return;document.body.classList?.toggle('st-memoir-open',false);capturePage();readyPage=false;clearTimeout(timer);pageId++;main.replaceChildren()}
 // Isolate Tavern cosmetics while inheriting its typography and size.
 const sheet=[...(document.styleSheets||[])].find(s=>{
  try{return s.href&&/\/memoir\.css(?:[?#]|$)/i.test(s.href)||!s.href&&s.ownerNode?.textContent.includes('#st-memoir-panel .mm-stack')}catch{return false}
 })
 if(sheet?.ownerNode){
  const host=make('div','mm-shell')
  host.style.display='contents'
  panelMount=host.attachShadow({mode:'open'})
  const style=sheet.ownerNode.cloneNode(true)
  style.removeAttribute('id')
  panelMount.append(style)
  document.body.append(host)
  installCompanions(host,panelMount)
 }
 panelMount.append(win)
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
  open.onclick=openMemoir
  open.hidden=!entryPrefs().wand
  open.onkeydown=e=>{if(['Enter',' '].includes(e.key)){e.preventDefault();open.click()}}
  host.append(open)
  return true
 }
 refreshEntries()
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
  if(c.eventTypes[key])c.eventSource.on(c.eventTypes[key],()=>{
   wakeAuto()
   if(['MESSAGE_EDITED','MESSAGE_DELETED','MESSAGE_SWIPED','GENERATION_ENDED'].includes(key)&&ctx().getCurrentChatId?.())scheduleHide(identity().chat)
  })
 }
 enterChat()
}
// Only explicitly allowed UI state is persisted. Never snapshot complete forms or credentials.
let panelMount=document.body
const uiCache=new Map(),isCurrent=same
let uiChat='',readyPage=false,lastWarn=false
function uiId(){try{return identity().chat}catch{return '_'}}
function uiKey(k,id){return 'st.memoir.v14.'+JSON.stringify([id,k])}
function loadUI(k,def,id=uiChat){
 const key=uiKey(k,id)
 if(uiCache.has(key))return structuredClone(uiCache.get(key))
 try{return JSON.parse(localStorage.getItem(key))??def}catch{return def}
}
function saveUI(k,value,id=uiChat){
 const key=uiKey(k,id)
 if(value==null)uiCache.delete(key)
 else uiCache.set(key,structuredClone(value))
 try{
  if(value==null)localStorage.removeItem(key)
  else localStorage.setItem(key,JSON.stringify(value))
 }catch{
  if(!lastWarn&&typeof window!=='undefined'){lastWarn=true;feedback('本地存储不可用或已满，界面状态仅在本页保留')}
 }
}
function capturePage(){
 if(!readyPage)return
 const marks={}
 for(const [i,d] of [...(main.querySelectorAll?.('details')||[])].entries())marks[i+'|'+d.firstElementChild?.textContent.slice(0,32)]=d.open
 saveUI('page.'+view,{marks})
}
function restorePage(which){
 const {marks={}}=loadUI('page.'+which,{})
 for(const [i,d] of [...(main.querySelectorAll?.('details')||[])].entries()){
  const k=i+'|'+d.firstElementChild?.textContent.slice(0,32)
  if(Object.hasOwn(marks,k))d.open=marks[k]
 }
 readyPage=true
}
function clearUI(){
 for(const k of kinds)previews.delete(uiKey('trial.'+k,uiChat))
 const keys=new Set(uiCache.keys())
 try{for(let i=0;i<localStorage.length;i++)keys.add(localStorage.key(i))}catch{}
 for(const key of keys){
  if(!key?.startsWith('st.memoir.v14.'))continue
  try{
   const [id,name]=JSON.parse(key.slice('st.memoir.v14.'.length))
   if(id===uiChat&&!name.startsWith('editor.')&&!name.startsWith('draft.'))saveUI(name,null,id)
  }catch{}
 }
 const draft=loadUI('editor.main',null)
 if(draft){draft.open={};draft.q='';draft.raw=draft.source!=null;saveUI('editor.main',draft)}
 if(settingsDraft)settingsDraft.screen='sites'
 readyPage=false
 return show('overview')
}
function setTone(tone){
 const dark=tone==='dark'
 win.dataset.tone=dark?'dark':'light'
 if(floating)floating.el.dataset.tone=win.dataset.tone
 const el=head.querySelector?.('.mm-theme')
 if(el){
  el.replaceChildren(icon(dark?'sun':'moon'));el.setAttribute('aria-label',dark?'切换日间主题':'切换夜间主题')
  el.title=el.getAttribute('aria-label')
 }
 for(const x of main.querySelectorAll?.('.mm-editor')||[])x.toggleAttribute('night',dark)
}
async function writeTree(chat,data,value,meta){
 if(!same(chat))throw Error('聊天已切换')
 await rpc('table',{chat,value,previous:data.table,previousMeta:data.meta,meta,revision:data.revision})
 generation++;cache={}
 feedback('已保存','success')
}
async function termManager(chat,data,epoch){
 const panel=fold(main,'语义词典与检索词库','自动词条跟随填表更新。手写规则优先，锁定可防止模型覆盖。权重 0–3，留空自动计算。')
 let loaded=false
 const body=make('div');panel.append(body)
 async function populate(){
  const out=await rpc('lexicon',{chat})
  if(epoch!==pageId)return
  if(out.revision!==data.revision)throw Error('数据已变化，请重新进入记忆管理')
  loaded=true;body.replaceChildren()
  const m=structuredClone(data.meta)
  const q=input(body,'搜索词条或标准名',loadUI('lens',''))
  const list=make('div')
  const add=fold(body,'新增词条','格式示例　ALIAS>阿禾　或　RELATION>沈禾>师父　或　SYNONYM>地点>南渡口、ACTION>重铸、CONCEPT>灵刃')
  const path=input(add,'词条路径'),value=input(add,'标准名')
  add.append(button('添加至草稿',()=>{
   const k=path.value.trim()
   if(!/^((?:ALIAS|ACTION|CONCEPT)>[^>]+|(RELATION|SYNONYM)>[^>]+>[^>]+)$/.test(k)||!value.value.trim()||m.terms[k])throw Error('请检查路径、名称是否完整或已存在')
   m.terms[k]=value.value.trim();path.value=value.value=q.value='';render()
  }))
  row(body,button('保存词库修改',async()=>{
   if(loadUI('editor.main',null)?.draft)throw Error('请先处理常驻表格草稿')
   await writeTree(chat,data,data.table,m);await finishLibrary(chat)
  },true),button('重新统计',()=>populate()))
  body.append(list)
  const vocab=fold(body,'BM25 词频与权重 · '+out.vocab.length)
  const grid=make('div','mm-param-grid');vocab.append(grid)
  const type=input(grid,'类别','','select',[['','全部类别'],...[...new Set(out.vocab.map(t=>t.kind))].map(x=>[x,x])])
  const sort=input(grid,'排序','count','select',[['count','事件数'],['weight','权重从低到高'],['name','名称']])
  const rows=make('div')
  let changed=false,page=0
  switchRow(vocab,'只看手动调整',false).onToggle=v=>{changed=v;page=0;drawVocab()}
  vocab.append(button('全部恢复自动权重',async()=>{
   if(await ask('清除本聊天全部手动权重？保存词库修改后生效。')){m.tuning={};page=0;drawVocab()}
  }),rows)
  type.onchange=sort.onchange=()=>{page=0;drawVocab()}
  function drawVocab(){
   const manual=t=>Object.hasOwn(m.tuning,t.name)
   const weight=t=>manual(t)?m.tuning[t.name]:t.auto??t.weight
   const all=out.vocab.filter(t=>(!type.value||type.value===t.kind)&&(!changed||manual(t))&&t.name.includes(q.value.trim()))
   if(sort.value==='name')all.sort((a,b)=>a.name.localeCompare(b.name,'zh'))
   if(sort.value==='weight')all.sort((a,b)=>weight(a)-weight(b))
   const end=Math.max(0,Math.ceil(all.length/30)-1)
   page=Math.min(page,end)
   rows.replaceChildren(make('small','',all.length+' 个词 · 第 '+(page+1)+' / '+(end+1)+' 页'))
   for(const t of all.slice(page*30,page*30+30)){
    const d=fold(rows,''),heading=d.firstElementChild
    const label=()=>{heading.textContent=t.name+' · '+t.kind+' · '+t.count+' 次 · '+Math.round(t.ratio*100)+'% · '+(manual(t)?'手动 ':'自动 ')+weight(t)}
    label()
    d.ontoggle=()=>{
     if(!d.open||d.childElementCount>1)return
     const f=input(d,'权重 · 自动值 '+(t.auto??t.weight),m.tuning[t.name]??'','number')
     f.min=0;f.max=3;f.step='.001'
     f.oninput=()=>{if(f.value==='')delete m.tuning[t.name];else m.tuning[t.name]=f.valueAsNumber;label()}
     d.append(button('恢复自动',()=>{delete m.tuning[t.name];drawVocab()}))
    }
   }
   if(end){
    const prev=button('上一页',()=>{page--;drawVocab()}),next=button('下一页',()=>{page++;drawVocab()})
    prev.disabled=!page;next.disabled=page>=end
    row(rows,prev,next)
   }
  }
  if(out.dictionary){
   const d=out.dictionary
   const common=fold(body,'通用词典 · '+(out.enabled?'已启用':'已关闭'),d.name+' · '+d.version+' · '+d.synsets+' 组。仅本地检索，开关位于评分配置。')
   const field=input(common,'查找通用词'),result=make('div')
   common.append(button('查词',async()=>{
    const {items}=await rpc('common',{chat,term:field.value})
    result.replaceChildren(...items.map(x=>make('p','',(x.type==='ACTION'?'动作':'概念')+' · '+x.words.join('、'))))
    if(!items.length)result.append(make('p','','未找到该词'))
   }),result)
  }
  function render(){
   list.replaceChildren();drawVocab()
   const match=k=>String(k).includes(q.value.trim())
   for(const [title,entries,type] of [['待确认',m.pending,'pending'],['自动与已确认',m.terms,'terms'],['手写规则',out.manual,'manual']]){
    const items=Object.entries(entries).filter(([k,v])=>match(k)||match(v.name||v))
    const section=fold(list,title+' · '+items.length)
    section.open=!!q.value||type==='pending'&&!!items.length
    let index=0
    const more=button('显示更多',draw)
    function draw(){
     for(const [k,v] of items.slice(index,index+30)){
      if(type==='manual'){section.append(make('p','',k+' → '+v));continue}
      if(type==='pending'){
       section.append(make('p','',k+'　'+(m.terms[k]||'空')+' → '+v))
       row(section,button('采纳',()=>{m.terms[k]=v;delete m.pending[k];render()}),button('忽略',()=>{delete m.pending[k];render()}))
       continue
      }
      const group=fold(section,k+' → '+v)
      const key='词典>'+k,field=input(group,k,v)
      field.oninput=()=>{m.terms[k]=field.value.trim()}
      row(group,button(m.locks.includes(key)?'解除锁定':'锁定词条',()=>{m.locks=m.locks.includes(key)?m.locks.filter(x=>x!==key):m.locks.concat(key);render()}),button('移除',()=>{delete m.terms[k];m.locks=m.locks.filter(x=>x!==key);render()}))
     }
     index+=30
     if(index<items.length)section.append(more)
     else more.remove()
    }
    draw()
   }
  }
  let debounce
  q.oninput=()=>{clearTimeout(debounce);debounce=setTimeout(()=>{page=0;saveUI('lens',q.value,chat);render()},160)}
  render()
 }
 panel.ontoggle=()=>{if(panel.open&&!loaded)populate().catch(notify)}
}

// Table editor and staged review share the same tree operations. User keys and values are escaped before rendering.
function treeEditor(parent,chat,data,job=null){
 const holder=make('div','mm-editor')
 parent.append(holder)
 holder.toggleAttribute("night",win.dataset.tone==="dark")
 const root=holder.attachShadow({mode:'open'}),$=s=>root.querySelector(s),$$=s=>root.querySelectorAll(s)
 root.innerHTML='<div id="lib"><div class="sticky"><div id="sub"></div><div id="tools"></div></div><div id="body"></div><div id="foot"></div></div><dialog id="modal"></dialog>'
 root.prepend(make('style','',`*{box-sizing:border-box;scrollbar-color:var(--off) var(--paper)}
button,input{appearance:none;background:none;color:inherit;border:0;margin:0;padding:0;font:inherit;line-height:1.45;border-radius:10px;min-width:0}
button,summary{cursor:pointer;touch-action:manipulation;-webkit-tap-highlight-color:transparent}
button:focus-visible,input:focus-visible,summary:focus-visible{outline:2px solid var(--accent);outline-offset:2px}button:active{opacity:.68}
svg.icon{display:block;width:1.26em;height:1.26em;flex:none;stroke:currentColor;stroke-width:1.65;stroke-linecap:round;stroke-linejoin:round;fill:none}
.bar,nav,.row,.quick,summary,.title,.brand,button,.mark{display:flex;align-items:center}
main{padding-top:1em}section,.hero{border-radius:16px;border:1px solid var(--line);background:var(--sheet);padding:.95em 1.04em .46em;margin-bottom:.94em;min-width:0}
.quick{margin:0 0 1em;gap:.5em}.quick button,button.soft,button.strong{justify-content:center;gap:.4em;min-height:2.92em;padding:.47em .75em;background:var(--wash);font-size:.88em;font-weight:500}
.title{gap:.52em;margin:0 0 .35em}h2{font-size:1.1em;margin:0;letter-spacing:.045em;flex:1}small,footer{display:block;font-size:.82em;color:var(--low)}.title small{display:flex;align-items:center;gap:.3em}.title small svg{width:1em;height:1em}button.strong{color:var(--sheet);background:var(--ink)}button.soft{color:var(--accent);background:var(--tint)}
input{background:var(--wash);width:100%;border:1px solid var(--line);padding:.6em .72em}input[type=number]{width:4.3em;text-align:center;appearance:textfield}input::-webkit-inner-spin-button{display:none}
p{margin:.52em 0 1em}footer{text-align:center;margin:1.6em 0 .5em;letter-spacing:.04em}.status{color:var(--accent)}.tip{color:var(--hint)}.quiet{font-size:.9em;color:var(--low)}
dialog{font:inherit;line-height:1.6;max-width:min(24em,86vw);color:var(--ink);background:var(--sheet);border:1px solid var(--line);padding:1.3em;border-radius:18px}dialog::backdrop{background:#070c116e}dialog button{margin-left:auto} [hidden]{display:none!important}
:host{--blue:#315e96;--red:#a63b36;--mark:#f6ddb1}:host([night]){--blue:#a5cbff;--red:#ffaaa5;--mark:#644b27}
header{z-index:8}main:has(#lib:not([hidden])){padding-top:0;max-width:900px}.sticky:has(#sub:empty):has(#tools:empty){display:none}
#lib .version{display:flex;align-items:center;flex-wrap:wrap;gap:.5em;border-top:1px solid var(--line);padding:.8em 0}
#lib .version>span{flex:1 1 9em;min-width:0;overflow-wrap:anywhere}
.version small{display:block;margin-top:.25em}.version .actions{display:flex;gap:.6em;margin-left:auto;padding:0;border:0}
#lib .version .actions button:last-child{color:var(--hint)}
.sticky{position:relative;background:var(--paper);padding:.7em 0;z-index:5}
#sub,.segments{display:flex;gap:4px;padding:4px;border-radius:14px;background:var(--wash);box-shadow:0 0 0 1px var(--line) inset}
#sub button,.segments button{flex:1;justify-content:center;font-size:.9em;padding:.6em 0;line-height:1.35;color:var(--low)}
#sub .sel,.segments .sel{background:var(--sheet);color:var(--ink);font-weight:bold;box-shadow:0 1px 4px #0001}
.strip,.bar2,.fieldhead,.tr,.actions,.find,.tail,.info{display:flex;align-items:center;gap:.45em;min-width:0}
.strip{margin-top:.68em}.strip>*{flex:none}.strip button,.actions button{min-height:2.62em;padding:0 .74em;font-size:.91em;justify-content:center;gap:.35em}
.strip .find{flex:1;background:var(--sheet);border:1px solid var(--line);border-radius:11px;padding-left:.65em;color:var(--low);gap:.38em}
.find input{background:transparent;border:0;font-size:.9em;padding:.61em 0;color:var(--ink)}.find input::placeholder{color:var(--low)}.find button{padding:0 .5em}
.strip .iconbtn,.fieldhead button,.tr>button:not(.branch),.actions .iconbtn{width:2.35em;min-height:2.4em;justify-content:center;padding:0;color:var(--low);flex:none}
button[data-a=more] svg{stroke-width:3.6}.strip button.active,button.on{color:var(--accent)!important;background:var(--tint)}
button:disabled{opacity:.4;cursor:default}.info{justify-content:space-between;flex-wrap:wrap;margin:0 .15em .65em;color:var(--low);font-size:.81em}
.info button{font-weight:600;color:var(--accent);padding:.3em 0}
#lib section{padding:0 1em;margin-bottom:.72em}#lib section.inner{padding:1em}
.tr{gap:.05em}.branch{display:flex;gap:.65em;flex:1;text-align:left;min-height:3em;padding:.65em 0;align-items:center}.branch .lbl{flex:1;min-width:0}.branch .lbl small{margin-top:.23em;font-weight:400;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.branch .tag{background:var(--wash);border-radius:7px;color:var(--low);font-size:.78em;padding:.18em .47em;white-space:nowrap}
.branch>svg,.fieldhead .status svg{width:1.1em;color:var(--low)}.branch[aria-expanded=true]>svg:last-child{transform:rotate(180deg)}
.sym{display:grid;place-items:center;width:2em;height:2em;flex:none;color:var(--accent);background:var(--tint);border-radius:11px}
.level0>.tr .branch{padding:1em 0}.level0>.tr b{font-size:1.06em}.level1>.tr b{font-size:1em}.node:not(.level0)>.tr,.leaf,.child>.new{border-top:1px solid var(--line)}
.child{padding-left:.6em}.level0>.child{padding:0 .1em}.level2 .child{padding-left:.4em}.level2 .branch{color:var(--accent);font-size:.93em}
.leaf{padding:.68em 0 .86em}.fieldhead{font-size:.86em;color:var(--low);margin-bottom:.26em}.fieldhead>span:first-child{flex:1}
.fieldhead button{min-height:2.45em}.value{line-height:1.7;white-space:pre-wrap}.value button{width:100%;display:block;text-align:left;white-space:pre-wrap;border-radius:6px;line-height:1.7}
.new{display:flex;gap:.45em;padding:.62em 0}.new button{font-size:.86em;color:var(--accent);padding:.53em .72em;background:var(--tint);gap:.22em}
#lib .mini{position:relative;isolation:isolate;background:linear-gradient(110deg,var(--top),var(--sky));border-radius:16px;overflow:hidden}.mini .art{width:14em;max-width:68%;height:100%;mask-image:linear-gradient(90deg,transparent 19%,black 75%)}
.mini .branch{min-height:6em}.mini .lbl small{max-width:63%;white-space:normal;line-height:1.65}.mini .branch .lbl b{font-size:1.16em}.mini .tag{display:none}.mini .child{background:var(--sheet)}
textarea,select{font:inherit;display:block;background:var(--wash);color:var(--ink);border-radius:10px;line-height:1.65;resize:vertical;border:1px solid var(--line);width:100%;min-width:0;padding:.68em}
textarea:focus,select:focus{outline:1.5px solid var(--accent)}textarea.raw{min-height:50dvh;font-size:.89em}textarea.inline{resize:none;overflow:hidden}
mark{background:var(--mark);color:var(--ink);border-radius:3px}
#foot{position:sticky;bottom:0;z-index:6;background:var(--paper);padding:0 env(safe-area-inset-right) 0 env(safe-area-inset-left)}
.actions{border-top:1px solid var(--line);padding:.62em 0 calc(.62em + env(safe-area-inset-bottom));gap:.16em}.spacer{flex:1}.actions .strong{margin-left:.26em}.actions .soft{padding-inline:.6em}
#modal{max-height:85dvh;width:min(91vw,29em);padding:1.2em}#modal h2{margin-bottom:.8em}#modal label{display:block;color:var(--low);font-size:.93em;margin:.65em 0}
#modal label input,#modal label textarea,#modal select{color:var(--ink);margin-top:.3em}.choices{display:grid;grid-template-columns:1fr 1fr;gap:.55em}.choices button{margin:0}
#modal .tail{justify-content:flex-end;margin-top:1em}#modal .tail button{margin:0}#modal .title h2{margin:0}#modal pre{white-space:pre-wrap;max-height:46dvh;overflow:auto;font:inherit;font-size:.88em}
#toast{position:fixed;bottom:calc(5em + env(safe-area-inset-bottom));left:50%;transform:translateX(-50%);border-radius:12px;background:var(--ink);color:var(--paper);font-size:.9em;padding:.7em 1.2em;z-index:10;width:max-content;max-width:90vw;box-shadow:0 4px 18px #0002;pointer-events:none}
.danger,.red{color:var(--red)!important}.blue{color:var(--blue)}.tail{justify-content:flex-end;flex-wrap:wrap}.diff{font-size:.95em}.diff small{margin-bottom:.45em}.diff del{color:var(--low);display:block;margin-bottom:.4em}.diff .tail{margin-top:.6em}
#body .title{margin-bottom:.7em}.bar2>*{flex:none}.bar2 b{flex:1;min-width:0}.empty{text-align:center;padding:2em 0;color:var(--low)}
#body .row{flex-wrap:wrap}.slice{margin:.35em 0 .6em}.slice p{font-size:.95em}.slice blockquote{margin:.6em 0 .35em;padding:.36em .9em;border-left:2px solid var(--accent);color:var(--low)}
#lib button:hover:not(:disabled){filter:brightness(.95)}.subtle{color:var(--low);font-size:.9em}
@media(max-width:380px){#lib section{padding-inline:.8em}.branch{gap:.45em}.child{padding-left:.3em}.fieldhead,.tr,.strip{gap:.18em}.tr>button:not(.branch){width:2.1em}.actions button{padding-inline:.55em}.strip .iconbtn{width:2.12em}.strip .find{padding-left:.45em}#sub button{font-size:.85em}}
.find input:focus-visible{outline:none}.find:focus-within{outline:2px solid var(--accent);outline-offset:1px}.find:not(:focus-within):has(input:placeholder-shown) button{display:none}
#lib .mini .lbl small{white-space:pre-line;max-width:75%}.mini .branch>svg:last-child{align-self:flex-start;margin-top:.25em}
#lib .mini .lbl small:first-child{letter-spacing:.1em}.mini .branch{padding:.73em .15em}.branch .lbl{width:0}
#lib .mini .branch{min-height:8em}.mini .art{width:14.5em;max-width:74%;mask-image:linear-gradient(90deg,transparent 16%,black 68%)}
@media(min-width:740px){.mini .art{max-width:40%}.mini .branch>svg:last-child{align-self:center}.sticky{padding-top:1em}}
body{margin:0}dialog .iconbtn{min-height:2em;min-width:2em;justify-content:center}

:host{display:block;overflow-wrap:anywhere;--height:0px;color:var(--ink)}
#sub:empty,#foot:empty{display:none}
#lib .mini:before{content:"";position:absolute;inset:0;z-index:-1;background:var(--land) right bottom/auto 100% no-repeat;mask-image:linear-gradient(90deg,transparent 28%,black 80%)}
.tr>*{min-width:0}.branch .lbl,.value{overflow-wrap:anywhere}.mini .lbl b{display:block;max-width:64%}
.actions,.new{flex-wrap:wrap}#modal{overflow-y:auto}
#lib button.strong,#modal button.strong{background:var(--ink);color:var(--paper)}
`))
 const toast=feedback,title=t=>'<div class="title"><h2>'+esc(t)+'</h2></div>'
const js=JSON.stringify, cp=o=>JSON.parse(js(o)),pretty=o=>js(o,null,2),esc=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&#39;');
const yaml=(o,n=0)=>Object.entries(o).map(([k,v])=>'  '.repeat(n)+js(k)+': '+(obj(v)?'\n'+yaml(v,n+1):js(v))).join('\n');const tok=o=>Math.ceil((yaml(o).match(/[\u3000-\u9fff]/g)||[]).length*1.1+yaml(o).replace(/[\u3000-\u9fff]/g,'').length/3.4);
const obj=x=>x!==null&&typeof x==='object'&&!Array.isArray(x), own=(o,k)=>Object.hasOwn(o,k),same=(a,b)=>js(a)===js(b),prefix=(p,q)=>p.length<=q.length&&p.every((v,i)=>v===q[i]),get=(t,p)=>p.reduce((a,k)=>obj(a)&&own(a,k)?a[k]:undefined,t),last=p=>p.at(-1),up=p=>p.slice(0,-1),path=p=>p.join(' › '),base=(t,p)=>get(t,up(p));
const safe=k=>typeof k==='string'&&k.trim()===k&&k&&!(k in Object.prototype)&&!k.startsWith('__')&&!/[>\n|]/.test(k);
function validate(t,depth=0){if(depth>12)throw Error('表格层级最多 12 层');if(!obj(t))throw Error('表格最外层应为 JSON 对象。');for(const [k,v] of Object.entries(t)){if(!safe(k))throw Error('请检查字段名，不能留空、包含分隔符或首尾空格。');if(obj(v))validate(v,depth+1);else if(typeof v!=='string'||!v.trim())throw Error('字段值请填写非空文本，分组请使用对象。')}}

 const key='editor.'+(job?.id||'main'),saved=loadUI(key,null,chat),st=job?.staged
 const from=(tree,meta)=>({tree,locks:meta.locks.filter(x=>!x.startsWith('词典>')).map(x=>x.split('>')),archive:meta.archive})
 const initial=job?{tree:st.after,locks:[],archive:(st.archived||[]).map(p=>({p}))}:from(data.table,data.meta)
 const outdated=saved?.draft&&!job&&(!same(saved.base,data.table)||!same(saved.meta,data.meta))
 const external=(job?st.locks||[]:data.globalLocks||[]).map(x=>x.split('>'))
 const state={view:job?3:1,sub:view==='manage'?2:0,open:saved?.open||{},q:[saved?.q||''],data:initial,draft:outdated?null:saved?.draft,
 versions:(data?.versions||[]).map(v=>({why:(v.kind==='manual'?'手动调整':'填表')+'前 · #'+v.hi,at:v.at?new Date(v.at).toLocaleString():'历史版本',data:from(v.tree,v.meta),meta:v.meta})),
 trial:job?{orig:st.before,work:saved?.work||cp(initial)}:null}
 let skipTerms=!!saved?.skipTerms
 if(outdated){
  const warn=card(parent,'表格已经变化','保留了旧草稿，可以先导出。清除旧草稿后才能继续编辑。')
  row(warn,button('导出旧草稿',()=>download(saved,'Memoir-Draft')),button('清除旧草稿',async()=>{if(await ask('清除未提交的旧草稿？')){saveUI(key,null,chat);await show()}}))
  return
 }
 function persist(){
  if(state.sub===2&&(!state.draft||saved?.draft))return
  const d=state.draft
  saveUI(key,{draft:d,work:state.trial?.work,skipTerms,base:d?data.table:null,meta:d?data.meta:null,open:state.open,q:state.q[0],trialView,raw,source,editing,inline:editing?$('#inline')?.value:null},chat)
 }
 function switchSub(i){persist();return show(['library','slices','manage'][i])}
 async function write(d){
  await idleChat(chat)
  if(job){
   if(!st.writable)throw Error('试跑范围未衔接当前进度')
   if(!await ask((job.replace?'核对历史填表替换范围？':'写入表格并推进填表进度？')+(skipTerms?'本次不写入词典。':'')))return
   if(!await acceptStage(chat,job.id,job.kind,same(d.tree,st.after)?undefined:d.tree,skipTerms))return
  }else{
   const meta={...data.meta,locks:[...data.meta.locks.filter(x=>x.startsWith('词典>')),...d.locks.map(p=>p.join('>'))],archive:d.archive}
   await writeTree(chat,data,d.tree,meta)
  }
  saveUI(key,job?null:{open:state.open,q:state.q[0],raw},chat)
  if(isCurrent(chat))await show(job?'jobs':view)
 }
 let saving=false
const symbols={时空:'<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M22 12a10 10 0 1 0-20 0a10 10 0 1 0 20 0M16 8l-2.5 5.5L8 16l2.5-5.5z"/></svg>',人物:'<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M14 8a4 4 0 1 1-8 0a4 4 0 1 1 8 0M2 21v-2a6 5 0 0 1 6-5h3a6 5 0 0 1 6 5v2M18 5q5 3 0 6m1 4q3 1 3 5"/></svg>',物品:'<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7l9-5 9 5v10l-9 5-9-5zM3 7l9 5 9-5M12 12v10M8 4l9 5"/></svg>',事项:'<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6h12M9 12h12M9 18h12M3 6l1 1 2-3m-3 8 1 1 2-3m-3 8 1 1 2-3"/></svg>',世界:'<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M2 19L10 4l8 15H2zm13-7 3-5 5 12h-5M7 10l3 2 2-3"/></svg>',剧情追踪:'<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5a2 2 0 1 0-4 0a2 2 0 1 0 4 0M21 19a2 2 0 1 0-4 0a2 2 0 1 0 4 0M7 5h10a3.5 3.5 0 1 1 0 7H7a3.5 3.5 0 1 0 0 7h10"/></svg>'},go=$('#lib'),out=$('#body'),modal=$('#modal');
let raw=false,editing=null,source=null,trialView=0,trialQuery='',prev=[],next=[];
const trial=()=>state.view===3, table=()=>state.view===1&&state.sub===0,current=()=>trial()?state.trial.work:state.draft||state.data;

 raw=!!saved?.raw;trialView=saved?.trialView||0
 if(state.sub===0){source=saved?.source??null;editing=saved?.editing||null}
const B=(a,label,cl='soft',p=[])=>'<button class="'+cl+'" data-a="'+a+'" data-p="'+esc(js(p))+'">'+label+'</button>';
const I=(a,l,i,p=[],cl='')=>'<button class="iconbtn '+cl+'" aria-label="'+l+'" title="'+l+'" data-a="'+a+'" data-p="'+esc(js(p))+'">'+i+'</button>';
function popup(t,html,cb,label='确定'){
 if(modal.open)modal.close();
 modal.innerHTML='<div class="title"><h2>'+esc(t)+'</h2>'+I('close','关闭','<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5l14 14M19 5L5 19"/></svg>')+'</div>'+html+'<small class="danger" id="err"></small>'+(cb?'<div class="tail">'+B('close','取消')+B('ok',label,'strong')+'</div>':'');
 modal.showModal();let ok=$('#modal [data-a=ok]');if(ok)ok.onclick=()=>{try{if(cb()!==false)modal.close()}catch(e){$('#err').textContent=e.message}};
}
function confirmIt(t,what,fn,label='确定'){popup(t,'<p>'+esc(what)+'</p>',fn,label)}
function resetStack(){prev=[];next=[];editing=null;raw=false;source=null}
function setData(d){if(trial()){state.trial.work=d;state.trial.done=false}else state.draft=d;persist()}
function apply(f,txt){const d=cp(current());f(d);validate(d.tree);if(!same(d,current())){prev.push(cp(current()));if(prev.length>60)prev.shift();next=[];setData(d)}editing=null;source=null;paint();if(txt)toast(txt)}
function protect(d,p){return external.concat(d.locks).find(x=>prefix(x,p))}
function unlockable(p){return current().locks.filter(x=>prefix(p,x))}
function relocate(d,p,to){d.locks=d.locks.flatMap(x=>prefix(p,x)?to?[to.concat(x.slice(p.length))]:[]:[x])}
function cpIfObject(v){return obj(v)?cp(v):v}
function changeAt(d,p,v){const o=base(d.tree,p);if(v===undefined){delete o[last(p)];relocate(d,p,null)}else o[last(p)]=v}
function commitInput(){if(editing){const p=editing,x=$('#inline').value.trim();if(!x){toast('请输入内容，移除字段请用删除');return false}if(get(current().tree,p)!==x)apply(d=>changeAt(d,p,x));else editing=null}
 if(source!==null){let t;try{t=JSON.parse(source);validate(t);for(const path of current().locks)if(get(t,path)===undefined)throw Error('请在可视化界面先解锁或移动锁定字段。')}catch(e){toast(e.message);return false}source=null;apply(d=>d.tree=t)}
 return true}
function openAt(p){for(let i=1;i<=p.length;i++)state.open[js(p.slice(0,i))]=true}
const keyQ=()=>trial()?trialQuery:state.q[state.sub]||'',Q=()=>keyQ().trim();
function hi(s){let q=Q();return !q?esc(s):String(s).split(q).map(esc).join('<mark>'+esc(q)+'</mark>')}
function match(k,v){return !Q()||k.includes(Q())||(obj(v)?Object.entries(v).some(([a,b])=>match(a,b)):v.includes(Q()))}
function kids(t,p,edit,all=false){
 const forced=all||p.some(k=>k.includes(Q()));
 let h=Object.entries(t).filter(([k,v])=>forced||match(k,v)).map(([k,v])=>node(k,v,p.concat(k),edit,forced)).join('');
 if(!h&&(!p.length||!Q()))h='<div class="empty">'+(Q()?'未找到相关档案':'这里还没有内容')+'</div>';
 if(edit&&!Q()&&(!trial()||p.length))h+='<div class="new">'+B('group','<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14M12 5v14"/></svg>'+(p.length?'分组':'自定义分类'),'',p)+(p.length?B('field','<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14M12 5v14"/></svg>字段','',p):'')+'</div>';return h
}
function node(k,v,p,edit,all){
 const level=p.length-1,sub=obj(v),top=!level,lock=protect(current(),p),inherited=lock&&!same(lock,p),key=js(p);
 const open=!!Q()||state.open[key]===true,mini=!edit&&top&&k==='时空'&&!open&&v.当前地点;
 const dot=lock||edit&&!trial()?I('lock',inherited?'查看继承锁定':lock?'已锁定':'锁定',lock?'<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 10h14v11H5ZM8 10V7a4 4 0 1 1 8 0v3m-4 5v2"/></svg>':'<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 10h14v11H5ZM8 10V7a4 4 0 1 1 8 0m-4 8v2"/></svg>',p,lock?'on':''):'';
 const buttons=dot+(edit?I('more','更多操作','<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h.1m6.9 0h.1m6.9 0h.1"/></svg>',p):'');
 if(!sub)return '<div class="leaf"><div class="fieldhead"><span>'+hi(k)+'</span>'+buttons+'</div><div class="value">'+(same(editing,p)?'<textarea id="inline" aria-label="编辑字段内容" rows="1" class="inline">'+esc(v)+'</textarea><div class="tail">'+B('cancelInput','取消','soft')+B('doneInput','完成','soft')+'</div>':edit?B('value',hi(v),'',p):hi(v))+'</div></div>';
 const count=Object.keys(v).length;
 const unit=({人物:' 人',物品:' 件',剧情追踪:' 条'})[k]||' 项';
 const snippet=mini?[String(v.当前时间||'').replace('玄武纪元霜降之夜 · ',''),v.天气环境].filter(Boolean).join('\n'):top?Object.keys(v).slice(0,4).join('、'):level===1?(v.基础信息?.身份||v.状态||v.归属||''):'';
 return (top?'<section class="'+(mini?'mini':'')+'">':'<div>')+
 '<div class="node level'+level+'"><div class="tr"><button data-a="fold" class="branch" data-p="'+esc(key)+'" aria-expanded="'+open+'">'+(top&&!mini?'<span class="sym">'+(own(symbols,k)?symbols[k]:'<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M2 7l10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5"/></svg>')+'</span>':'')+
 '<span class="lbl">'+(mini?'<small class="status">时空</small>':'')+'<b>'+hi(mini?v.当前地点:k)+'</b>'+(!open&&snippet?'<small>'+hi(snippet)+'</small>':'')+'</span>'+
 (top?'<span class="tag">'+count+unit+'</span>':'')+'<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6l6-6"/></svg></button>'+buttons+'</div>'+
 (open?'<div class="child">'+(top?'<small>约 '+tok({[k]:v})+' Token</small>':'')+kids(v,p,edit,all)+'</div>':'')+'</div>'+(top?'</section>':'</div>');
}
function diff(a,b,p=[],arr=[]){
 if(same(a,b))return arr;
 if(obj(a)&&obj(b)){for(const k of new Set([...Object.keys(a),...Object.keys(b)]))diff(own(a,k)?a[k]:undefined,own(b,k)?b[k]:undefined,p.concat(k),arr)}
 else arr.push({p,a,b});return arr
}
function diffHTML(a,d,manual){
 const rows=diff(a,d.tree);
 return rows.map(({p,a,b})=>{
 const kind=a===undefined?0:b!==undefined?1:d.archive.some(x=>same(p,x.p))?2:3;
 const val=v=>esc(obj(v)?pretty(v):v);
 return '<section class="inner diff"><small>'+esc(path(p))+'</small><div class="bar2"><b class="'+['status','blue','tip','danger'][kind]+'">'+['＋ 新增','修改','归档','删除'][kind]+'</b></div><div class="value">'+(a!==undefined?'<del>'+val(a)+'</del>':'')+(b!==undefined?val(b):'')+'</div>'+(manual?'<div class="tail">'+(b!==undefined?B('diffEdit','编辑','soft',p):'')+B('revert','撤销本项','soft',p)+'</div>':'')+'</section>'
 }).join('')||'<div class="empty">没有字段变更</div>'
}
function searchBox(ph){return '<label class="find"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M17 10a7 7 0 1 1-14 0a7 7 0 1 1 14 0M15 15l6 6"/></svg><input id="search" type="text" placeholder="'+ph+'" value="'+esc(keyQ())+'" aria-label="'+ph+'">'+I('clear','清除搜索','<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5l14 14M19 5L5 19"/></svg>')+'</label>'}
function sourceHTML(t,edit){return '<section class="inner"><div class="title"><h2>完整表格 JSON</h2><small>'+(edit?'可编辑':'只读')+'</small></div><textarea class="raw" id="source" spellcheck="false" '+(edit?'':'readonly')+'>'+esc(source??pretty(t))+'</textarea></section>'}
function paint(typing=false){
 const edit=trial()?st.writable:!!state.draft,body=$('#body'),tools=$('#tools'),foot=$('#foot');
 $('#sub').innerHTML=trial()?['仅看变更','完整表格','JSON'].map((s,i)=>B('trialView',s,i===trialView?'sel':'',[i])).join(''):'';
 if(!typing)tools.innerHTML='';foot.innerHTML='';if(table()||trial()){
 const d=current(),t=d.tree;
 if(trial()){

 tools.innerHTML='<div class="strip"><b class="spacer">填表试跑 · #'+job.start+'–'+job.end+'</b></div>'
 body.innerHTML='<div class="info"><span>仅确认后写入</span><span>'+diff(state.trial.orig,t).length+' 处变更</span></div>'+(trialView===0?diffHTML(state.trial.orig,d,st.writable):trialView===2?sourceHTML(t,st.writable):kids(t,[],st.writable))
 }else{
 if(!typing)tools.innerHTML='<div class="strip">'+(raw?B('raw','<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 4h18v16H3zM3 9h18M3 14h18M10 9v11"/></svg> 可视化','soft'):searchBox('搜索表格'))+(raw?'<span class="spacer"></span>':I('raw','JSON 源码','<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7l-5 5 5 5m10-10 5 5-5 5M14 4l-4 16"/></svg>'))+(edit?B('review','查看修改','soft'):B('edit','<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 16L17 3Q18 2 19 3L21 5Q22 6 21 7L8 20L3 21ZM15 5L19 9"/></svg>编辑','strong'))+'</div>';
 body.innerHTML='<div class="info"><span>'+(edit?'编辑草稿':'进度 '+(data.until.table<0?'尚未填表':'#'+data.until.table))+' · 约 '+tok(t)+' Token</span>'+(raw?'':Q()?B('clear','清空搜索',''):B('expand',Object.keys(t).every(k=>state.open[js([k])])?'全部收起':'全部展开',''))+'</div>'+(raw?sourceHTML(t,edit):kids(t,[],edit));
 }
 if(edit){foot.innerHTML='<div class="actions">'+I('undo','撤销','<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5L3 10l5 5M4 10h10q7 0 7 7v2"/></svg>')+I('redo','重做','<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M16 5l5 5-5 5M20 10H10q-7 0-7 7v2"/></svg>')+'<span class="spacer"></span>'+B(trial()?'fresh':'discard',trial()?'恢复原结果':'放弃修改','soft')+B('save',trial()?'确认写入':'保存修改','strong')+'</div>';
 for(const [n,arr] of [['undo',prev],['redo',next]])$('#foot [data-a='+n+']').disabled=!arr.length&&editing===null&&source===null}
 }else{
 const d=state.data;
 body.innerHTML=(state.draft?'<section class="inner"><div class="bar2"><b>有未提交的表格草稿</b>'+B('sub','继续编辑','soft',[0])+'</div></section>':'')+
 '<section class="inner">'+title('版本历史')+'<small>保留最近 12 次保存前的快照，回滚后也可再恢复。</small>'+state.versions.map((v,i)=>'<div class="version"><span>'+v.why+'<small>'+esc(v.at)+'</small></span><div class="actions">'+B('compare','查看差异','soft',[i])+B('restore','回滚','soft',[i])+'</div></div>').join('')+(!state.versions.length?'<p class="quiet">第一次保存后将在此生成快照。</p>':'')+'</section>'+
 '<section class="inner">'+title('历史归档')+(d.archive.map((v,i)=>'<div class="row"><span>'+esc(path(v.p))+'</span>'+B('unarchive','恢复','soft',[i])+'</div>').join('')||'<small>归档条目会从常驻表格中移出，仍可在这里恢复。</small>')+'</section>'+
 '<section class="inner">'+title('表格数据')+'<small>导出仅包含已保存表格。导入先进入草稿，保留原有锁定路径。</small><div class="new">'+B('import','导入 JSON')+B('export','导出 JSON')+'</div><input type="file" hidden id="file" accept=".json,application/json"></section>'
 $('#file').onchange=async e=>{try{const f=e.target.files[0];if(!f)return;const tree=JSON.parse(await f.text());validate(tree);state.draft={...cp(state.data),tree};state.q[0]='';raw=false;source=null;editing=null;switchSub(0)}catch(e){toast(e.message)}}
 }
 const inp=$('#search');if(inp&&!typing){
 let composing=false;
 inp.oncompositionstart=()=>{composing=true};
 inp.oncompositionend=()=>{composing=false;inp.oninput()};
 inp.oninput=()=>{
  if(composing)return;
  if(editing){const p=editing,s=$('#inline').value.trim();if(!s){toast('请先完成编辑或取消');return}
   if(get(current().tree,p)!==s){const d=cp(current());prev.push(cp(d));next=[];changeAt(d,p,s);setData(d)}editing=null}
  state.q[state.sub]=inp.value;persist();paint(true);main.scrollTop=0
 }
 }
 if($('#inline')){const el=$('#inline');el.oninput=()=>{el.style.height='auto';el.style.height=el.scrollHeight+3+'px'};el.oninput();el.focus({preventScroll:true});el.setSelectionRange(el.value.length,el.value.length)}
 if($('#source'))$('#source').oninput=e=>{source=e.target.value};
}
function nameCheck(o,k){if(!safe(k))throw Error('请填写有效名称，不使用 > 或 |。');if(own(o,k))throw Error('已存在同名条目。')}
function menu(p){
 const v=get(current().tree,p);popup(last(p),'<p class="quiet">'+esc(path(p))+'</p><div class="choices">'+(obj(v)?B('field','新增字段','soft',p)+B('group','新增分组','soft',p):B('value','修改内容','soft',p))+B('rename','重命名','soft',p)+B('move','移动','soft',p)+B('archive','归档','soft',p)+B('delete','删除','soft danger',p)+'</div>')
}
function editAction(a,p){
 const d=current(),v=get(d.tree,p),name=last(p);
 if(p.length===1&&['时空','人物','物品','事项','世界','剧情追踪'].includes(name)&&['archive','delete','rename','move'].includes(a))return toast('请保留内置分类')
 if(trial()&&a!=='lock'&&a!=='more'&&protect(d,p))return toast('试跑中不能修改锁定字段')
 if(trial()&&a==='archive')return toast('请在记忆库中归档')

 if(a==='value'){editing=p;paint();$('#inline')?.scrollIntoView({block:'center'});return}
 if(a==='more')return menu(p);
 if(a==='lock'){
 const l=protect(d,p);if(trial()||!state.draft||external.includes(l)||l&&!same(p,l))return popup('锁定来源','<p>'+esc(path(l))+'</p><small>已锁定的档案仍可手动修改。全局锁请前往设置修改，试跑不可改锁。</small>');
 return apply(x=>{x.locks=l?x.locks.filter(y=>!same(y,p)):x.locks.concat([p])},l?'已解除锁定':'已锁定，保存后生效')
 }
 if(['field','group','rename'].includes(a)){
 const isField=a==='field',rename=a==='rename',aName=rename?'重命名':isField?'新增字段':p.length?'新增分组':'新增自定义分类';
 popup(aName,'<small>'+esc(path(rename?up(p):p))+'</small><label>名称<input id="newkey" value="'+(rename?esc(name):'')+'"></label>'+(isField?'<label>内容<textarea id="newval"></textarea></label>':name==='人物'&&!rename?'<label>人物模板<select id="tmpl"><option>空白档案</option><option>常用分组</option></select></label>':''),()=>{
 const k=$('#newkey').value.trim(),s=$('#newval')?.value.trim(),tpl=$('#tmpl')?.selectedIndex;
 if(rename&&k===name)return;if(isField&&!s)throw Error('请填写内容。');
 nameCheck(rename?base(d.tree,p):v,k);const q=(rename?up(p):p).concat(k);openAt(q);state.q[0]='';
 apply(x=>{if(rename){const par=base(x.tree,p);const pairs=Object.entries(par);for(const t in par)delete par[t];for(const [key,val] of pairs)par[key===name?k:key]=val;relocate(x,p,q)}
 else get(x.tree,p)[k]=isField?s:tpl?{基础信息:{},性格:{},当前状态:{},人际关系:{}}:{}},'草稿已更新')},'完成');return
 }
 if(a==='move'){
 const opts=[];function visit(t,l){if(prefix(p,l))return;if(!same(l,up(p))&&(l.length||obj(v)))opts.push(l);for(const [k,w] of Object.entries(t))if(obj(w))visit(w,l.concat(k))}visit(d.tree,[]);
 if(!opts.length)return toast('没有可用的目标分组');
 popup('移动「'+name+'」','<label>目标分组<select id="dest">'+opts.map(l=>'<option>'+esc(path(l)||'顶层')+'</option>').join('')+'</select></label>',()=>{const l=opts[$('#dest').selectedIndex];nameCheck(get(d.tree,l),name);openAt(l);apply(x=>{get(x.tree,l)[name]=v;delete base(x.tree,p)[name];relocate(x,p,l.concat(name))},'已移动到目标分组')},'移动');return
 }
 if(a==='archive'||a==='delete'){const keep=a==='archive';return confirmIt(keep?'归档条目':'删除条目',path(p)+(keep?' 将移至历史归档，保存后可恢复。':' 及下级内容将从草稿中删除。'),()=>apply(x=>{if(keep)x.archive.push({p,v,locks:unlockable(p)});changeAt(x,p,undefined)},'已更新草稿'),keep?'归档':'删除')}
}
function applyAction(a,p){
 if(a==='close'){modal.close();return}if(a==='ok')return;
 if(modal.open)modal.close();
 if(a==='discard' || a==='fresh'){const trialNow=trial();return confirmIt(trialNow?'恢复试跑结果':'放弃修改',trialNow?'恢复本批试跑变更，清除本次试跑编辑。':'将丢弃当前常驻表格草稿，恢复到上次保存的状态。',()=>{if(trialNow){state.trial.work=cp(initial);trialView=0}else state.draft=null;resetStack();persist();paint();toast('已恢复')},trialNow?'恢复':'放弃修改')}
 if(a==='cancelInput'){editing=null;paint();return}
 if(!commitInput())return;
 if(a==='doneInput'){paint();return}
 if(a==='sub')return switchSub(p[0]);
 if(a==='trialView'){trialView=p[0];paint();main.scrollTop=0;return}
 if(a==='clear'){state.q[state.sub]='';paint();persist();return}
 if(a==='edit'){state.draft=cp(state.data);persist();paint();return toast('点字段内容修改，点更多管理条目')}
 if(a==='raw'){raw=!raw;paint();main.scrollTop=0;return}
 if(a==='expand'){const t=current().tree,expand=!Object.keys(t).every(k=>state.open[js([k])]);state.open={};function walker(t,p){for(let [k,v] of Object.entries(t))if(obj(v)){const q=p.concat(k);state.open[js(q)]=true;walker(v,q)}}if(expand)walker(t,[]);state.q[0]='';paint();persist();return}
 if(a==='fold'){if(!trial()&&Q())return toast('清空搜索后可折叠');state.open[js(p)]=!state.open[js(p)];persist();paint();return}
 if(a==='undo'||a==='redo'){const take=a==='undo'?prev:next,give=a==='undo'?next:prev;if(!take.length)return;give.push(cp(current()));setData(take.pop());paint();return}
 if(a==='review'){return popup('草稿变更',diffHTML(state.data.tree,current(),false)+'<p class="quiet">锁定 '+current().locks.length+' 项 · 归档 '+current().archive.length+' 项</p>')}

 if(a==='save'){
  if(saving)return
  saving=true
  write(cp(current())).catch(notify).finally(()=>saving=false)
  return
 }
 if(a==='revert'){let old=get(state.trial.orig,p);return apply(d=>{changeAt(d,p,cpIfObject(old));d.archive=d.archive.filter(r=>!same(r.p,p))},'已撤销这一项')}
 if(a==='diffEdit'){
 const v=get(current().tree,p);
 if(obj(v)){openAt(p);trialView=1;paint();const b=[...$$('.branch')].find(x=>x.dataset.p===js(p));b?.scrollIntoView({block:'center'});return}
 return popup('编辑变更','<small>'+esc(path(p))+'</small><textarea id="newval" rows="5">'+esc(v)+'</textarea>',()=>{const s=$('#newval').value.trim();if(!s)throw Error('请输入内容');apply(d=>changeAt(d,p,s))},'完成')
 }
 if(a==='compare'){const entry=state.versions[p[0]],before=entry.data;const extras=diff(entry.meta.terms,data.meta.terms).length;return popup('历史版本 → 当前表格',diffHTML(before.tree,state.data,false)+'<small>锁定 '+before.locks.length+' → '+state.data.locks.length+' 项 · 归档 '+before.archive.length+' → '+state.data.archive.length+' 项 · 词典变化 '+extras+' 项</small>')}
 if(a==='export'){const a=document.createElement('a'),url=URL.createObjectURL(new Blob([pretty(state.data.tree)],{type:'application/json'}));a.href=url;a.download='拾忆_常驻表格.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),3000);return}
 if(['restore','unarchive','import'].includes(a)&&state.draft)return toast('请先保存或放弃常驻表格草稿')
 if(a==='import')return $('#file').click()

 if(a==='restore'){
  const index=p[0]
  return confirmIt('回滚表格','同步恢复此版本的词典、锁定与归档，保留当前进度。',()=>{
   idleChat(chat).then(()=>rpc('restoreTable',{chat,index,revision:data.revision,previous:data.table})).then(()=>finishLibrary(chat)).catch(notify)
  },'回滚')
 }
 if(a==='unarchive'){
  const d=cp(state.data),item=d.archive[p[0]],o=base(d.tree,item.p)
  if(!obj(o))return toast('原分组已移除，请先恢复上级')
  if(own(o,last(item.p)))return toast('原位置有同名条目，请先重命名')
  o[last(item.p)]=item.v;d.locks.push(...item.locks);d.archive.splice(p[0],1)
  state.draft=d;raw=false;state.q[0]="";openAt(item.p);switchSub(0);return
 }
 editAction(a,p);
}

 root.addEventListener('click',e=>{
  const b=e.target.closest('[data-a]')
  if(!b||saving)return
  try{applyAction(b.dataset.a,JSON.parse(b.dataset.p||'[]'));persist()}catch(err){toast(err.message)}
 })
 root.addEventListener('input',e=>{if(['inline','source'].includes(e.target.id))persist()})
 paint()
 if(editing&&$('#inline')&&saved.inline!=null){$('#inline').value=saved.inline;$('#inline').oninput()}
 if(job){
  const changes=diff(st.previousTerms||{},st.terms||{})
  const terms=fold(parent,'语义词典 · '+changes.length+' 处变化','词典仅用于检索，不写入正文宏。冲突词条将留待确认。')
  for(const {p,a,b} of changes)terms.append(make('p','',p[0]+'　'+(a||'新增')+' → '+(b||'归档')))
  if(Object.keys(st.pending||{}).length)terms.append(make('pre','',fmt(st.pending)))
  switchRow(terms,'本次跳过词典更新',skipTerms).onToggle=v=>{skipTerms=v;persist()}
 }
}

install()

async function rulesPanel(epoch){
 let scope=''
 try{scope=identity().scope}catch{}
 const draft=ruleDrafts.get(scope)?.draft||await rpc('rules',{scope})
 if(epoch!==pageId)return
 if(!draft.supportsSummary)throw Error('请先更新拾忆后端并重启酒馆，以保存摘要设置')
 const stages=[['table','填表'],['small','小总结'],['query','召回查询'],['output','模型返回']]
 const sources=[['ai','AI 消息'],['user','用户消息']]
 draft.presets??=[]
 draft.bindings??={}
 draft.localBindings??={}
 const saved=ruleDrafts.get(scope)?.saved||structuredClone(draft)
 let saving=false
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
   nameArea.append(button('删除预设',async()=>{
    if([draft.bindings,draft.localBindings].some(x=>Object.values(x).includes(p.id)))throw Error('请先在任务分配中解除该预设')
    if(!await ask('确定删除预设「'+p.name+'」？'))return
    await persist(next=>{next.presets=next.presets.filter(x=>x.id!==p.id)},'预设已删除',()=>{
     draft.presets.splice(draft.presets.indexOf(p),1)
     refresh(scope?'local':'global')
    })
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
   const value=selected[key]??draft.bindings[key]??(key==='rawOpening')
   const sw=switchRow(parent,label,value)
   sw.onToggle=next=>{
    selected[key]=next
    if(key!=='rawOpening')stage.value=key.split(':').at(-1)
    preview.value='actual'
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
  function saveGroup(parent,title,keys){
   parent.append(button('保存'+title,()=>persist(next=>{
    const dest=local?next.localBindings:next.bindings
    for(const key of keys){
     if(Object.hasOwn(selected,key))dest[key]=selected[key]
     else delete dest[key]
     if((key.startsWith('user:')||stages.some(([k])=>k===key))&&draft.presets.some(p=>p.id===dest[key])&&!saved.presets.some(p=>p.id===dest[key]))throw Error('请先保存新建的正则预设')
    }
   },title+'已保存')))
  }
  if(draft.supportsOpening){
   flag(bindList,'rawOpening','第 0 楼跳过正则清洗')
   bindList.append(make('p','','填表和小总结保留开场白原文。消息来源设置仍然生效。'))
   saveGroup(bindList,'开场白设置',['rawOpening'])
  }
  for(const [key,title] of stages){
   if(key==='output'){choose(bindList,key,title,options,'legacy');saveGroup(bindList,title+'分配',[key]);continue}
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
   saveGroup(box,title+'分配',[key,'user:'+key,'omit:'+key,'system:'+key,'comment:'+key,...(key==='query'?['userCount','aiCount','summaryRegex','bodyFallback']:[])])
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
 function changed(){ruleDrafts.set(scope,{draft,saved,id:group.value});status.textContent='有未保存的改动';schedule()}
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
   line.append(up,down,button('删除',async()=>{
    if(!await ask('从草稿删除「'+r.name+'」？'))return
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
   const root=String(imported.name||f.name.replace(/\.json$/i,'')).trim().slice(0,50)||'导入预设'
   let name=root
   for(let i=2;draft.presets.some(p=>p.name.trim()===name);i++)name=root.slice(0,44)+' ('+i+')'
   const preset={id:newKey(),name,userOnly:!!imported.userOnly,rules:imported.rules.map(r=>({...r,stages:stages.map(x=>x[0])}))}
   await rpc('testRules',{global:[],local:[],presets:[preset],stage:'small',speaker:'ai',text:''})
   if(epoch!==pageId)return
   if(draft.presets.length>=50)throw Error('最多保存 50 套预设')
   draft.presets.push(preset)
   preview.value='edited';refresh(preset.id);changed()
   status.textContent='已导入「'+name+'」，请检查并保存预设'
  }catch(e){status.textContent=e.message}
  finally{picker.value=''}
 }
 editor.append(button('＋ 添加规则',()=>add(),true))
 const examples=fold(editor,'使用示例规则')
 row(examples,button('＋ 排除状态栏示例',()=>add({name:'排除状态栏',mode:'remove',pattern:'<status>[\\s\\S]*?</status>'})),button('＋ 保留正文示例',()=>add({name:'保留正文',mode:'extract',pattern:'<正文>([\\s\\S]*?)</正文>'})))
 function savePreset(){
  const p=activePreset(),key=group.value
  return persist(next=>{
   if(!p){next[key]=draft[key];return}
   const i=next.presets.findIndex(x=>x.id===key)
   if(i<0)next.presets.push(p)
   else next.presets[i]=p
  },p?'预设已保存':'规则已保存')
 }
 intro.append(picker)
 row(intro,button('导入预设',()=>picker.click()),button('导出预设',()=>{
  const p=activePreset()
  download({format:'memoir-rules-1',name:p?.name,userOnly:p?.userOnly,rules:current()},'Memoir-Rules')
 }))
 intro.append(button('保存当前预设',savePreset,true))
 editor.append(list,button('保存清洗规则',savePreset,true))
 sample.oninput=schedule;stage.onchange=speaker.onchange=test
 row(lab,button('试跑草稿',test),button('读取所选来源最近一楼',()=>{
  const m=messages().filter(x=>sourceOf(x)===speaker.value&&!x.is_system).at(-1)
  if(!m)throw Error('没有对应的聊天消息')
  sample.value=m.mes;return test()
 }))
 lab.append(report,result,trace)
 const footer=make('div','rules-footer')
 async function persist(change,label,after){
  if(saving)throw Error('正在保存，请稍候')
  const next=structuredClone(saved)
  change(next)
  const snapshot=structuredClone(next)
  saving=true
  try{
   const response=await rpc('saveRules',{scope,...snapshot})
   Object.assign(saved,snapshot,{rulesVersion:response.rulesVersion})
   draft.rulesVersion=response.rulesVersion
   after?.()
   const comparable=d=>fmt([d.global,d.local,[...d.presets].sort((a,b)=>a.id.localeCompare(b.id)),...[d.bindings,d.localBindings].map(v=>Object.entries(v).sort())])
   const pending=comparable(draft)!==comparable(saved)
   if(!pending)ruleDrafts.delete(scope)
   else ruleDrafts.set(scope,{draft,saved,id:group.value})
   status.textContent=label+(pending?' · 还有未保存的改动':'')
   globalThis.toastr?.success(label,'拾忆')
  }catch(e){status.textContent=e.message;throw e}
  finally{saving=false}
 }
 footer.append(status,button('放弃修改',async()=>{if(!ruleDrafts.has(scope)||await ask('放弃未保存的规则？')){ruleDrafts.delete(scope);return show('rules')}}));main.append(footer)
 if(ruleDrafts.has(scope))status.textContent='有未保存的改动'
 refresh(ruleDrafts.get(scope)?.id);await test()
}
// The settings editor is kept in memory only. Credentials never enter extension settings or storage.
let settingsDraft,settingsJump
function secondary(parent,items,current){
 const bar=make('div','mm-sub')
 for(const [k,label] of items)bar.append(button(label,()=>show(k),k===current))
 parent.append(bar)
}
function resetOptions(el,options,value){
 el.replaceChildren(...options.map(([k,n])=>new Option(n,k)))
 el.value=value??''
 if(el.selectedIndex<0)el.selectedIndex=0
}
const newKey=()=> 'p'+Date.now().toString(36)+Math.random().toString(36).slice(2,8)
const presetOptions=(c,k)=>c.profiles.filter(p=>(k==='embedding')===(p.kind==='embed')).map(p=>[p.id,p.name+' · '+(p.kind==='st'?'酒馆':p.model)])
const planOptions=(plans,k)=>[...plans.builtins,...plans.custom].filter(p=>p.task===k).map(p=>[p.id,p.name])
// A preset can only use saved credentials. Never forward an in-progress site form.
const modelRequests=new WeakMap()
function presetModels(site,protocol){
 const kind=protocol==='embed'?'openai':protocol
 let pending=modelRequests.get(site)
 if(!pending){pending=new Map();modelRequests.set(site,pending)}
 if(!pending.has(kind)){
  const request=rpc('models',{site:{id:site.id,url:site.url,kind}})
   .then(({models})=>{
    if(!Array.isArray(models)||!models.length)throw Error('没有可用模型')
    return models
   }).finally(()=>pending.delete(kind))
  pending.set(kind,request)
 }
 return pending.get(kind)
}
async function saveFavorite(site,id,add){
 // Alpha 10 stores stars on the site. Merge into its current saved copy only.
 const {config}=await rpc('config')
 const item=config.sites.find(s=>s.id===site.id)
 if(!item||item.url!==site.url||item.kind!==site.kind)throw Error('站点已变更，请重新进入设置')
 const favorites=new Set(item.favorites)
 if(add)favorites.add(id)
 else favorites.delete(id)
 item.favorites=[...favorites]
 await rpc('save',{section:'sites',siteMode:true,item})
 return item.favorites
}
async function sitePanel(c,admin,scopes,epoch){
 const plans=await rpc('promptPlans')
 if(epoch!==pageId)return
 const current=ctx().getCurrentChatId()?identity():{}
 const target=current.chat||'_'
 if(!settingsDraft||settingsDraft.target!==target)settingsDraft={target,c,scopes,screen:loadUI('settingsScreen','sites')}
 else if(!settingsDraft.dirty&&!settingsDraft.busy)Object.assign(settingsDraft,{c,scopes})
 if(settingsJump){settingsDraft.screen=settingsJump;settingsJump=null}
 const draft=settingsDraft
 const savedSites=new Map(c.sites.map(s=>[s.id,{...s}]))
 draft.saved??=new Set([...c.sites,...c.profiles].map(x=>x.id))
 c=draft.c;scopes=draft.scopes
 const bar=make('div','mm-sub'),box=make('div'),footer=make('div','rules-footer'),status=make('p','','全局设置')
 main.append(bar,box,footer)
 const groups=[['llm','LLM'],['embedding','向量']]
 const forPurpose=purpose=>[...savedSites.values()].filter(s=>(s.purpose||'llm')===purpose)
 const embedProtocol=[['embed','OpenAI 兼容 Embedding']]
 const protocols=[['openai','OpenAI 兼容'],['gemini','Gemini 原生'],['anthropic','Anthropic 原生']]
 const stProfiles=ctx().extensionSettings?.connectionManager?.profiles||[]
 let flush=()=>{}
 draft.changes??=new Set()
 function dirty(id=draft.screen){draft.changes.add(id);draft.dirty=true;status.textContent='草稿未保存'}
 function field(box,label,obj,key,type='text',opts=[],module){
  const el=input(box,label,obj[key]??'',type,opts)
  el.addEventListener('input',()=>{obj[key]=el.value;dirty(module||obj.id||draft.screen)})
  return el
 }
 function pickSite(s,root){
  const header=make('summary','',s.name||'新站点')
  const el=make('details');el.append(header);root.append(el)
  el.open=draft.open===s.id
  const name=field(el,'站点名称',s,'name')
  name.oninput=()=>{header.textContent=name.value||'新站点'}
  const kind=field(el,'默认协议',s,'kind','select',s.purpose==='embedding'?[['openai','OpenAI 兼容 Embedding']]:protocols)
  const url=field(el,'API 根地址（含版本路径）',s,'url')
  url.placeholder='https://example.com/v1'
  const key=field(el,s.hasKey?'密钥 · 留空沿用，输入 - 清除':'密钥',s,'key','password')
  const detail=fold(el,'自定义请求头','可选 JSON 对象。留空沿用，输入 - 清除。鉴权请使用密钥栏。')
  const headers=field(detail,'请求头（不回显已保存内容）',s,'headers','area')
  for(const x of [kind,url,key,headers])x.addEventListener('input',()=>{s.models=[]})
  row(el,button('保存站点',()=>save('sites',s),true))
  const refs=c.profiles.filter(p=>p.siteId===s.id)
  el.append(make('p','','关联预设 · '+(refs.map(p=>p.name).join('、')||'暂无')))
  row(el,button('复制站点',()=>{const copy={...s,id:newKey(),name:s.name+' 副本',key:'',headers:'',hasKey:false,hasHeaders:false,models:[],favorites:[]};c.sites.push(copy);draft.open=copy.id;dirty(copy.id);draw('sites')}),button('删除站点',async()=>{
   if(refs.length)throw Error('请先调整关联预设')
   if(await ask('确认删除站点？'))await save('sites',s,true)
  }))
 }
 function sites(){
  for(const [purpose,label] of groups){
   const root=card(box,label+' 站点',purpose==='llm'?'用于填表和小总结。复制站点时不复制密钥。':'仅用于向量化和语义检索，支持 OpenAI 兼容 Embedding。')
   if(!admin){root.append(make('p','','仅管理员可管理外部站点。'));continue}
   const items=c.sites.filter(s=>(s.purpose||'llm')===purpose)
   root.append(button('＋ 新建'+label+'站点',()=>{
    const s={id:newKey(),name:label+'站点 '+(items.length+1),purpose,kind:'openai',url:''}
    c.sites.unshift(s);draft.open=s.id;dirty(s.id);draw('sites')
   },true))
   for(const s of items)pickSite(s,root)
  }
 }
 function createPreset(purpose,label){
  const sites=forPurpose(purpose),vector=purpose==='embedding'
  const site=sites.length===1?sites[0]:null
  if(vector&&!sites.length)throw Error('请先在「站点」保存一个向量站点')
  const p={id:newKey(),name:label+'预设 '+(c.profiles.filter(x=>(x.kind==='embed')===vector).length+1),model:'',siteId:site?.id,kind:vector?'embed':site?.kind||(sites.length?'':'st'),followProtocol:!vector&&!!site}
  c.profiles.unshift(p);draft.open=p.id;dirty(p.id);draw('profiles')
 }
 function presets(){
  const lists=new Map()
  function modelPicker(sub,p,selected,el){
   const model=field(sub,'模型 ID',p,'model')
   model.placeholder='从列表选择或手动输入'
   const protocol=p.followProtocol&&p.kind!=='embed'?selected.kind:p.kind
   const standard=(protocol==='embed'?'openai':protocol)===selected.kind
   let models=[]
   const pull=button('拉取模型',load),hint=make('p'),picker=make('div','mm-model-panel')
   hint.setAttribute('role','status')
   picker.hidden=true
   row(sub,pull)
   sub.append(hint,picker)
   const q=input(picker,'搜索模型','','search')
   const list=make('div','mm-models');picker.append(list)
   const live=()=>epoch===pageId&&sub.contains(picker)&&el.isConnected
   async function star(id,add){
    if(draft.busy)throw Error('正在保存，请稍候')
    draft.busy=true
    try{
     const favorites=await saveFavorite(selected,id,add)
     selected.favorites=favorites
     const local=c.sites.find(s=>s.id===selected.id)
     if(local)local.favorites=favorites
     for(const refresh of lists.values())refresh()
    }finally{draft.busy=false}
   }
   function filter(){
    list.replaceChildren()
    const fav=new Set(selected.favorites)
    const rank=x=>fav.has(x)?0:p.kind==='embed'&&/embed|bge|e5-/i.test(x)?1:2
    const text=q.value.trim().toLowerCase()
    const rows=models.filter(id=>id.toLowerCase().includes(text)).sort((a,b)=>rank(a)-rank(b))
    let shown=0
    function more(){
     for(const id of rows.slice(shown,shown+60)){
      const marked=fav.has(id)
      const toggle=button(marked?'★':'☆',()=>star(id,!marked))
      toggle.setAttribute('aria-label',(marked?'取消收藏 ':'收藏 ')+id)
      const pick=button(id,()=>{model.value=p.model=id;dirty(p.id);picker.hidden=true;hint.textContent=''})
      pick.setAttribute('aria-pressed',String(p.model===id))
      row(list,toggle,pick)
      shown++
     }
     if(shown<rows.length){
      const next=button('显示更多',()=>{next.remove();more()})
      list.append(next)
     }
    }
    more()
    if(!rows.length)list.append(make('p','','没有匹配的模型，可手填 ID。'))
    list.scrollTop=0
   }
   q.oninput=e=>{e.stopPropagation();filter()}
   lists.set(p.id,()=>{if(!picker.hidden)filter()})
   async function load(){
    if(!live())return
    pull.textContent='正在拉取…'
    hint.textContent='正在拉取模型…'
    try{
     const result=await presetModels(selected,protocol)
     if(!live())return
     models=result
     if(standard){
      selected.models=models
      const local=c.sites.find(s=>s.id===selected.id)
      if(local&&!draft.changes.has(local.id))local.models=models
     }
     hint.textContent='已拉取 '+models.length+' 个模型'
     q.value=''
     picker.hidden=false
     filter()
    }catch(e){
     if(live())hint.textContent=e.message+'。'+(picker.hidden?'':'已保留原列表。')+'可重试或手填模型 ID。'
    }finally{pull.textContent='拉取模型'}
   }
  }
  for(const [purpose,label] of groups){
   const vector=purpose==='embedding',sites=forPurpose(purpose)
   const root=card(box,label+' 模型预设',vector?'先保存向量站点，选择 Embedding 模型。维度可留空。':'点「拉取模型」查看列表，或手填模型 ID。测试已保存的预设可能计费。')
   root.append(button('＋ 新建'+label+'预设',()=>createPreset(purpose,label),true))
   for(const p of c.profiles.filter(x=>(x.kind==='embed')===vector))presetEditor(root,p,sites,vector)
  }
  function presetEditor(root,p,sites,vector){
   const el=make('details'),summary=make('summary','',p.name)
   el.append(summary);el.open=p.id===draft.open;root.append(el)
   const name=field(el,'预设名称',p,'name')
   name.oninput=()=>{summary.textContent=name.value}
   const choices=[...(vector?[]:[['','酒馆连接配置']]),...sites.map(s=>[s.id,s.name])]
   const waiting=!p.kind||vector&&!p.siteId
   if(waiting)choices.unshift(['-','请选择站点'])
   const site=input(el,'站点',waiting?'-':p.kind==='st'?'':p.siteId,'select',choices)
   if(waiting)site.options[0].disabled=true
   const sub=make('div');el.append(sub)
   let params=()=>{}

   function render(){
    sub.replaceChildren()
    lists.delete(p.id)
    if(!p.kind||site.value==='-')return
    const selected=savedSites.get(site.value)
    if(site.selectedIndex<0){sub.append(make('p','','站点不存在，请重新选择。'));return}
    if(!selected){
     p.kind='st';delete p.siteId
     const which=field(sub,'酒馆连接',p,'model','select',stProfiles.map(x=>[x.id,x.name+(x.model?' · '+x.model:'')]))
     if(!p.model&&stProfiles.length){which.selectedIndex=0;p.model=which.value}
     if(!which.value)sub.append(make('p','','请先在酒馆连接管理器中保存或选择有效连接。'))
    }else{
     p.siteId=selected.id
     const kind=input(sub,'模型协议',p.kind==='embed'?'embed':p.followProtocol?'follow':p.kind,'select',vector?embedProtocol:[['follow','跟随站点 · '+selected.kind],...protocols])
     kind.onchange=()=>{
      try{params()}catch(e){kind.value=p.kind==='embed'?'embed':p.followProtocol?'follow':p.kind;notify(e);return}
      p.followProtocol=kind.value==='follow'
      p.kind=p.followProtocol?selected.kind:kind.value;dirty(p.id);render()
     }
     modelPicker(sub,p,selected,el)
    }
    if(p.kind==='embed'){
     const read=numberFields(sub,p,[['dimensions','向量维度',1,null,'模型默认'],['batch','每批切片',1,32,'默认 8']])
     field(sub,'查询前缀',p,'queryPrefix');field(sub,'文档前缀',p,'docPrefix')
     params=()=>{delete p.batch;delete p.dimensions;Object.assign(p,read())}
    }else{
     const gen=generationSettings(sub,p);gen.update(p.kind==='st')
     const extra=fold(sub,'高级参数','部分协议不支持惩罚参数。自定义请求体不应包含密钥。')
     const read=numberFields(extra,p,[['frequencyPenalty','频率惩罚',-2,2,'留空不传',true],['presencePenalty','存在惩罚',-2,2,'留空不传',true],...(p.kind==='st'?[]:[['retryDelay','重试间隔（秒）',0,3600,'自动',true]])])
     const body=p.kind==='st'?null:input(extra,'自定义请求体 · JSON',p.body?fmt(p.body):'','area')
     params=()=>{
      const values={...gen.read(),...read()}
      for(const k of ['max','temperature','topK','topP','frequencyPenalty','presencePenalty','retryDelay','retries','body'])delete p[k]
      if(body?.value.trim())p.body=parseJSON(body.value)
      Object.assign(p,values)
     }
    }
    sub.oninput=()=>{dirty(p.id);try{params()}catch{}}
    for(const sw of sub.querySelectorAll('button.mm-switch'))sw.addEventListener('click',()=>{dirty(p.id);params()})
   }
   site.onchange=()=>{
    try{params()}catch(e){site.value=p.siteId||'';notify(e);return}
    p.kind=vector?'embed':savedSites.get(site.value)?.kind||'st'
    p.followProtocol=!vector&&p.kind!=='st';p.model='';dirty(p.id);render()
   }
   render()
   const test=make('p')
   row(el,button('保存预设',()=>{if(!p.kind||site.selectedIndex<0||site.value==='-')throw Error('请先选择站点');params();return save('profiles',p)},true),button('测试已保存预设',async()=>{
    const saved=(await rpc('config')).config.profiles.find(x=>x.id===p.id)
    if(!saved)throw Error('请先保存预设')
    test.textContent='正在测试…'
    try{
     if(saved.kind==='st'){
      const sequence=connectionMessages(plans)
      const out=await generateReply({profile:saved.model,messages:sequence,max:128,stream:false})
      test.textContent=out.output.slice(0,160)
     }else test.textContent=await testProfile(p.id)
    }catch(e){test.textContent=e.message;throw e}
   }));row(el,button('复制',()=>{params();const copy={...p,id:newKey(),name:p.name+' 副本'};c.profiles.unshift(copy);draft.open=copy.id;dirty(copy.id);draw('profiles')}),button('删除',async()=>{
    if([c,...scopes].some(x=>Object.values(x.assign||{}).includes(p.id)))throw Error('请先解除任务绑定')
    if(await ask('删除预设？'))await save('profiles',p,true)
   }))
   el.append(test)
  }
 }
 function bindings(){
  const root=card(box,'任务绑定','全局默认 → 角色卡或群聊 → 当前聊天。模型预设与提示词可以独立设置，正则在「方案」页单独分配。')
  const scope=input(root,'应用范围',draft.scope||'global','select',[['global','全局默认'],...(current.chat?[['card','本角色卡或群聊'],['chat','当前聊天']]:[])])
  scope.onchange=()=>{draft.scope=scope.value;draw('bind')}
  const level=scope.value,inherit=level!=='global'
  const parent=effective(c,level==='chat'?scopes.slice(0,1):[])
  const values=inherit?scopes[level==='card'?0:1]:c
  for(const k of ['assign','period','delay','plans'])values[k]??={}
  for(const k of [...kinds,'embedding']){
   const module='bind:'+level+':'+k
   const saveOne=button('保存'+names[k]+'绑定',()=>save('bind',null,false,module))
   const name=c.profiles.find(p=>p.id===parent.assign[k])?.name||'停用'
   const choices=[...(inherit?[['','跟随上级 · '+name]]:[]),[inherit?'off':'','停用'],...presetOptions(c,k)]
   const el=input(root,names[k],values.assign[k]===null?'off':values.assign[k],'select',choices)
   el.onchange=()=>{values.assign[k]=el.value==='off'?null:el.value;dirty(module);if(!inherit)delete c.overrides[k]}
   if(k==='embedding'){root.append(saveOne);continue}
   if(inherit){
    field(root,'提示词方案',values.plans,k,'select',[['','跟随上级'],...planOptions(plans,k)],module)
    for(const [f,label] of [['period','周期（楼）'],['delay','顺延（楼）']]){
     const n=input(root,label,values[f][k],'number')
     n.min=f==='delay'?0:1;n.placeholder='跟随上级 · '+parent[f][k]
     n.oninput=()=>{values[f][k]=n.value===''?'':Number(n.value);dirty(module)}
    }
   }else{
    const d=fold(root,names[k]+' · 补充提示词')
    field(d,'追加内容',c.extra,k,'area',[],module)
    if(Object.keys(c.overrides?.[k]||{}).length)d.append(button('清除旧任务参数覆盖',()=>{delete c.overrides[k];dirty(module);draw('bind')}))
   }
   root.append(saveOne)
  }
 }
 function advanced(){
  entrySettings(box)
  const root=card(box,'检索与保护','在这里设置评分参数、全局词典和表格保护字段。')
  const locks=input(root,'锁定路径 · 每行一条',c.locks.join('\n'),'area')
  locks.oninput=()=>{c.locks=locks.value.split('\n').filter(Boolean);dirty('more:locks')}
  root.append(button('保存锁定路径',()=>save('more',null,false,'more:locks')))
  field(root,'词典',c,'dict','area',[],'more:dict')
  root.append(button('保存词典',()=>save('more',null,false,'more:dict')))
  const controls=scoreEditor(root,c.options,draft.optionsText,value=>{draft.optionsText=value;dirty('more:options')})
  root.append(button('保存评分参数',()=>{controls.read();return save('more',null,false,'more:options')}))
  root.append(button('重置当前聊天界面状态',async()=>{if(await ask('重置当前聊天的页面、搜索、展开状态和试算结果？保留表格、草稿和正式参数。'))await clearUI()}))
  if(!admin)return
  const server=card(box,'后端更新','拾忆单独的更新开关。酒馆自己的服务器插件更新设置仍然有效。')
  const note=make('p');server.append(note)
  const sw=switchRow(server,'启动时自动下载更新',false)
  const update=async(mode,enabled)=>{
   try{const v=await rpc('serverUpdate',{mode,enabled});note.textContent='后端 '+v.installed+' · '+(v.message||'已启动');sw.setState(v.auto)}
   catch(e){note.textContent=e.message}
  }
  sw.onToggle=async next=>{await update('auto',next);return false}
  row(server,button('检查更新',()=>update('check')),button('下载更新',()=>update('download')))
  void update('status')
 }
 function draw(key){
  draft.screen=key;saveUI('settingsScreen',key);box.replaceChildren();bar.replaceChildren();flush=()=>{}
  for(const [k,n] of [['sites','站点'],['profiles','模型预设'],['bind','任务绑定'],['more','高级']])bar.append(button(n,()=>{flush();draw(k)},k===key))
  ;({sites,profiles:presets,bind:bindings,more:advanced})[key]()
  footer.replaceChildren(status,button('放弃草稿',async()=>{if(!draft.dirty||await ask('丢弃全部未保存的设置？')){settingsDraft=null;return show('settings')}}))
  if(['bind','more'].includes(key))footer.append(button(key==='bind'?'保存任务绑定':'保存高级设置',()=>{flush();return save(key)},true))
  status.textContent=draft.dirty?'草稿未保存':'设置'
 }
 async function save(section,item,remove=false,module){
  if(draft.busy)throw Error('正在保存，请稍候')
  if(current.chat&&!same(current.chat))throw Error('请重新进入设置')
  const snap=fmt(item),id=item?.id
  const payload={section,item,remove,siteMode:true,...current}
  if(module)payload.module=module
  if(section==='more'&&(!module||module==='more:options')&&draft.optionsText!=null)c.options=parseJSON(draft.optionsText)
  if(section==='bind'){
   payload.config={assign:c.assign,extra:c.extra,overrides:c.overrides}
   if(current.chat)payload.prefs=scopes.map(pref=>({...pref,assign:Object.fromEntries(Object.entries(pref.assign||{}).map(([k,v])=>[k,v===null?'off':v]))}))
  }
  if(section==='more')payload.config={locks:c.locks,options:c.options,dict:c.dict}
  draft.busy=true
  try{
   const result=remove&&!draft.saved.has(id)?null:await rpc('save',payload)
   if(section==='sites'){
    if(remove)savedSites.delete(id)
    else savedSites.set(id,{...result.config.sites.find(s=>s.id===id)})
   }
   if(item&&snap===fmt(item)){
    const list=c[section],index=list.indexOf(item)
    if(remove){list.splice(index,1);draft.saved.delete(id);draft.open=null}
    else{list[index]=result.config[section].find(x=>x.id===id);draft.saved.add(id);draft.open=id}
   }
   if(module)draft.changes.delete(module)
   else if(!item){
    for(const key of draft.changes)if(key===section||key.startsWith(section+':'))draft.changes.delete(key)
   }else if(snap===fmt(item))draft.changes.delete(id)
   draft.dirty=draft.changes.size>0
   const label=({sites:'站点',profiles:'预设',bind:'任务绑定',more:'高级设置'})[section]+(remove?'已删除':'已保存')
   if(epoch===pageId){draw(draft.screen);status.textContent=label}
   globalThis.toastr?.success(label,'拾忆')
   if(current.chat&&same(current.chat)&&result){
    const conf=effective(result.config,result.scopes),em=conf.profiles.find(p=>p.id===conf.assign.embedding)
    if(em&&(section==='bind'&&(!module||module.endsWith(':embedding'))||em.id===id||em.siteId===id))void sync(true).catch(notify)
   }
  }finally{draft.busy=false}
 }
 draw(draft.screen)
}
const queues=new Map()
function batchRanges(start,end,size,tail){
 if(!Number.isInteger(size)||size<1||size>2000)throw Error('每批请填 1–2000 楼')
 const result=[]
 for(let lo=start;lo<=end;){
  const hi=lo===0?size:lo+size-1
  if(hi>end&&!tail)break
  result.push([lo,Math.min(end,hi)])
  lo=hi+1
 }
 return result
}
function replaceNotice(j){
 const x=j.staged?.replace||j.replace
 if(!x)return ''
 const affected=j.kind==='table'?'填表进度将回到 #'+j.end+'，同时移除后续 '+(x.removed.table||0)+' 批填表、'+(x.removed.manual||0)+' 次手动修改和 '+(x.removed.skip_table||0)+' 段跳过记录。可在概览撤销本次调整，后续需手动重跑。':'下一步核对原有引用，确认替换后更新这批切片，后续小总结和进度保留。'
 return rangeLabel(j.start,j.end)+' 已处理，当前进度 #'+x.until+'。'+affected
}
async function acceptStage(chat,id,kind,edited,skipTerms=false){
 if(!same(chat))throw Error('聊天已切换')
 const j=await rpc('log',{chat,id})
 if(j.replace&&!await ask(replaceNotice(j)+' 确定继续？'))return false
 await sync()
 if(!same(chat))throw Error('聊天已切换')
 const result=await rpc('acceptTest',{chat,id,edited,skipTerms,confirmReplace:j.replace?.id})
 if(result.review){await show('logs',id);return false}
 generation++;cache={}
 if(kind==='small')await reconcileHide(chat)
 const saved=loadUI('trial.'+kind,{},chat)
 if(saved.advance!==false&&!j.replace&&saved.id===id){
  delete saved.from;delete saved.end;delete saved.id
  saveUI('trial.'+kind,saved,chat)
 }
 feedback(kind==='small'?'小总结已写入，按绑定更新切片向量':'记忆表格已写入，按宏全量注入','success')
 return true
}
function stageReview(parent,chat,j){
 const box=card(parent,'试跑结果 · '+rangeLabel(j.start,j.end),'暂存于本聊天日志。'+(j.staged.writable?'确认后才写入，编辑草稿在本机保留。':'部分重叠或跨过当前进度，仅可预览。请选择完整历史批次或衔接当前进度。'))
 if(j.replace)box.append(make('p','warn',replaceNotice(j)))
 const {before,after,writable}=j.staged
 if(before&&j.staged.terms){
  treeEditor(box,chat,null,j)
  stageButtons(box,chat,j)
  return
 }
 if(before)fold(box,'原表').append(make('pre','',fmt(before)))
 else for(const r of after)box.append(make('p','',(r.parent?'细节 · ':'事件 · ')+r.content),make('small','',fmt(r.tags)),...(r.related?.length?[make('pre','',fmt(r.related))]:[]))
 const initial=before?fmt(after):j.output
 const panel=before?box:fold(box,'编辑试跑结果 · 正文、标签与关联')
 const edit=input(panel,before?'变更后 · 完整表格 JSON':'小总结 · Memory 全文',initial,'area')
 edit.rows=16;edit.readOnly=!writable
 const draftKey='draft.'+j.id
 edit.value=loadUI(draftKey,initial,chat)
 edit.oninput=()=>saveUI(draftKey,edit.value,chat)
 if(writable)panel.append(button('恢复试跑原结果',()=>{edit.value=initial;saveUI(draftKey,null,chat)}))
 const accept=button('确认写入',async()=>{
  const edited=edit.value===initial?undefined:before?parseJSON(edit.value):edit.value
  if(!await ask(j.replace?'核对历史批次替换范围？':before?'写入本批完整表格并推进填表进度？表格由宏全量注入。':'写入本批小总结并推进进度？将按设置连续隐藏正文并为切片建立向量索引。'))return
  if(!await acceptStage(chat,j.id,j.kind,edited))return
  saveUI(draftKey,null,chat);await show('jobs')
 },true)
 accept.disabled=!writable
 stageButtons(box,chat,j,accept)
}
function stageButtons(box,chat,j,accept){
 row(box,...(accept?[accept]:[]),button('重新试跑',async()=>{
  if(!same(chat)||!await ask('使用原范围和当前配置重新请求？可能计费。'))return
  const id=await start(await sync(),j.kind,j.end,false,null,{...j.options,sandbox:true,from:j.start})
  saveUI('trial.'+j.kind,{...loadUI('trial.'+j.kind,{},chat),...j.options,from:j.start,end:j.end,id},chat)
  await show('logs',id)
 }),button('丢弃试跑',async()=>{await rpc('discardTest',{chat,id:j.id});const x=loadUI('trial.'+j.kind,{},chat);if(x.id===j.id){delete x.id;saveUI('trial.'+j.kind,x,chat)}saveUI('editor.'+j.id,null,chat);saveUI('draft.'+j.id,null,chat);await show('jobs')}))
}
// Keep Memoir styles isolated. Project the two legacy overlays into the active
// modal so their original light-DOM styles and document listeners still work.
// Chromium retargets user-made shadow selections to a collapsed range at
// the host. Project only readable text, keeping controls and CSS isolated.
function projectText(host){
 const live=new Map()
 let uid=0
 const selector='p,pre,small,.mm-rank>span'
 function project(el){
  if(!el.matches(selector)||el.closest('button,label,[aria-hidden=true]')||
     el.childNodes.length!==1||el.firstChild.nodeType!==Node.TEXT_NODE||!el.textContent.trim())return
  const slot=make('slot'),text=make('span','mm-reading')
  slot.name=text.slot='mm-read-'+(++uid)
  // Keep textContent available to the panel's own readers and export actions.
  slot.append(el.firstChild)
  text.textContent=slot.textContent
  el.append(slot)
  host.append(text)
  live.set(el,{slot,text})
 }
 const observer=new MutationObserver(records=>{
  for(const [el,{slot,text}] of live)if(!main.contains(el)||!el.contains(slot)){
   text.remove();live.delete(el)
   if(el.contains(slot))slot.replaceWith(...slot.childNodes)
  }
  for(const {target,addedNodes} of records){
   if(!main.contains(target))continue
   if(addedNodes.length&&target.matches(selector))project(target)
   for(const node of addedNodes)if(node.nodeType===1&&node.localName!=='slot'&&main.contains(node)){
    project(node);node.querySelectorAll(selector).forEach(project)
   }
  }
 })
 observer.observe(main,{childList:true,subtree:true})
 // Some WebViews leave only a caret after a stationary long press. Prefer
 // native handles. Recover a word only if the browser made no selection.
 let hold
 function cancel(){clearTimeout(hold);hold=undefined}
 host.addEventListener('touchstart',e=>{
  cancel()
  const text=e.target.closest?.('.mm-reading')
  if(!text||e.touches.length!==1||!window.getSelection()?.isCollapsed)return
  const {clientX:x,clientY:y}=e.touches[0]
  hold=setTimeout(()=>{
   const sel=window.getSelection()
   if(!win.open||!text.isConnected||!sel?.isCollapsed)return
   const pos=document.caretPositionFromPoint?.(x,y)
   const range=pos?null:document.caretRangeFromPoint?.(x,y)
   const node=pos?.offsetNode??range?.startContainer,offset=pos?.offset??range?.startOffset
   if(node!==text.firstChild||!node?.length)return
   if(!Intl.Segmenter)return
   const word=new Intl.Segmenter('zh',{granularity:'word'}).segment(node.data).containing(Math.min(node.length-1,offset))
   if(!word?.segment.trim())return
   const r=document.createRange()
   r.setStart(node,word.index);r.setEnd(node,word.index+word.segment.length)
   if(![...r.getClientRects()].some(b=>x>=b.left-2&&x<=b.right+2&&y>=b.top-2&&y<=b.bottom+2))return
   sel.removeAllRanges();sel.addRange(r)
  },650)
 },{passive:true})
 for(const event of ['touchmove','touchcancel','touchend'])host.addEventListener(event,cancel,{passive:true})
 main.addEventListener('scroll',cancel,true)
}

function installCompanions(host,root){
 projectText(host)
 const slot=make('slot')
 slot.name='memoir-tools'
 win.append(slot)
 const layer=make('dialog')
 layer.slot=slot.name
 layer.open=true
 layer.setAttribute('role','presentation')
 layer.style.cssText='all:initial!important;display:block!important;position:fixed!important;inset:0!important;width:100%!important;height:100%!important;pointer-events:none!important;overflow:visible!important;z-index:2147483646!important;color:inherit!important;font:inherit!important'
 // Suiwen acts on pointerup and may remove itself before the WebView's
 // synthetic click. Suppress that click before it reaches a button beneath.
 layer.addEventListener('touchstart',e=>{
  if(e.target.closest('#th-range-picker'))e.preventDefault()
 },{capture:true,passive:false})
 let menu,anchor,proxy,picker,origin,innerSlot
 const nestedObserver=new MutationObserver(reconcile)
 function mount(surface){
  // Forward the slot once more when the tree editor opens its own modal.
  if(surface!==win){
   innerSlot=make('slot');innerSlot.name='memoir-forward'
   surface.append(innerSlot)
   slot.slot=innerSlot.name
   surface.getRootNode().host.append(slot)
   nestedObserver.observe(surface,{attributes:true,attributeFilter:['open'],subtree:true,childList:true})
  }
  if(!layer.isConnected)host.append(layer)
 }
 const reset=()=>{
  menu?.remove();proxy?.remove()
  menu=anchor=proxy=null
  if(innerSlot){
   nestedObserver.disconnect();innerSlot.remove();innerSlot=null
   slot.removeAttribute('slot');win.append(slot)
  }
  if(!layer.childElementCount)layer.remove()
 }
 function reconcile(){
  if(!win.open){
   reset()
   if(picker?.parentElement===layer)(origin?.isConnected&&origin!==win?origin:document.body).append(picker)
   picker=origin=null;layer.remove()
   return
  }
  // Suiwen mounts on body or on the closest dialog depending on the selection.
  const p=document.getElementById('th-range-picker')||win.querySelector('#th-range-picker')
  if(p&&p.parentElement!==layer&&(p.parentElement===document.body||p.parentElement===win)){
   if(!layer.isConnected)mount(win)
   origin=p.parentElement;picker=p;layer.append(p)
  }
  if(menu&&(!menu.isConnected||innerSlot&&!innerSlot.closest('dialog[open]')||!anchor.isConnected||anchor.matches(':disabled')||!anchor.getClientRects().length))reset()
 }
 const observer=new MutationObserver(reconcile)
 function watch(){
  observer.disconnect()
  if(win.open){
   observer.observe(document.body,{childList:true})
   observer.observe(win,{childList:true,subtree:true,attributes:true,attributeFilter:['disabled','hidden']})
   observer.observe(layer,{childList:true})
  }
  reconcile()
 }
 new MutationObserver(watch).observe(win,{attributes:true,attributeFilter:['open']})
 // The original dropdown listener reads event.target.closest('select'). A
 // short-lived proxy provides the exact options, including duplicate values.
 function forward(e){
  if(!win.open||!window.__grDropdownBeautifyInstance||e.defaultPrevented)return
  const path=e.composedPath()
  if(!path.includes(win)||path.includes(layer))return
  const source=path[0]?.closest?.('select')
  if(!source||source.matches(':disabled,[multiple],[size]:not([size="1"])'))return
  const surface=source.closest('dialog[open]')
  if(!surface||surface!==win&&surface.getRootNode().host?.className!=='mm-editor')return
  if(e.type==='mousedown'&&e.button!==0)return
  if(e.type==='keydown'&&![' ','Enter'].includes(e.key))return
  const rect=source.getBoundingClientRect()
  if(!rect.width||!rect.height)return
  if(menu&&anchor===source){
   reset();e.preventDefault();e.stopPropagation();return
  }
  reset();reconcile();mount(surface)
  const node=make('select')
  node.tabIndex=-1
  node.setAttribute('aria-hidden','true')
  for(const child of source.children)node.append(child.cloneNode(true))
  node.selectedIndex=source.selectedIndex
  node.style.cssText='all:initial!important;position:absolute!important;pointer-events:none!important;opacity:0!important;left:'+rect.left+'px!important;top:'+rect.top+'px!important;width:'+rect.width+'px!important;height:'+rect.height+'px!important'
  layer.append(node)
  proxy=node;anchor=source
  const originals=[...source.options]
  node.addEventListener('input',ev=>ev.stopPropagation())
  node.addEventListener('change',ev=>{
   ev.stopPropagation()
   const opt=originals[node.selectedIndex]
   if(proxy!==node||!source.isConnected||!source.contains(opt)||source.matches(':disabled')||opt.matches(':disabled'))return
   source.selectedIndex=opt.index
   source.dispatchEvent(new Event('input',{bubbles:true}))
   source.dispatchEvent(new Event('change',{bubbles:true}))
  })
  const relay=e.type==='touchend'?new Event('touchend',{bubbles:true,cancelable:true}):new MouseEvent('mousedown',{button:0,bubbles:true,cancelable:true})
  node.dispatchEvent(relay)
  menu=layer.querySelector('#gr-global-dropdown-container')
  if(!menu){reset();return}
  e.preventDefault();e.stopPropagation()
  menu.style.pointerEvents='auto'
  const list=menu.querySelector('.gr-options')
  if(list){
   const up=rect.top>innerHeight-rect.bottom&&innerHeight-rect.bottom<350
   menu.classList.toggle('drop-up',up)
   list.style.maxHeight=Math.max(0,(up?rect.top:innerHeight-rect.bottom)-12)+'px'
   list.style.overflowWrap='anywhere'
   list.style.boxSizing='border-box'
  }
 }
 for(const type of ['mousedown','touchend','keydown'])window.addEventListener(type,forward,{capture:true,passive:false})
 root.addEventListener('scroll',e=>{if(anchor&&e.target.contains?.(anchor))reset()},true)
 win.addEventListener('cancel',e=>{if(menu){e.preventDefault();reset()}})
 window.addEventListener('keydown',e=>{
  if(menu&&e.key==='Escape'){e.preventDefault();e.stopPropagation();const el=anchor;reset();el?.focus({preventScroll:true})}
 },true)
}

async function copyMemoir(text){
 if(!text){feedback('没有可复制的内容','warning');return}
 try{
  if(navigator.clipboard?.writeText){await navigator.clipboard.writeText(text);feedback('已复制','success');return}
 }catch{}
 const box=make('textarea'),prev=panelMount.activeElement
 box.value=text;box.readOnly=true
 box.style.cssText='position:fixed;top:0;left:0;opacity:0;pointer-events:none'
 win.append(box)
 try{
  box.focus({preventScroll:true});box.select()
  if(!document.execCommand('copy'))throw Error()
  feedback('已复制','success')
 }catch{feedback('复制失败，请长按选择文字复制','warning')}
 finally{box.remove();prev?.focus?.({preventScroll:true})}
}
function previewCopies(parent,r){
 const tools=make('div','mm-copy-actions')
 tools.append(button('复制完整请求',()=>copyMemoir(r.prompt)))
 if(r.cleaned){
  const text=()=>r.cleaned.map(m=>m.text).join('\n\n')
  tools.append(button('复制清洗后正文',()=>copyMemoir(text())))
 }
 parent.append(tools)
 if(r.sequence?.length){
  const per=fold(parent,'按消息复制 · '+r.sequence.length)
  for(const [i,m] of r.sequence.entries()){
   const item=make('div','mm-copy-item')
   item.append(make('span','',String(i+1)+' · '+m.role+' · '+m.content.length+' 字'),button('复制第 '+(i+1)+' 条',()=>copyMemoir(m.content)))
   per.append(item)
  }
 }
 parent.append(make('pre','',r.prompt))
}

const previews=new Map()
function trialPanel(s,c,plans,rules,epoch){
 const root=card(main,'请求预览与独立试跑','预览只在酒馆本地组装。试跑可关闭拾忆面板，请保持酒馆网页运行。结果确认后才写入。')
 const kind=input(root,'试跑任务',loadUI('trialTask','small'),'select',[['small','小总结'],['table','填表']])
 const opts=make('div'),out=make('div')
 root.append(opts,out)
 let sequence=0
 function draw(){
  const seq=++sequence,current=()=>seq===sequence&&epoch===pageId
  opts.replaceChildren();out.replaceChildren()
  const k=kind.value,lo=Math.min(s.len,s.until[k]+1),hi=Math.min(s.len,lo+c.period[k]-(lo?1:0))
  const key='trial.'+k,cacheKey=uiKey(key,s.chat),state=loadUI(key,{},s.chat)
  const fields=make('div','mm-param-grid');opts.append(fields)
  const from=input(fields,'起始楼',state.from??lo,'number'),end=input(fields,'结束楼',state.end??hi,'number')
  const profile=input(opts,'试跑预设',state.profileId,'select',[['','使用任务绑定'],...presetOptions(c,k)])
  const plan=input(opts,'提示词',state.planId,'select',[['','使用任务绑定'],...planOptions(plans,k)])
  const rule=input(opts,'正文正则',state.ruleId,'select',[['','使用任务绑定'],['off','不清洗'],['legacy','原有规则'],...rules.presets.map(p=>[p.id,p.name])])
  const save=()=>saveUI(key,state,s.chat)
  for(const [name,field] of Object.entries({from,end,profileId:profile,planId:plan,ruleId:rule})){
   field.oninput=()=>{state[name]=field.value;save()}
  }
  switchRow(opts,'成功写入后自动推进楼层',state.advance!==false).onToggle=v=>{state.advance=v;save()}
  function display(r){
   const box=fold(out,'上次请求预览 · '+rangeLabel(r.start,r.end))
   box.open=state.open!==false
   box.ontoggle=()=>{if(current()&&box.isConnected){state.open=box.open;save()}}
   box.append(make('p','',r.model+' · '+r.plan+' · 纳入 '+r.included.length+' 楼，排除 '+(r.end-r.start+1-r.included.length)+' 楼。清洗前后 '+r.before+' → '+r.after+' 字，完整提示词约 '+tokenCount(r.prompt)+' Token（粗估）'))
   previewCopies(box,r)
   fold(box,'请求参数与实际楼号').append(make('pre','',fmt({楼号:r.included,参数:r.params,请求:r.body})))
  }
  const jobBox=make('div')
  const old=previews.get(cacheKey)
  if(old)display(old)
  out.append(jobBox)
  let watch=0
  async function resume(id){
   const cycle=++watch
   const progress=make('p'),raw=make('pre')
   jobBox.replaceChildren(progress,raw)
   try{
    while(current()&&cycle===watch){
     const j=await rpc('log',{chat:s.chat,id,brief:true})
     if(!current()||cycle!==watch)return
     progress.textContent=stageText(j)
     raw.textContent=j.output||j.error||''
     if(!['browser','running'].includes(j.status)){
      if(j.status==='staged'){raw.remove();stageReview(jobBox,s.chat,j)}
      else jobBox.append(button('查看任务日志',()=>show('logs',id)))
      return
     }
     await sleep(900)
    }
   }catch(e){progress.textContent=e.message}
  }
  if(state.id)void resume(state.id)
  async function run(preview){
   if(!same(s.chat))throw Error('请刷新聊天')
   const a=from.valueAsNumber,b=end.valueAsNumber
   if(!Number.isInteger(a)||!Number.isInteger(b)||a<0||b<a||b>s.len)throw Error('请检查楼层范围')
   const options={preview,sandbox:true,from:a,profileId:profile.value,planId:plan.value,ruleId:rule.value}
   Object.assign(state,{...options,end:b});save()
   const progress=make('p','','正在准备…');out.prepend(progress)
   try{
    const r=await start(await sync(),k,b,false,null,options)
    if(preview){
     if(previews.size>=8)previews.delete(previews.keys().next().value)
     previews.set(cacheKey,{...r,start:a,end:b})
     state.open=true;save()
     if(current())draw()
    }else{
     state.id=r;save();saveUI('log',r,s.chat)
     progress.remove();if(current())await resume(r)
    }
   }finally{progress.remove()}
  }
  row(opts,button('预览请求',()=>run(true)),button('独立试跑',()=>run(false),true),button('恢复默认',()=>{
   const id=state.id
   saveUI(key,id?{id}:null,s.chat);previews.delete(cacheKey);draw()
  }))
 }
 kind.onchange=()=>{saveUI('trialTask',kind.value);draw()};draw()
}
async function jobsPanel(s,c,epoch){
 const [plans,rules]=await Promise.all([rpc('promptPlans'),rpc('rules',{scope:s.scope})])
 if(epoch!==pageId)return
 const chat=s.chat,m=ctx().chatMetadata
 const box=card(main,'手动批量处理','从当前进度继续，可在概览校正起点。每批独立入库。第 0 楼是开场白，随首批处理。批量周期和间隔只用于手动任务。')
 const saved=m.memoirBatch||{},forms={}
 const ctrl=make('div')
 box.append(ctrl)
 const choice=input(box,'处理内容',saved.choice||'small','select',[['small','批量小总结'],['table','批量填表'],['both','两项都做']])
 function flag(parent,label,value){
  const sw=switchRow(parent,label,value)
  return ()=>sw.getAttribute('aria-checked')==='true'
 }
 for(const k of ['small','table']){
  const opts=saved[k]||{},part=make('div')
  box.append(part)
  part.append(make('h4','',jobNames[k]+' · '+(s.until[k]>=0?'进度 #'+s.until[k]:'尚未处理')))
  const grid=make('div','mm-param-grid');part.append(grid)
  const start=input(grid,'起始楼',s.until[k]+1,'number'),end=input(grid,'截止楼',saved.pending?Math.min(s.len,opts.end??s.len):s.len,'number')
  start.readOnly=true
  const size=input(grid,'每批楼数',opts.size??(k==='small'?40:30),'number')
  const delay=input(grid,'间隔（秒）',opts.delay??0,'number')
  const tail=flag(part,'处理末尾不足一批的楼层',opts.tail??false)
  const detail=fold(part,'本次模型与提示词')
  const profile=input(detail,'预设',opts.profileId||'','select',[['','使用任务绑定'],...presetOptions(c,k)])
  const plan=input(detail,'提示词',opts.planId||'','select',[['','使用任务绑定'],...planOptions(plans,k)])
  const summary=make('p');part.append(summary)
  const read=()=>{
   const a=start.valueAsNumber,b=end.valueAsNumber,d=delay.valueAsNumber,n=size.valueAsNumber
   if(a!==s.until[k]+1)throw Error('请从 #'+(s.until[k]+1)+' 继续。要回退或跳过，请先在概览校正进度。')
   if(!Number.isInteger(b)||b<0||b>s.len||!Number.isFinite(d)||d<0||d>3600)throw Error('请检查截止楼与间隔（0–3600 秒）')
   const ranges=batchRanges(a,b,n,tail())
   summary.textContent=ranges.length+' 批 · '+(ranges.slice(0,4).map(([x,y])=>'#'+x+'–'+y).join('、')||'暂无完整批次')+(ranges.length>4?' … 至 #'+ranges.at(-1)[1]:'')
   return {ranges,end:b,size:n,delay:d,tail:tail(),profileId:profile.value,planId:plan.value}
  }
  function preview(){try{read()}catch(e){summary.textContent=e.message}}
  part.oninput=preview;part.onclick=preview;preview()
  forms[k]={part,read}
 }
 const both=make('div');box.append(both)
 const parallel=flag(both,'填表与总结并行',saved.parallel)
 const check=flag(box,'每批开始前确认',saved.check)
 const paint=()=>{both.hidden=choice.value!=='both';for(const k of kinds)forms[k].part.hidden=choice.value!=='both'&&choice.value!==k}
 choice.onchange=paint;paint()
 const begin=button(saved.pending?'继续未完成批次':'开始批量处理',async()=>{
  if(active.has(chat)||!same(chat)||ctx().isGenerating?.())throw Error('请等待当前任务或生成结束')
  const list=choice.value==='both'?kinds:[choice.value],data={choice:choice.value,parallel:parallel(),check:check(),pending:true}
  const tasks=[]
  for(const k of list){
   const {ranges,...rest}=forms[k].read()
   if(ranges.length&&!rest.profileId&&!c.assign[k])throw Error('请先为'+jobNames[k]+'绑定预设')
   data[k]=rest
   for(const [from,end] of ranges)tasks.push({k,from,end})
  }
  if(!tasks.length)throw Error('当前范围无可处理批次，可开启处理尾批')
  if(!await ask('开始 '+tasks.length+' 批任务？将请求模型并保存结果。'+(tasks.some(t=>t.k==='small')?'小总结按设置自动隐藏和向量化。':'仅更新表格与填表进度，表格由宏全量注入。')))return
  m.memoirBatch={...saved,...data};ctx().saveMetadataDebounced()
  const q={done:0,total:tasks.length,time:Date.now(),running:true,now:{},error:''}
  queues.set(chat,q);active.set(chat,q);watch()
  const worker=async rows=>{
   try{
    for(const {k,from,end} of rows){
     while(q.pause&&!q.stop&&same(chat))await sleep(300)
     if(q.stop||!same(chat)){q.stop=true;return}
     if(data.check&&!await ask(jobNames[k]+' · '+rangeLabel(from,end)+'，继续？')){q.stop=true;return}
     const state=await sync()
     if(q.stop)return
     if(state.until[k]+1!==from||state.len<end)throw Error('进度或楼层已改变，请刷新')
     q.now[k]=jobNames[k]+' #'+from+'–'+end
     const id=await start(state,k,end,false,null,{from,profileId:data[k].profileId,planId:data[k].planId})
     await waitJob(chat,id,j=>{q.now[k]=jobNames[k]+' #'+from+'–'+end+' · '+stageText(j)})
     q.done++;delete q.now[k]
     if(q.done<q.total){
      const until=Date.now()+data[k].delay*1000
      while(!q.stop&&same(chat)&&Date.now()<until)await sleep(Math.min(300,until-Date.now()))
     }
    }
   }catch(e){q.error=e.message;q.stop=true}
  }
  try{
   if(data.parallel)await Promise.all(list.map(k=>worker(tasks.filter(t=>t.k===k))))
   else await worker(tasks)
  }finally{
   q.running=false;active.delete(chat)
   if(same(chat)){
    m.memoirBatch.pending=q.done<q.total;ctx().saveMetadataDebounced()
    if(win.open&&view==='jobs')await show('jobs')
    if(q.again&&!q.stop)wakeAuto()
   }
  }
 },true)
 box.append(begin,make('p','','暂停或停止会让已发送的请求执行完。切换聊天或刷新后，可从已保存的进度继续。'))
 function watch(){
  const q=queues.get(chat)
  if(!q)return
  begin.disabled=q.running
  const label=make('p'),progress=make('progress','mm-progress')
  progress.max=q.total;ctrl.replaceChildren(label,progress)
  if(q.running)row(ctrl,button(q.pause?'继续':'暂停',()=>{q.pause=!q.pause;watch()}),button('停止',()=>{q.stop=true}))
  function tick(){
   if(epoch!==pageId||ctrl.firstChild!==label)return
   progress.value=q.done
   const eta=q.done?Math.ceil((Date.now()-q.time)*(q.total-q.done)/q.done/1000):null
   label.textContent=(q.running?q.stop?'正在停止':q.pause?'批次间暂停':'处理中':q.error?'处理失败':q.done===q.total?'已完成':'已停止')+' · '+q.done+'/'+q.total+' '+(q.error||Object.values(q.now).join(' '))+(eta&&q.running?' · 预计剩余 '+eta+' 秒':'')
   if(q.running)setTimeout(tick,400)
  }
  tick()
 }
 watch()
 trialPanel(s,c,plans,rules,epoch)
}
async function healthPanel(s,epoch){
 const owned=ownedFloors()
 const result=await rpc('health',{...identity(),owned})
 const need=retained(s,s.len,keepCount(ctx().chatMetadata)).hide
 let visible=0
 for(const [a,b] of need)for(let i=a;i<=b;i++){
  const m=messages()[i]
  if(m&&!m.is_system)visible++
 }
 if(visible&&ctx().chatMetadata.memoirHide!==false)result.notes.push({title:'连续隐藏范围内仍有可见楼层',level:'提醒',view:'overview',detail:visible+' 楼待隐藏，可在概览检查并应用。'})
 if(epoch!==pageId)return
 const {notes,events,details,covered}=result
 const box=card(main,'记忆体检',events+' 个事件 · '+details+' 条细节 · 覆盖 '+covered+' 楼。仅做本地检查，不调用模型。')
 if(!notes.length)box.append(make('p','','未发现异常。'))
 for(const item of notes){
  const d=card(main,item.level+' · '+item.title,item.detail)
  d.append(button('前往查看',()=>show(item.view)))
 }
 row(box,button('重新检查',()=>show('health')),button('返回概览',()=>show('overview')))
}
async function wizard(s,c,epoch){
 const rules=await rpc('rules',{scope:s.scope})
 if(epoch!==pageId)return
 card(main,'初始化向导','按顺序检查当前聊天的设置。可随时从概览回来继续。')
 const items=[
  ['站点与模型预设',c.sites.length+' 个站点 · '+c.profiles.length+' 个预设。先保存站点，再选模型保存预设。也可使用酒馆连接。','settings'],
  ['任务绑定',[...kinds,'embedding'].map(k=>names[k]+' · '+(c.profiles.find(p=>p.id===c.assign[k])?.name||'未绑定')).join('\n'),'settings'],
  ['提示词与清洗',rules.presets.length+' 套正则预设。分别检查填表、小总结和召回的绑定。','rules'],
  ['世界书与衔接','将 {{memory_table}} 放在角色定义后，将 {{memory_recall}} 放在 D99999。请自行确认世界书已启用两个宏。衔接保留 '+keepCount(ctx().chatMetadata)+' 楼。','overview'],
  ['预览与试跑','先检查清洗后的实际内容，再选择一小批试跑。确认结果后可直接写入。','jobs']
 ]
 for(const [i,[title,desc,key]] of items.entries()){
  const box=card(main,(i+1)+' · '+title,desc)
  box.append(button('前往'+title,()=>{if(key==='settings')settingsJump=i===1?'bind':'sites';return show(key)}))
 }
}
