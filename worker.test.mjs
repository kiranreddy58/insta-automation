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
  const body=JSON.stringify({object:'instagram',entry:[{id:'2',changes:[{field:'comments',value:{comment_id:'4',media:{id:'3'},from:{id:'5',username:'tester'},text:'Guide!'}}]}]})
  const headers={'X-Hub-Signature-256':'sha256='+createHmac('sha256',env.META_APP_SECRET).update(body).digest('hex')}
  assert.equal((await send(path,{method:'POST',body:body+' ',headers})).status,403)
  for(let i=0;i<2;i++)assert.equal((await send(path,{method:'POST',body,headers})).status,200)
  assert.equal(db.prepare('SELECT * FROM replies').all().length,1)
  assert.equal(db.prepare('SELECT state FROM replies').get().state,'held')
  const live={...env,CAPTURE_TEST:'false',ENABLED:'true',TEST_COMMENT_ID:'4',TEST_RECIPIENT_ID:'5',META_ACCESS_TOKEN:'dummy',REPLY_TEXT:'sample'}
  let count=0
  globalThis.fetch=async url=>{
    if(url.includes('debug_token'))return Response.json({data:{app_id:'1',is_valid:true,expires_at:0,scopes:['instagram_basic','instagram_manage_comments','instagram_manage_messages']}})
    if(url.includes('assigned_instagram_accounts'))return Response.json({data:[{id:'2',username:'testowner'}]})
    if(url.includes('/4?'))return Response.json({id:'4',timestamp:new Date(Date.now()-1000).toISOString()})
    if(url.endsWith('/2/messages')){count++;return Response.json({message_id:'example'})}
    throw Error()
  }
  await worker.scheduled({},live,{})
  await worker.scheduled({},live,{})
  assert.equal(count,1)
  assert.equal(db.prepare('SELECT state FROM replies').get().state,'sent')
})
