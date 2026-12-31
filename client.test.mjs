import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import {readFileSync} from 'node:fs'
const file=JSON.parse(readFileSync(new URL('./manifest.json',import.meta.url)))
const js=readFileSync(new URL('./'+file.js,import.meta.url),'utf8')
class Element{
 children=[];dataset={};classList={toggle(){},add(){}}
 prepend(el){this.children.unshift(el)}
 append(...els){this.children.push(...els)}
 replaceChildren(...els){this.children=els}
 showModal(){this.open=true}
 close(){this.open=false;this.onclose()}
}
function fixture(){
 const host=new Element(),body=new Element(),macros={},events={},requests=[]
 const c={
  chatMetadata:{integrity:'one',memoirOn:true,memoirHide:true},
  chat:Array.from({length:27},(_,i)=>({name:'甲',mes:'第'+(i+1)+'层'})),
  characterId:0,characters:[{avatar:'test'}],getCurrentChatId:()=> 'test',
  registerMacro:(k,v)=>{macros[k]=v},eventSource:{on:(k,v)=>{events[k]=v}},
  eventTypes:{CHAT_CHANGED:'switch',GENERATION_ENDED:'end'},getRequestHeaders:()=>({})
 }
 const env={
  document:{createElement:()=>new Element(),body,querySelector:()=>host},
  SillyTavern:{getContext:()=>c},clearTimeout,setTimeout,console:{warn(){}},
  async fetch(url,opts){
   assert.equal(url,'/api/plugins/st-memoir/rpc')
   const b=JSON.parse(opts.body)
   requests.push(b)
   const payload={
    config:{ver:file.version,config:{assign:{},period:{table:10,small:20,large:100}}},
    sync:{revision:0,until:{small:20,table:10,large:0},counts:[1,1,0],fork:null,len:27},
    recall:{yaml:'事件',table:'表格',until:{small:20}},
    demo:{chosen:[],channels:[],yaml:''}
   }
   return {ok:true,json:async()=>payload[b.action]}
  }
 }
 vm.runInNewContext(js,env)
 return {env,c,events,requests,macros,host,body,intercept:env[file.generate_interceptor]}
}
test('registers launcher, settings, offline demo and both macros',async()=>{
 const {macros,host,body,requests}=fixture()
 assert.equal(macros.memory_table(),'')
 assert.equal(macros.memory_recall(),'')
 await host.children[0].onclick()
 assert.deepEqual(requests.map(x=>x.action),['config','sync'])
 const dialog=body.children[0]
 assert.equal(dialog.open,true)
 assert.equal(dialog.children[2].children[0].children[0].textContent,'当前聊天　·　27 楼')
 await dialog.children[0].children[1].onclick()
 assert.equal(requests.at(-1).action,'demo')
})
test('hide only through 15 out of 20 summarized, preserve source and unsummarized',async()=>{
 const {c,intercept,macros,requests,events}=fixture()
 const core=structuredClone(c.chat)
 await intercept(core,0,null,'normal')
 assert.equal(core[0].mes,'第16层')
 assert.equal(core.length,12)
 assert.equal(c.chat.length,27)
 assert.equal(requests.at(-1).query,'甲 第25层\n甲 第26层\n甲 第27层')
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
 assert.equal(c.chat.length,27)
 const core=c.chat.slice(1)
 await intercept(core)
 assert.equal(core.length,26)
 env.fetch=async()=>({status:404})
 const copy=c.chat.slice()
 await intercept(copy)
 assert.equal(copy.length,27)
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
 assert.equal(core.length,27)
 assert.equal(macros.memory_recall(),'')
})
