import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import {readFileSync} from 'node:fs'
const file=JSON.parse(readFileSync(new URL('./manifest.json',import.meta.url)))
const js=readFileSync(new URL('./'+file.js,import.meta.url),'utf8')
class Element{
 children=[];dataset={};classList={toggle(){},add(){}}
 prepend(el){this.children.unshift(el)}
 setAttribute(k,v){this[k]=v}
 attachShadow(){return new Element()}
 add(el){this.children.push(el)}
 append(...els){for(const el of els){el.parentElement=this;this.children.push(el)}}
 replaceChildren(...els){this.children=els}
 showModal(){this.open=true}
 close(){this.open=false;this.onclose()}
}
function fixture(){
 const host=new Element(),body=new Element(),macros={},events={},requests=[]
 const c={
  chatMetadata:{integrity:'one',memoirOn:true,memoirHide:true},
  chat:Array.from({length:28},(_,i)=>({name:'甲',mes:'第'+i+'层'})),
  characterId:0,characters:[{avatar:'test'}],getCurrentChatId:()=> 'test',
  registerMacro:(k,v)=>{macros[k]=v},eventSource:{on:(k,v)=>{events[k]=v}},
  eventTypes:{CHAT_CHANGED:'switch',GENERATION_ENDED:'end',MESSAGE_SENT:'sent',MESSAGE_RECEIVED:'received'},getRequestHeaders:()=>({})
 }
 const env={
  structuredClone,Option:class{constructor(text,value){this.text=text;this.value=value}},
  document:{createElement:()=>new Element(),body,querySelector:s=>{
   if(s==='#extensionsMenu')return host
   if(s==='#st-memoir-wand')return host.children[0]
   throw Error('unwanted selector '+s)
  }},
  SillyTavern:{getContext:()=>c},clearTimeout,setTimeout,console:{warn(){}},
  async fetch(url,opts){
   assert.equal(url,'/api/plugins/st-memoir/rpc')
   const b=JSON.parse(opts.body)
   requests.push(b)
   const payload={
    promptPlans:{builtins:[{id:'natural',task:'small',name:'自然分片',text:'test'}],custom:[],active:{small:'natural'}},
    config:{ver:file.version,config:{assign:{},delay:{table:0,small:0},period:{table:10,small:20}}},
    cleanQuery:{messages:b.messages},
    syncNative:{queryWindow:{user:1,ai:1},revision:0,first:0,plan:{small:{},table:{}},until:{small:20,table:10},counts:[1,1,0],fork:null,len:27},
    recall:{yaml:'事件',table:'表格',until:{small:20}},
    demo:{chosen:[],channels:[],yaml:''},
    rules:{global:[],local:[],rulesVersion:'a',supportsSummary:true},
    saveRules:{rulesVersion:'b'},
    testRules:{text:b.text,steps:[]}
   }
   return {ok:true,json:async()=>payload[b.action]}
  }
 }
 c.Popup={show:{confirm:async()=>env.confirm?.()?1:0}}
 Object.assign(env,{TextDecoder,Headers,AbortSignal})
 vm.runInNewContext(js,env)
 return {env,c,events,requests,macros,host,body,intercept:env[file.generate_interceptor]}
}
test('registers launcher, settings, offline demo and both macros',async()=>{
 const {macros,host,body,requests}=fixture()
 assert.equal(host.children.length,1)
 assert.equal(host.children[0].id,'st-memoir-wand')
 assert.equal(host.children[0].children[1].textContent,'拾忆')
 assert.equal(macros.memory_table(),'')
 assert.equal(macros.memory_recall(),'')
 await host.children[0].onclick()
 assert.deepEqual(requests.map(x=>x.action),['config','syncNative'])
 const dialog=body.children[0]
 assert.equal(dialog.open,true)
 assert.equal(dialog.children[2].children[0].children[0].textContent,'酒馆末楼 #27　·　共 28 条')
 await dialog.children[0].children[1].onclick()
 assert.equal(requests.at(-1).action,'demo')
})
test('hide only #0–15 through #20 summarized, preserve source and unsummarized',async()=>{
 const {c,intercept,macros,requests,events}=fixture()
 const core=structuredClone(c.chat)
 await intercept(core,0,null,'normal')
 assert.equal(core[0].mes,'第16层')
 assert.equal(core.length,12)
 assert.equal(c.chat.length,28)
 assert.equal(requests.at(-1).query,'甲 第27层')
 assert.equal(macros.memory_recall(),'事件')
 assert.equal(macros.memory_table(),'表格')
 c.chatMetadata.integrity='two'
 assert.equal(macros.memory_recall(),'')
 events.switch()
 c.chatMetadata.integrity='one'
 assert.equal(macros.memory_table(),'')
})
test('skip hidden-prefix changes, disabled chats, live array and backend errors',async()=>{
 const {env,c,intercept,macros,requests}=fixture()
 c.chatMetadata.memoirOn=false
 await intercept(c.chat)
 assert.equal(requests.length,0)
 c.chatMetadata.memoirOn=true
 await intercept(c.chat)
 assert.equal(c.chat.length,28)
 const core=c.chat.slice(1)
 await intercept(core)
 assert.equal(core.length,27)
 env.fetch=async()=>({status:404})
 const copy=c.chat.slice()
 await intercept(copy)
 assert.equal(copy.length,28)
 assert.equal(macros.memory_recall(),'')
})
test('changing chat while a request is pending never injects or removes anything',async()=>{
 const {env,c,intercept,macros,events}=fixture()
 const fetch=env.fetch
 env.fetch=async(u,o)=>{
  if(JSON.parse(o.body).action==='recall'){c.chatMetadata.integrity='other';events.switch()}
  return fetch(u,o)
 }
 const core=c.chat.slice()
 await intercept(core)
 assert.equal(core.length,28)
 assert.equal(macros.memory_recall(),'')
})

test('wand opens modal; sample rules sort by phase, persist under card and close',async()=>{
 const {host,body,requests}=fixture()
 await host.children[0].onclick()
 const dialog=body.children[0]
 function find(el,s){
  if(el.textContent===s)return el
  for(const ch of el.children||[]){const result=find(ch,s);if(result)return result}
 }
 await find(dialog,'方案').onclick()
 await find(dialog,'正则').onclick()
 await find(dialog,'＋ 排除状态栏示例').onclick()
 await find(dialog,'＋ 保留正文示例').onclick()
 await find(dialog,'试跑草稿').onclick()
 await find(dialog,'保存清洗规则').onclick()
 const save=requests.at(-1)
 assert.equal(save.action,'saveRules')
 assert.equal(save.scope,'c:test/')
 assert.deepEqual(save.local.map(r=>r.mode),['extract','remove'])
 assert.equal(save.global.length,0)
 assert.ok(new RegExp(save.local[0].pattern).test('<正文>abc</正文>'))
 await find(dialog,'关闭').onclick()
 assert.equal(dialog.open,false)
 const css=readFileSync(new URL('./'+file.css,import.meta.url),'utf8')
 assert.match(css,/height:100dvh/)
 assert.match(css,/max-width:none;max-height:none/)
})
test('query uses cleaned copy and keeps chat intact',async()=>{
 const {env,c,intercept,requests}=fixture()
 const send=env.fetch
 env.fetch=async(url,opts)=>{
  const res=await send(url,opts),body=JSON.parse(opts.body)
  if(body.action==='syncNative'){
   const s=await res.json()
   res.json=()=>({...s,cleanQuery:true,rulesVersion:'ruleset'})
  }
  if(body.action==='cleanQuery')res.json=()=>({messages:[{name:'甲',text:'正文'}]})
  return res
 }
 await intercept(c.chat.slice())
 assert.equal(requests.at(-1).query,'甲 正文')
 assert.equal(requests.at(-1).rulesVersion,'ruleset')
 assert.equal(c.chat[27].mes,'第27层')
})
test('overview switches save per chat, allow cancellation and never use checkboxes',async()=>{
 const {env,host,body,c}=fixture()
 let saved=0
 c.saveMetadataDebounced=()=>saved++
 env.confirm=()=>false
 await host.children[0].onclick()
 function* walk(node){
  yield node
  for(const child of node.children||[])yield* walk(child)
 }
 const nodes=[...walk(body)]
 assert.equal(nodes.some(el=>el.type==='checkbox'),false)
 const controls=nodes.filter(el=>el.role==='switch')
 assert.equal(controls.length,3)
 const [recall,,auto]=controls
 assert.equal(recall.type,'button')
 assert.equal(recall['aria-checked'],'true')
 await recall.onclick()
 assert.equal(recall['aria-checked'],'false')
 assert.equal(c.chatMetadata.memoirOn,false)
 await auto.onclick()
 assert.equal(auto['aria-checked'],'false')
 assert.equal(saved,1)
 env.confirm=()=>true
 await auto.onclick()
 assert.equal(c.chatMetadata.memoirAuto,true)
 assert.equal(saved,2)
})
test('last ID #87 with summaries through #80 keeps 76–80 plus all seven unsummarized messages',async()=>{
 const {env,c,intercept}=fixture()
 c.chat=Array.from({length:88},(_,i)=>({name:'甲',mes:String(i)}))
 const fetch=env.fetch
 let small=80
 env.fetch=async(url,opts)=>{
  const res=await fetch(url,opts)
  if(JSON.parse(opts.body).action==='recall')res.json=()=>({until:{small,table:87}})
  return res
 }
 for(const [n,start] of [[80,76],[4,0],[0,0],[88,0],[87,83]]){
  small=n
  const copy=structuredClone(c.chat)
  await intercept(copy)
  assert.deepEqual(copy,c.chat.slice(start))
  assert.equal(c.chat.length,88)
 }
})
test('message events start only due batches, never send delayed floors or repeat on a second event',async()=>{
 const {env,c,events}=fixture()
 c.chat.length=22
 c.chatMetadata.memoirAuto=true
 let progress=-1
 const starts=[]
 env.setTimeout=(fn,ms)=>setTimeout(fn,ms===350?4:1)
 env.fetch=async(url,opts)=>{
  const b=JSON.parse(opts.body)
  let out
  if(b.action==='syncNative'){
   out={first:0,revision:0,len:b.hashes.length-1,until:{small:progress},plan:{small:{end:20,ready:progress===-1&&b.hashes.length>=23},table:{}}}
  }else if(b.action==='start'){
   starts.push(b)
   progress=b.end
   out={id:'job'}
  }else if(b.action==='logs')out=[{id:'job',status:'done'}]
  return {ok:true,json:async()=>out}
 }
 const settle=()=>new Promise(r=>setTimeout(r,30))
 events.sent()
 await settle()
 assert.equal(starts.length,0)
 c.chat.push({mes:'第22层',name:'甲',is_user:true})
 events.sent();events.received();events.end()
 await settle()
 assert.equal(starts.length,1)
 assert.equal(starts[0].scheduled,true)
 assert.equal(starts[0].messages.length,21)
 assert.equal(starts[0].messages.at(-1).floor,20)
 assert.equal(starts[0].start,0)
 assert.equal(starts[0].end,20)
})
test('retaining zero hides all covered text only; per-chat retention and hiding are independent',async()=>{
 const {env,c,intercept}=fixture()
 c.chat=Array.from({length:88},(_,i)=>({name:'甲',mes:String(i)}))
 const fetch=env.fetch
 env.fetch=async(url,opts)=>{
  const res=await fetch(url,opts)
  if(JSON.parse(opts.body).action==='recall')res.json=()=>({until:{small:80}})
  return res
 }
 for(const [keep,first] of [[0,81],[1,80],[5,76],[12,69],[100,0],[undefined,76],[-1,76]]){
  c.chatMetadata.memoirKeep=keep
  const copy=structuredClone(c.chat)
  await intercept(copy)
  assert.equal(copy[0].mes,String(first))
  assert.deepEqual(copy,c.chat.slice(first))
 }
 c.chatMetadata.memoirKeep=0
 c.chatMetadata.memoirHide=false
 const copy=structuredClone(c.chat)
 await intercept(copy)
 assert.deepEqual(copy,c.chat)
})
test('continued hiding fills gaps before later summary',async()=>{
 const {env,c,intercept}=fixture()
 const fetch=env.fetch
 env.fetch=async(url,opts)=>{
  const res=await fetch(url,opts)
  if(JSON.parse(opts.body).action==='recall')res.json=()=>({until:{small:24},covered:[[0,8],[17,24]]})
  return res
 }
 for(const [keep,start] of [[0,25],[5,20],[8,17]]){
  c.chatMetadata.memoirKeep=keep
  const copy=structuredClone(c.chat)
  await intercept(copy)
  assert.deepEqual(copy,c.chat.slice(start))
 }
})
test('open a slice by its text and redo its original floor range without slice numbers',async()=>{
 const {env,host,body,requests}=fixture()
 const send=env.fetch
 env.confirm=()=>true
 env.fetch=async(u,o)=>{
  const res=await send(u,o)
  const action=JSON.parse(o.body).action
  if(action==='data')res.json=()=>({
   table:{剧情追踪:{}},dictionary:[],revision:0,
   batches:[{start:8,end:15,events:['E_historical']}],
   rows:[{id:'E_historical',tags:[['地点','渡口']],content:'松烟渡江',floors:[10,11]}]
  })
  if(action==='start')res.json=()=>({id:'job'})
  if(action==='logs')res.json=()=>[]
  return res
 }
 function find(el,match){
  if(match(el))return el
  for(const child of el.children||[]){const result=find(child,match);if(result)return result}
 }
 await host.children[0].onclick()
 const dialog=body.children[0]
 await find(dialog,e=>e.textContent==='记忆库').onclick()
 const d=find(dialog,e=>e.className==='mm-slice')
 assert.ok(find(d,e=>e.textContent==='松烟渡江'))
 assert.equal(find(d,e=>e.textContent?.includes('E_historical')),undefined)
 await find(d,e=>e.textContent==='预览').onclick()
 await find(d,e=>e.textContent==='重做小总结 · 第 8–15 楼').onclick()
 const request=requests.find(r=>r.action==='start')
 assert.equal(request.redo,true)
 assert.equal(request.scheduled,false)
 assert.deepEqual(request.messages.map(m=>m.floor),[8,9,10,11,12,13,14,15])
})

test('native messages include hidden dialogue, skip comments and notifications, respect per-task user switches',async()=>{
 const {env,c,requests,host,body,intercept}=fixture()
 c.chat=Array.from({length:667},(_,i)=>({name:'甲',is_user:i%2===1,is_system:i<580,mes:'楼'+i}))
 c.chat[4].extra={type:'comment'}
 c.chat[6].name='SillyTavern System'
 c.chat[8].extra={type:'narrator'}
 c.chat[10].extra={tool_invocations:[]}
 c.chat[12].mes=''
 const send=env.fetch
 env.fetch=async(u,o)=>{
  const res=await send(u,o)
  const b=JSON.parse(o.body)
  if(b.action==='config')res.json=()=>({ver:file.version,config:{assign:{small:'x'},period:{small:20,table:10},delay:{small:2,table:0}}})
  if(b.action==='syncNative')res.json=()=>({queryWindow:{user:1,ai:1},first:0,revision:0,len:666,until:{small:-1,table:-1},counts:[0,0,0],plan:{small:{start:0,end:20,manualEnd:20,ready:true},table:{}},policies:{small:{ai:true,user:false},query:{ai:true,user:false}}})
  if(b.action==='start')res.json=()=>({id:'job'})
  if(b.action==='logs')res.json=()=>[]
  if(b.action==='recall')res.json=()=>({until:{small:600},covered:[[0,600]],yaml:'已召回'})
  return res
 }
 await host.children[0].onclick()
 const sync=requests.find(r=>r.action==='syncNative')
 assert.equal(sync.hashes.length,667)
 assert.equal(sync.legacyFloors.length,87)
 assert.equal(sync.sources.slice(0,13),'auaucusuauxux')
 const find=e=>e['aria-label']==='小总结 · 执行'?e:e.children?.map(find).find(Boolean)
 await find(body).onclick()
 const job=requests.find(x=>x.action==='start')
 assert.deepEqual(job.messages.map(m=>m.floor),[0,2,8,14,16,18,20])
 assert.equal(job.messages[0].text,'楼0')
 const core=structuredClone(c.chat.filter(m=>!m.is_system))
 c.chatMetadata.memoirKeep=0
 await intercept(core,0,null,'normal')
 assert.equal(requests.at(-1).query,'甲 楼666')
 assert.equal(core[0].mes,'楼601')
 assert.equal(c.chat.length,667)
 assert.equal(c.chat[0].is_system,true)
})

test('independent query quotas preserve order and exclude hidden, tool and swipe targets',async()=>{
 const {env,c,intercept,requests}=fixture()
 c.chat=[{mes:'旧',name:'乙',is_user:true},{mes:'消息',name:'乙',is_user:true},
  {mes:'前文',name:'甲'},{mes:'隐藏',name:'乙',is_user:true,is_system:true},
  {mes:'接续',name:'甲'},{mes:'工具',name:'甲',extra:{tool_invocations:[]}},{mes:'最后',name:'丙'}]
 const send=env.fetch
 let queryWindow={ai:1,user:1}
 env.fetch=async(url,opts)=>{
  const res=await send(url,opts)
  if(JSON.parse(opts.body).action==='syncNative'){
   const s=await res.json()
   res.json=()=>({...s,until:{small:-1,table:-1},queryWindow})
  }
  return res
 }
 const run=async(type='normal')=>{
  await intercept(c.chat,0,null,type)
  return requests.at(-1).query
 }
 assert.equal(await run(),'乙 消息\n丙 最后')
 assert.equal(await run('swipe'),'乙 消息\n甲 接续')
 queryWindow={ai:2,user:2}
 assert.equal(await run(),'乙 旧\n乙 消息\n甲 接续\n丙 最后')
 queryWindow={ai:0,user:1}
 assert.equal(await run(),'乙 消息')
 queryWindow={ai:0,user:0}
 assert.equal(await run(),'')
 assert.equal(requests.at(-2).action,'syncNative')
})

test('SillyTavern receives sampler fields in the fifth argument with explicit zero intact',async()=>{
 const {env,c,requests}=fixture()
 let args
 c.ConnectionManagerRequestService={sendRequest:async(...input)=>{args=input;return {content:'test'}}}
 const sampling={temperature:0,top_k:30,top_p:.8}
 await env.viaST('c:A/',{profile:'p',prompt:'正文',max:8192,stream:false,id:'job',sampling})
 assert.equal(args[0],'p')
 assert.equal(args[2],8192)
 assert.equal(args[3].stream,false)
 assert.equal(args[3].includePreset,false)
 assert.deepEqual(args[4],sampling)
 assert.equal(requests.at(-1).action,'repair')
})

test('native hide keeps N covered floors, respects manual hiding, restores only owned floors and rolls back on failure',async()=>{
 const {env,c}=fixture(),orig=env.fetch
 env.fetch=async(url,opts)=>{
  const r=await orig(url,opts),data=await r.json()
  return {...r,json:()=>({...data,covered:[[0,5],[9,20]],nativeHide:true})}
 }
 const {chat}=env.identity()
 c.chat[3].is_system=true
 c.chat[4].extra={type:'comment'}
 c.saveChat=async()=>{}
 await env.reconcileHide(chat)
 assert.deepEqual([...env.ownedFloors()],[0,1,2,4,5,6,7,8,9,10,11,12,13,14,15])
 c.chatMetadata.memoirKeep=0
 await env.reconcileHide(chat)
 assert.equal(env.ownedFloors().at(-1),20)
 assert.ok(!c.chat[21].is_system)
 c.saveChat=async()=>{throw Error('disk full')}
 await assert.rejects(env.reconcileHide(chat,'restore'),/disk full/)
 assert.equal(env.ownedFloors().length,20)
 c.saveChat=async()=>{}
 await env.reconcileHide(chat,'restore')
 assert.equal(env.ownedFloors().length,0)
 assert.equal(c.chat[3].is_system,true)
})
test('manual schedule includes #0 once and can process an uneven tail',()=>{
 const {env}=fixture()
 assert.equal(JSON.stringify(env.batchRanges(0,87,40,true)),'[[0,40],[41,80],[81,87]]')
 assert.equal(JSON.stringify(env.batchRanges(81,87,40,false)),'[]')
 assert.equal(env.batchRanges(0,666,20,true).length,34)
})

test('preset model discovery shares in-flight requests per saved site and protocol without sending drafts',async()=>{
 const {env}=fixture(),calls=[]
 const site={id:'a',url:'https://example.test/v1',kind:'openai',key:'draft',headers:'draft',models:['cached']}
 env.fetch=async(_,options)=>{
  calls.push(JSON.parse(options.body))
  return {ok:true,json:async()=>({models:['model']})}
 }
 const first=env.presetModels(site,'openai')
 assert.equal(first,env.presetModels(site,'embed'))
 await Promise.all([first,env.presetModels(site,'gemini'),env.presetModels({...site,id:'b'},'openai')])
 assert.deepEqual(calls.map(x=>x.site.kind),['openai','gemini','openai'])
 assert.deepEqual(calls[0],{action:'models',site:{id:'a',url:site.url,kind:'openai'}})
 await env.presetModels(site,'openai')
 assert.equal(calls.length,4)
})
test('failed discovery is retryable and does not clear a saved catalog',async()=>{
 const {env}=fixture(),site={id:'s',kind:'openai',models:['old']}
 env.fetch=async()=>({ok:false,json:async()=>({error:'HTTP 403'})})
 await assert.rejects(env.presetModels(site,'openai'),/403/)
 assert.deepEqual(site.models,['old'])
 env.fetch=async()=>({ok:true,json:async()=>({models:['new']})})
 assert.deepEqual(await env.presetModels(site,'openai'),['new'])
})
test('favorite writes merge with saved settings and reject a changed endpoint',async()=>{
 const {env}=fixture(),writes=[]
 const saved={id:'a',name:'saved',url:'https://example.test/v1',kind:'openai',favorites:['first']}
 const draft={...saved,name:'draft',key:'draft',headers:'draft'}
 env.fetch=async(_,o)=>{
  const b=JSON.parse(o.body)
  if(b.action==='save')writes.push(b)
  return {ok:true,json:async()=>({config:{sites:[structuredClone(saved)]}})}
 }
 await env.saveFavorite(draft,'second',true)
 assert.deepEqual(writes[0].item,{...saved,favorites:['first','second']})
 assert.equal(writes[0].section,'sites')
 await env.saveFavorite(draft,'first',false)
 assert.deepEqual(writes[1].item.favorites,[])
 saved.url+='2'
 await assert.rejects(env.saveFavorite(draft,'second',true),/站点已变更/)
 assert.equal(writes.length,2)
})

test('editable prompt sequences expose source materials once and keep tasks separate',()=>{
 const {env}=fixture()
 const contents=task=>Array.from(env.planSequence(task,'指令'),m=>m.content).join('\n')
 for(const task of ['small','table']){
  assert.equal(contents(task).split('{{messages}}').length,2)
  assert.ok(contents(task).includes('{{extra}}'))
 }
 assert.match(contents('small'),/{{prior}}/)
 assert.doesNotMatch(contents('small'),/{{table}}/)
 assert.match(contents('table'),/{{table}}[\s\S]*{{locked}}/)
 assert.equal(contents('test'),'指令')
})

test('connection test and SillyTavern preserve message order and roles, omitting metadata and disabled messages',async()=>{
 const {env,c}=fixture()
 const messages=[
  {role:'system',title:'规则',content:'规则'},
  {role:'assistant',content:'略过',enabled:false},
  {role:'user',content:'  '},
  {role:'user',content:'提问'},
  {role:'assistant',content:'示例'}
 ]
 const selected=env.connectionMessages({builtins:[],custom:[{task:'test',id:'p',messages}],active:{test:'p'}})
 let sent
 c.ConnectionManagerRequestService={sendRequest:async(_,input)=>{sent=input;return {content:'test'}}}
 await env.viaST('c:A/',{profile:'p',prompt:'flat',messages:selected,stream:false,id:'job'})
 assert.deepEqual(JSON.parse(JSON.stringify(sent)),[{role:'system',content:'规则'},{role:'user',content:'提问'},{role:'assistant',content:'示例'}])
})

test('a new preset waits for a click and reveals models without a second disclosure',async()=>{
 const {env,requests}=fixture()
 const main=vm.runInNewContext('main',env)
 const all=el=>[el,...(el.children||[]).flatMap(all)]
 const find=text=>all(main).find(el=>el.textContent===text&&el.type==='button')
 env.document.createElement=()=>Object.assign(new Element(),{
  isConnected:true,contains(el){return all(this).includes(el)},
  addEventListener(){},querySelectorAll(){return []}
 })
 const fetch=env.fetch
 env.fetch=async(...args)=>{
  const res=await fetch(...args)
  if(requests.at(-1).action==='models')res.json=async()=>({models:['model-1','model-2']})
  return res
 }
 const cfg={sites:[{id:'s',name:'Test',url:'https://example.test/v1',kind:'openai',models:['cached']}],profiles:[]}
 await env.sitePanel(cfg,true,[],0)
 await find('模型预设').onclick()
 await find('＋ 新建LLM预设').onclick()
 const pulls=()=>requests.filter(x=>x.action==='models').length
 const panel=all(main).find(el=>el.className==='mm-model-panel')
 assert.equal(pulls(),0)
 assert.equal(panel.hidden,true)
 assert.ok(!all(main).some(el=>el.textContent==='选择模型'))
 await find('拉取模型').onclick()
 assert.equal(pulls(),1)
 assert.equal(panel.hidden,false)
 await find('model-2').onclick()
 assert.equal(cfg.profiles[0].model,'model-2')
 assert.equal(panel.hidden,true)
 assert.equal(pulls(),1)
 await find('拉取模型').onclick()
 assert.equal(panel.hidden,false)
 assert.equal(pulls(),2)
})

test('hidden users stay out of both task requests and recall, preserving physical positions',async()=>{
 const {env,c,requests,intercept}=fixture()
 c.chat[1].is_user=true;c.chat[1].is_system=true
 c.chat[2].is_system=true
 c.chat[3].is_user=true
 const s=await env.sync()
 for(const kind of ['small','table']){
  await env.start(s,kind,4,false,null,{from:0,preview:true})
  const b=requests.at(-1)
  assert.deepEqual(b.hiddenUsers,[1])
  assert.deepEqual(b.messages.map(x=>x.floor),[0,2,3,4])
 }
 c.chat.length=3
 await intercept(c.chat,0,null,'normal')
 assert.deepEqual(requests.findLast(b=>b.action==='cleanQuery').messages.map(m=>m.floor),[0])
 assert.deepEqual([...env.vectorDocuments({tags:[['人物','甲','主要'],['事件','渡江']],content:'渡江。'},'文档 ')],['文档 人物 甲 主要\n事件 渡江','文档 渡江。'])
})

test('tool response handling across split UTF-8 frames, ST wrappers and incomplete replies',async()=>{
 const {env}=fixture()
 const output='<Operations>INSERT|时空>地点|北城</Operations>'
 const name='submit_story_output',args=JSON.stringify({response:output})
 const frames=[args.slice(0,7),args.slice(7)].map((part,i)=>'data: '+JSON.stringify({choices:[{delta:{tool_calls:[{index:0,function:{name:i?undefined:name,arguments:part}}]}}]})+'\r\n\r\n').join('')
 const sse=body=>new Response(new ReadableStream({start(c){for(const byte of new TextEncoder().encode(body))c.enqueue(Uint8Array.of(byte));c.close()}}),{headers:{'Content-Type':'text/event-stream'}})
 await assert.rejects(env.decodeReply(sse(frames)),/截断/)
 assert.equal((await env.decodeReply(sse(frames+'data: [DONE]\n\n'))).output,output)
 for(const extra of [{content:[{type:'tool_use',name,input:{response:output}}]},{responseContent:{parts:[{functionCall:{name,args:{response:output}}}]}}]){
  assert.equal((await env.decodeReply({choices:[{message:{content:''}}],...extra})).output,output)
 }
 await assert.rejects(env.decodeReply({choices:[{message:{content:'partial'},finish_reason:'length'}]}),/截断/)
 await assert.rejects(env.decodeReply({choices:[{message:{tool_calls:[{function:{name:'other',arguments:args}}]}}]}),/工具/)
})
test('native generation goes through page fetch, a quiet task preserves both story macros',async()=>{
 const {env,intercept,macros}=fixture()
 await intercept([],0,null,'normal')
 await intercept([],0,null,'quiet')
 assert.equal(macros.memory_table(),'表格')
 assert.equal(macros.memory_recall(),'事件')
 let n=0
 env.fetch=async(url,opt)=>{
  assert.match(url,/\/api\/backends\/chat-completions\/generate$/)
  assert.equal(opt.headers.get('X-Memoir-Request'),'test')
  if(!n++)return new Response('',{status:503})
  return Response.json({choices:[{message:{content:'OK'}}]})
 }
 const out=await env.generateReply({native:{args:{messages:[]},ticket:'test',retries:1,retryDelay:0}})
 assert.equal(out.attempt,2)
 assert.equal(out.output,'OK')
})
test('native confirmation honors cancellation and escapes titles; duplicate taps do not run twice',async()=>{
 const {env,c}=fixture()
 c.Popup.show.confirm=async(_,text)=>{assert.equal(text,'&lt;title&gt;');return 0}
 assert.equal(await env.ask('<title>'),false)
 let count=0
 const b=env.button('保存',async()=>{count++;await Promise.resolve()})
 await Promise.all([b.onclick(),b.onclick()])
 assert.equal(count,1)
 assert.equal(b.disabled,false)
})

test('Alpha 14 restores only the selected chat and keeps theme global without resetting defaults',()=>{
 const {env}=fixture()
 const read=code=>vm.runInContext(code,env)
 read("saveUI('tab','manage','a');saveUI('tab','logs','b');saveUI('tone','dark','global')")
 assert.equal(read("loadUI('tab','overview','b')"),'logs')
 assert.equal(read("loadUI('tab','overview','a')"),'manage')
 assert.equal(read("loadUI('tab','overview','c')"),'overview')
 assert.equal(read("loadUI('tone','light','global')"),'dark')
 assert.equal(read("scoring({limit:0,budget:1}).limit"),0)
 assert.equal(read("scoring({budget:1}).budget"),undefined)
 assert.equal(read("sourceLabel({batchSource:true,floors:[2,4,6],range:[0,7]})"),'批次 #0–7 · 3 条来源')
})

test('Alpha 15 extracts explicit output caps only and never exposes reasoning frames',async()=>{
 const {env}=fixture()
 assert.equal(env.maxOutputError('Invalid max_tokens value, the valid range of max_tokens is [1, 8192]'),8192)
 assert.equal(env.maxOutputError('max_tokens must be less than or equal to 32000'),32000)
 assert.equal(env.maxOutputError('maximum context length 65536 for input tokens'),undefined)
 const meta={},frames=[]
 const r=await env.decodeReply({choices:[{message:{reasoning_content:'hidden',content:'正文'},finish_reason:'stop'}]},(...a)=>frames.push(a),meta)
 assert.equal(r.output,'正文');assert.equal(meta.reason,'stop')
 assert.doesNotMatch(JSON.stringify(frames),/hidden/)
 await assert.rejects(env.decodeReply({choices:[{finish_reason:'content_filter'}]}),/过滤/)
})
test('Alpha 15 adapts to explicit maximum once via the original task and does not retry context errors',async()=>{
 const {env}=fixture()
 let n=0
 env.fetch=async(url,opts)=>{
  const body=JSON.parse(opts.body)
  if(body.action==='limitRetry'){
   assert.equal(body.max,8192)
   return Response.json({id:'job',native:{ticket:'new',args:{max_tokens:8192}}})
  }
  if(!n++)return Response.json({error:'max_tokens cannot exceed 8192'},{status:400})
  assert.equal(body.max_tokens,8192)
  return Response.json({choices:[{message:{content:'OK'}}]})
 }
 const r=await env.generateReply({id:'job',native:{ticket:'test',args:{max_tokens:65536}}})
 assert.equal(r.attempt,2);assert.equal(r.output,'OK')
})

test('Alpha 16 shared limits survive manual and official edits and preserve zero',()=>{
 const {env}=fixture()
 const read=code=>vm.runInNewContext(code,env)
 assert.equal(read('scoring().tokenLimit'),4000)
 assert.equal(read('scoring().peopleLimit'),2)
 assert.equal(read('scoring().limit'),25)
 assert.equal(read('scoring({tokenLimit:0}).tokenLimit'),0)
 assert.equal(read('scoring({limit:48}).limit'),48)
})
test('Alpha 16 preview copy buttons keep message boundaries and send no model calls',async()=>{
 const {env,requests}=fixture(),copied=[]
 env.navigator={clipboard:{writeText:async s=>copied.push(s)}}
 env.container=new Element()
 const prompt='[system]\n规则\n\n[user]\n甲\n[user]\n乙'
 env.result={prompt,sequence:[{role:'system',content:'规则'},{role:'user',content:'甲\n[user]\n乙'}],cleaned:[{text:'甲'},{text:'乙'}]}
 vm.runInNewContext('previewCopies(container,result)',env)
 const [tools,parts]=env.container.children
 const before=requests.length
 for(const b of [...tools.children,...parts.children.slice(1).map(x=>x.children[1])])await b.onclick()
 assert.deepEqual(copied,[prompt,'甲\n\n乙','规则','甲\n[user]\n乙'])
 assert.equal(requests.length,before)
})

test('Alpha 17 at least one launcher survives damaged preferences and changing chat',async()=>{
 const {env,host}=fixture()
 const read=code=>vm.runInContext(code,env)
 assert.equal(read('entryPrefs().wand'),true)
 assert.equal(read('entryPrefs().float'),false)
 read("saveUI('entry',{wand:false,float:false},'global');refreshEntries()")
 assert.equal(host.children[0].hidden,false)
 env.container=new Element()
 read("entrySettings(container)")
 await env.container.children[0].children[2].onclick()
 assert.equal(read('entryPrefs().wand'),true)
 read("saveUI('entry',{wand:false,float:true},'global');uiChat='another'")
 assert.equal(read('entryPrefs().float'),true)
 assert.equal(read('entryPrefs().wand'),false)
})

test('Alpha 18 counts all admitted details exactly once and reads older recall records',()=>{
 const {env}=fixture()
 const old={chosen:[{details:[{}]},{details:[]}]}
 assert.equal(env.selectionLabel(old),'2 个事件 · 1 条细节')
 const standalone=[{details:[{},{}]},{details:[{}]}]
 assert.equal(env.selectionLabel({...old,standalone}),'2 个事件 · 4 条细节（含 3 条独立细节）')
 assert.equal(env.selectionLabel({chosen:[],standalone}),'0 个事件 · 3 条细节（含 3 条独立细节）')
})
test('Alpha 19 shows result evidence, weak fallback and detail discounts only on applicable records',()=>{
 const {env}=fixture()
 const explain=e=>{
  const el=new Element()
  env.explainScore(el,{},{...e,combined:20})
  return el.children[0].children.map(x=>x.textContent).join(' ')
 }
 assert.match(explain({backupBlocked:true}),/保底依据不足/)
 assert.match(explain({resultMatch:true}),/追问结果/)
 assert.match(explain({detailDiscount:12.5}),/细节降权 −12.50/)
 assert.doesNotMatch(explain({}),/保底依据不足|追问结果|细节降权/)
})

test('Empty sync skips query cleaning and recall, preserves table and never reuses the last macro',async()=>{
 const {env,c,requests,macros,intercept}=fixture()
 const send=env.fetch
 let empty=false,table=''
 env.fetch=async(url,opts)=>{
  const res=await send(url,opts)
  if(JSON.parse(opts.body).action==='syncNative'){
   const s=await res.json()
   res.json=()=>({...s,hasMemory:!empty,counts:empty?[0,0,1]:s.counts,tableOnly:table,nativeHide:true,until:{small:-1,table:-1}})
  }
  return res
 }
 const run=async type=>{requests.length=0;await intercept(c.chat,0,null,type);return requests.map(x=>x.action)}
 assert.deepEqual(await run('normal'),['syncNative','cleanQuery','recall'])
 assert.equal(macros.memory_recall(),'事件')
 empty=true
 assert.deepEqual(await run('normal'),['syncNative'])
 assert.equal(macros.memory_recall(),'')
 assert.equal(macros.memory_table(),'')
 table='时空 · 城中'
 for(const type of ['normal','swipe','continue']){
  assert.deepEqual(await run(type),['syncNative'])
  assert.equal(macros.memory_recall(),'')
  assert.equal(macros.memory_table(),table)
 }
 empty=false
 assert.deepEqual(await run('normal'),['syncNative','cleanQuery','recall'])
 assert.equal(macros.memory_recall(),'事件')
})
