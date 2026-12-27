import {test} from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {createHmac} from 'node:crypto'
import worker from './worker.mjs'
const db=new DatabaseSync(':memory:')
const DB={prepare(sql){
  const stmt=db.prepare(sql)
  let args=[]
  return {bind(...v){args=v;return this},run(){const results=stmt.all(...args);return {results,meta:{changes:db.prepare('select changes() as n').get().n}}},first(){return stmt.get(...args)}}
},batch(s){return s.map(v=>v.run())}}
const env={DB,META_APP_ID:'1',INSTAGRAM_ACCOUNT_ID:'2',INSTAGRAM_USERNAME:'testowner',META_APP_SECRET:'fixture',WEBHOOK_VERIFY_TOKEN:'sample',REEL_IDS:'3',CAPTURE_TEST:'true'}
const send=(path,options,e=env)=>worker.fetch(new Request('https://example.org'+path,options),e,{})
const path='/webhooks/instagram'
test('public dashboard and verification',async()=>{
  assert.match(await (await send('/',{},{})).text(),/Reel replies/)
  assert.equal((await send(path)).status,403)
  assert.equal(await (await send(path+'?hub.mode=subscribe&hub.verify_token=sample&hub.challenge=012')).text(),'012')
  assert.equal((await send(path,{method:'POST'})).status,403)
})
test('signed delivery, deduplication, gated send and no replay',async()=>{
  const body=JSON.stringify({object:'instagram',entry:[{id:'2',changes:[{field:'comments',value:{comment_id:'4',media:{id:'3'},from:{id:'5',username:'tester'},text:'Roadmap!'}}]}]})
  const headers={'X-Hub-Signature-256':'sha256='+createHmac('sha256',env.META_APP_SECRET).update(body).digest('hex')}
  assert.equal((await send(path,{method:'POST',body:body+' ',headers})).status,403)
  for(let i=0;i<2;i++)assert.equal((await send(path,{method:'POST',body,headers})).status,200)
  assert.equal(db.prepare('SELECT * FROM replies').all().length,1)
  assert.equal(db.prepare('SELECT state FROM replies').get().state,'held')
  const live={...env,CAPTURE_TEST:'false',ENABLED:'true',TEST_COMMENT_ID:'4',TEST_RECIPIENT_ID:'5',META_ACCESS_TOKEN:'dummy',GUIDE_URL:'https://docs.google.com/document/d/example/view'}
  let count=0
  globalThis.fetch=async url=>{
    if(url.includes('debug_token'))return Response.json({data:{app_id:'1',is_valid:true,expires_at:0,scopes:['instagram_basic','instagram_manage_comments','instagram_manage_messages']}})
    if(url.includes('assigned_instagram_accounts'))return Response.json({data:[{id:'2',username:'testowner'}]})
    if(url.includes('/4?'))return Response.json({id:'4',timestamp:new Date(Date.now()-1000).toISOString()})
    if(url.endsWith('/2/messages')){count++;return Response.json({message_id:'example',recipient_id:'12345'})}
    throw Error()
  }
  await worker.scheduled({},live,{})
  await worker.scheduled({},live,{})
  assert.equal(count,1)
  assert.equal(db.prepare('SELECT state FROM replies').get().state,'sent')
})

test('only a verified follower replying to an invitation receives the guide once',async()=>{
  const live={...env,CAPTURE_TEST:'false',ENABLED:'true',TEST_COMMENT_ID:'4',TEST_RECIPIENT_ID:'5',META_ACCESS_TOKEN:'dummy',GUIDE_URL:'https://docs.google.com/document/d/example/view'}
  const prev=globalThis.fetch
  const messages=[]
  let follower=null, checks=0
  globalThis.fetch=async(url,init)=>{
    if(url.includes('is_user_follow_business')){checks++;return Response.json({id:'12345',is_user_follow_business:follower})}
    if(url.endsWith('/2/messages')){messages.push(JSON.parse(init.body));return Response.json({message_id:'sent'})}
    return prev(url,init)
  }
  const deliver=async(id,stamp,opts={})=>{
    const body=JSON.stringify({object:'instagram',entry:[{id:'2',messaging:[{sender:{id},recipient:{id:'2'},timestamp:stamp,message:{mid:'m'+stamp,text:'roadmap!',...opts}}]}]})
    const headers={'X-Hub-Signature-256':'sha256='+createHmac('sha256',env.META_APP_SECRET).update(body).digest('hex')}
    const waits=[]
    const r=await worker.fetch(new Request('https://example.org'+path,{method:'POST',body,headers}),live,{waitUntil:p=>waits.push(p)})
    assert.equal(r.status,200)
    await Promise.all(waits)
  }
  const now=Date.now()
  await deliver('999',now)
  await deliver('12345',now,{is_echo:true})
  await deliver('12345',now,{text:'hello'})
  await deliver('12345',now-86400000)
  assert.equal(checks,0)
  await deliver('12345',now)
  assert.equal(messages.length,0)
  follower=false
  await deliver('12345',now+1)
  await deliver('12345',now+2)
  assert.equal(messages.length,1)
  assert.match(messages[0].message.text,/instagram\.com\/testowner/)
  assert.doesNotMatch(messages[0].message.text,/docs\.google/)
  follower=true
  await Promise.all([deliver('12345',now+3),deliver('12345',now+3)])
  await deliver('12345',now+4)
  assert.equal(messages.length,2)
  assert.deepEqual(messages[1].recipient,{id:'12345'})
  assert.ok(messages[1].message.text.includes(live.GUIDE_URL))
  assert.equal(db.prepare('SELECT state FROM requests').get().state,'delivered')
  assert.equal((await send('/',{},live)).status,200)
  assert.ok(!(await (await send('/',{},live)).text()).includes(live.GUIDE_URL))
  assert.equal((await send('/',{},{...live,GUIDE_URL:''})).status,503)
  db.exec('UPDATE requests SET opened=0; UPDATE replies SET updated=0')
  await worker.scheduled({scheduledTime:0},env,{})
  assert.equal(db.prepare('SELECT count(*) AS n FROM requests').get().n,0)
  assert.equal(db.prepare('SELECT count(*) AS n FROM replies').get().n,0)
})
test('ROADMAP tester is case-insensitive, accepts whole words only',async()=>{
  for(const [body,expected] of [['roadmap 🚀','yes'],['ROADMAP','yes'],['roadmaps','no'],['GUIDE','no']]){
    const res=await send('/preview-match',{method:'POST',headers:{origin:'https://example.org','content-length':String(Buffer.byteLength(body))},body})
    assert.equal(await res.text(),expected)
  }
})
test('owner-only permalink selection, catch-up and kill switch',async()=>{
  const auto={...env,META_ACCESS_TOKEN:'dummy',GUIDE_URL:'https://docs.google.com/document/d/example/view',CAPTURE_TEST:'false',REEL_IDS:undefined}
  const prev=globalThis.fetch
  let count=0
  globalThis.fetch=async(url,init)=>{
    if(url.includes('/media?'))return Response.json({data:[{id:'3',media_product_type:'REELS',permalink:'https://www.instagram.com/reel/abcDE/'},{id:'9',media_product_type:'FEED',permalink:'https://www.instagram.com/p/wrong/'}]})
    if(url.includes('/subscribed_apps'))return Response.json({data:[{id:'1'}]})
    if(url.includes('/3/comments?'))return Response.json({data:[{from:{id:'42',username:'visitor'},text:'roadmap!',id:'4',timestamp:new Date(Date.now()-30000).toISOString()}]})
    if(url.endsWith('/2/messages')){count++;return Response.json({message_id:'example',recipient_id:'555'})}
    return prev(url,init)
  }
  await worker.scheduled({},auto)
  assert.equal(db.prepare("SELECT active FROM launch").get().active,0)
  db.exec("UPDATE launch SET target='wrong',checked=0")
  await worker.scheduled({},auto)
  assert.equal(count,0)
  db.exec("UPDATE launch SET target='abcDE',checked=0; UPDATE throttle SET until_ms=0")
  await worker.scheduled({},auto)
  assert.equal(db.prepare("SELECT media FROM launch").get().media,'3')
  assert.equal(count,1)
  await worker.scheduled({},auto)
  assert.equal(count,1)
  assert.match(await (await send('/',{},auto)).text(),/Public replies enabled/)
  assert.match(await (await send('/',{},{...auto,ENABLED:'false'})).text(),/Automatic DMs off/)
})
test('explicit subscription command registers both fields exactly once',async()=>{
  const auto={...env,META_ACCESS_TOKEN:'dummy',GUIDE_URL:'https://docs.google.com/document/d/example/view',CAPTURE_TEST:'false',REEL_IDS:undefined}
  const prev=globalThis.fetch
  let calls=0
  globalThis.fetch=async(url,init)=>{
    if(url.includes('subscribed_apps')){
      if(init.method==='POST'){
        calls++
        assert.equal(new URLSearchParams(init.body).get('subscribed_fields'),'comments,messages')
        return Response.json({success:true})
      }
      return Response.json({data:calls?[{id:'1',subscribed_fields:['comments','messages']}]:[]})
    }
    return prev(url,init)
  }
  db.exec("UPDATE launch SET target='',media='',active=0,checked=0,sync='subscribe'")
  await worker.scheduled({},auto)
  assert.match(db.prepare('SELECT sync FROM launch').get().sync,/^registered readback:confirmed fields:comments,messages/)
  db.exec("UPDATE launch SET checked=0")
  await worker.scheduled({},auto)
  assert.equal(calls,1)
})
