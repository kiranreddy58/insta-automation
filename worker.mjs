function config(e                    = {}) {
  const get = (key       , fallback='') => (e[key] ?? fallback).trim()
  const flag = (key       , fallback=false) => {
    const value = get(key, String(fallback))
    if (!['true','false'].includes(value)) throw Error('Invalid flag')
    return value === 'true'
  }
  const list = (key       , fallback='') => get(key,fallback).split(',').map(s=>s.trim()).filter(Boolean)
  const c = {
    app:get('META_APP_ID',''), account:get('INSTAGRAM_ACCOUNT_ID',''),
    username:get('INSTAGRAM_USERNAME','').toLowerCase(),
    version:get('GRAPH_VERSION','v27.0'), token:get('META_ACCESS_TOKEN'),
    secret:get('META_APP_SECRET'), verify:get('WEBHOOK_VERIFY_TOKEN'),
    enabled:flag('ENABLED'), capture:flag('CAPTURE_TEST'), live:flag('PUBLIC_SEND'),
    testId:get('TEST_COMMENT_ID'), recipient:get('TEST_RECIPIENT_ID'),
    reels:list('REEL_IDS'), keywords:list('KEYWORDS','GUIDE'), mode:get('MATCH_MODE','word'),
    fold:flag('CASE_INSENSITIVE',true), reply:get('REPLY_TEXT'),
    path:get('DB_PATH','./data/comments.sqlite'), port:Number(get('PORT','3000')), host:get('HOST','127.0.0.1')
  }
  if (![c.app,c.account,...c.reels].every(id=>/^\d+$/.test(id)) || !/^v\d+\.0$/.test(c.version)
    || !c.username || !c.keywords.length || !['exact','word','contains'].includes(c.mode) || !c.path)
    throw Error('Invalid settings')
  if (c.capture && c.live) throw Error('Conflicting modes')
  if (c.enabled && (!c.token || !c.reply || c.reply.includes('example.invalid') || !c.reels.length ||
    c.capture || (c.live ? !!(c.testId || c.recipient) : ![c.testId,c.recipient].every(id=>/^\d+$/.test(id)))))
    throw Error('Unsafe sending configuration')
  return c
}
                                              







const array=(input        )      =>Array.isArray(input)?input:[]
const numeric=(v        )=>typeof v==='string' && /^\d+$/.test(v)
function matches(c       ,text       ) {
  const normalize=(s       )=>c.fold?s.toLowerCase():s
  const value=normalize(text.trim())
  return c.keywords.some(raw=>{
    const key=normalize(raw)
    if(c.mode==='exact') return value===key
    if(c.mode==='contains') return value.includes(key)
    const escaped=key.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')
    return new RegExp('(?<![\\p{L}\\p{N}_])'+escaped+'(?![\\p{L}\\p{N}_])','u').test(value)
  })
}

function events(c       ,body        ) {
  const result        =[]
  for(const root of array(Array.isArray(body)?body:[body])) {
    if(root?.object!=='instagram') continue
    for(const entry of array(root.entry)) {
      if(entry?.id!==c.account) continue
      for(const change of array(entry.changes)) {
        if(change?.field!=='comments') continue
        const v=change.value, author=v?.from?.id, media=v?.media?.id
        const id=v?.comment_id ?? v?.id
        if(!numeric(id)||!numeric(author)||author===c.account||!c.reels.includes(media)) continue
        if(typeof v.from.username!=='string'||!v.from.username.trim()||v.from.username.toLowerCase()===c.username) continue
        if(v.media.media_product_type && v.media.media_product_type!=='REELS') continue
        if(typeof v.text==='string' && matches(c,v.text)) result.push({id,media,author})
      }
    }
  }
  return result
}





async function graph(c       ,path       ,init            ={},auth=c.token,request=fetch) {
  if(!auth) throw Error('Missing authorization')
  const headers=new Headers(init.headers)
  headers.set('Authorization','Bearer '+auth)
  const response=await request('https://graph.facebook.com/'+c.version+'/'+path,{
    ...init,headers,redirect:'error',signal:AbortSignal.timeout(12000)
  })
  const data    =await response.json().catch(()=>null)
  const retry=response.headers.get('retry-after')
  const wait=retry && /^\d+$/.test(retry)?Number(retry)*1000:Date.parse(retry??'')-Date.now()
  return {ok:response.ok,status:response.status,data,wait:Number.isSafeInteger(wait)?wait:0}
}
const week=7*24*3600000
async function work(c       ,q      ,request=fetch,clock=Date.now) {
  const job = await q.claim(c,clock())
  if(!job) return
  function end(state       ,reason       ,delay=0) {
    return q.finish(job ,state,reason,clock(),delay)
  }
  let sending=false
  function rejected(r                                  ) {
    const code=Number.isSafeInteger(r.data?.error?.code)?r.data.error.code:0
    const reason='http_'+r.status+'_code_'+code
    const delay=Math.max(r.wait,30000*2**(job .attempts-1))
    if(r.status>=500 || r.status===408 || r.status<400)
      return sending?end('uncertain',reason):end('retry',reason,delay)
    if(r.status===401 || [190,102].includes(code)) return end('failed','authorization_'+reason,300000)
    if(r.status===429 || [4,17,32,613,80004].includes(code))
      return end('retry',reason,Math.max(60000,delay))
    if(!sending && r.data?.error?.is_transient) return end('retry',reason,delay)
    if(sending && (!code || r.data?.error?.is_transient)) return end('uncertain',reason)
    return end('failed',reason)
  }
  let info
  try { info=await graph(c,job.id+'?fields=id,timestamp',{},c.token,request) }
  catch { return end('retry','lookup_network',30000*2**(job.attempts-1)) }
  if(!info.ok || info.data?.error) return rejected(info)
  const stamp=info.data?.timestamp
  const created=typeof stamp==='string' && /^\d{4}-\d\d-\d\dT.*(Z|[+-]\d\d:?\d\d)$/.test(stamp)?Date.parse(stamp):NaN
  const now=clock()
  if(info.data?.id!==job.id || !Number.isFinite(created) || created>now) return end('failed','invalid_comment_time')
  if(now-created>=week-60000) return end('expired','outside_window')
  if(!await q.beginSend(job,now)) return
  sending=true
  let response
  try {
    response=await graph(c,c.account+'/messages',{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({recipient:{comment_id:job.id},message:{text:c.reply}})
    },c.token,request)
  } catch { return end('uncertain','send_network') }
  if(!response.ok || response.data?.error) return rejected(response)
  if(typeof response.data?.message_id!=='string'||!response.data.message_id) return end('uncertain','no_message_id')
  await q.remember(response.data.recipient_id,clock())
  return end('sent','accepted')
}

const permissions=['instagram_basic','instagram_manage_comments','instagram_manage_messages']
async function verify(c       ,request=fetch) {
  if(!c.secret || !c.token) throw Error('Missing credentials')
  const debug=await graph(c,'debug_token?input_token='+encodeURIComponent(c.token),{},c.app+'|'+c.secret,request)
  const d=debug.data?.data
  if(!debug.ok || !d) throw Error('Debug request failed')
  const validTime=(v        )=>typeof v==='number' && (v===0 || v>Date.now()/1000)
  const grants=permissions.filter(p=>Array.isArray(d.scopes)&&d.scopes.includes(p))
  const dataExpiry=d.data_access_expires_at ?? d.data_access_expiration_time
  const result={
    valid:d.is_valid===true, appMatches:String(d.app_id)===c.app,
    appId:/^\d+$/.test(String(d.app_id))?String(d.app_id):null,
    type:['USER','SYSTEM_USER','APP','PAGE','BUSINESS_INTEGRATION_SYSTEM_USER'].includes(d.type)?d.type:'other/unknown',
    expiresAt:Number.isSafeInteger(d.expires_at)?d.expires_at:null,
    dataAccessExpiresAt:Number.isSafeInteger(dataExpiry)?dataExpiry:null,
    grantedRequested:grants, accountMatches:false, ready:false
  }
  if(!result.valid || !result.appMatches) return result
  let after=''
  for(let page=0;page<100;page++){
    const r=await graph(c,'me/assigned_instagram_accounts?fields=id,username'+after,{},c.token,request)
    if(!r.ok || !Array.isArray(r.data?.data)) break
    if(r.data.data.some((a    )=>a.id===c.account && a.username?.toLowerCase()===c.username)) {
      result.accountMatches=true
      break
    }
    const paging=r.data.paging
    if(!paging?.next || !paging?.cursors?.after) break
    after='&after='+encodeURIComponent(paging.cursors.after)
  }
  result.ready=result.accountMatches && grants.length===permissions.length && validTime(d.expires_at)
    && (dataExpiry==null || validTime(dataExpiry))
  return result
}




const escape=(s       )=>s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')

function dashboard(c       ) {
  const nonce=crypto.randomUUID()
  const example=escape(c.keywords[0])
  const html=`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Reel replies · Automation</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f7f7fb;color:#212032;font:15px/1.5 system-ui,sans-serif}
main,header{max-width:960px;margin:auto;padding:0 5%}header,section,form,footer{display:flex;align-items:center;justify-content:space-between;gap:12px}
header{height:78px;border-bottom:1px solid #dfdee9}strong{display:flex;align-items:center;gap:10px;font-size:18px;letter-spacing:-.5px}
svg{background:linear-gradient(135deg,#6340d3,#e34794 65%,#ff9d4d);border-radius:11px;padding:7px}
small{color:#08714e;font-weight:600;background:#def6ed;border-radius:30px;padding:5px 12px}
section{margin:36px 0 26px}h1,h2,p{margin:0}h1{font-size:clamp(26px,5vw,36px);letter-spacing:-1.4px}h2{font-size:18px;margin-bottom:8px}p,footer{color:#69677b}
aside{background:#eeecf6;border-radius:8px;padding:7px 12px;font-weight:600;font-size:13px}
article{background:white;border:1px solid #e4e3ed;border-radius:18px;padding:24px;margin-bottom:18px}
form{margin:20px 0 12px}input,button{padding:13px 16px;border-radius:10px;font:inherit}
input{min-width:0;flex:1;border:1px solid #ceccdf}button{cursor:pointer;background:#6542d6;color:white;font-weight:600;border:0}button:hover{background:#5030b5}
output{display:block;padding:14px;background:#f5f2ff;color:#5435ae;border-radius:10px}
details{padding:14px 0;border-bottom:1px solid #eeedf4}details:last-child{border:0;padding-bottom:0}
summary{cursor:pointer;font-weight:550}details p{margin-top:10px}code{overflow-wrap:anywhere}footer{font-size:13px;margin-bottom:28px}a{color:#5b3ac3}
@media(max-width:550px){section,form{align-items:stretch;flex-direction:column}aside{align-self:start}article{padding:18px}header{height:64px}}
</style></head><body>
<header><strong><svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2"><path d="M21 11a9 9 0 0 1-13 8l-5 2 1-6a9 9 0 1 1 17-4Z"/><path d="M8 10h8m-8 4h5"/></svg>Automation</strong><small>● Server online</small></header>
<main><section><div><h1>Reel replies</h1><p>Instagram · Comment to DM</p></div>
<aside>${c.enabled?(c.live?'Public replies enabled':'Restricted test enabled'):(c.capture?'Capture only':'Automatic DMs off')}</aside></section>
<article><h2>Test a comment</h2><p>Try a keyword like <b>${example}</b>. This checks the text only and never sends a DM.</p>
<form><input aria-label="Sample comment" required maxlength="1500" value="${example}"><button>Check match</button></form>
<output aria-live="polite">Ready to test · ${escape(c.mode)} match · ${c.fold?'case insensitive':'case sensitive'}</output></article>
<article><h2>How it works</h2><p>Comment <b>ROADMAP</b> on the featured Reel. When replies are on, you’ll receive a profile link. Follow the account and reply <b>ROADMAP</b> in the chat. After Instagram confirms your follow, you’ll receive the guide. This tester never sends messages.</p></article><footer>Cloudflare Workers · ${escape(c.version)} <a href="/healthz">Server health</a> · <a href="/privacy">Privacy & deletion</a></footer></main>
<script nonce="${nonce}">
document.querySelector('form').onsubmit=async event=>{
  event.preventDefault()
  const out=document.querySelector('output')
  try {
    const response=await fetch('/preview-match',{method:'POST',headers:{'Content-Type':'text/plain'},body:document.querySelector('input').value})
    if(!response.ok)throw Error()
    out.textContent=(await response.text()==='yes'?'Keyword matched.':'No keyword matched.')+' No DM was sent.'
  } catch {out.textContent='Check failed. Make sure the local server is running.'}
}
</script></body></html>`
  return {html,nonce}
}

const enc=new TextEncoder()
const digest=async s=>new Uint8Array(await crypto.subtle.digest('SHA-256',enc.encode(s)))
async function equal(a,b){
  const x=await digest(a),y=await digest(b)
  let diff=0
  for(let i=0;i<32;i++) diff|=x[i]^y[i]
  return diff===0
}
const text=(message,status=200)=>new Response(message,{status,headers:{'Cache-Control':'no-store'}})
const deny=()=>text('Forbidden',403)
const day=86400000
const followURL=c=>'https://www.instagram.com/'+c.username+'/'
const intro=c=>'Thanks for asking for the AI roadmap! Follow @'+c.username+' here: '+followURL(c)+' Then reply ROADMAP in this chat so I can check and send the guide. Already following? Just reply ROADMAP.'
function campaign(env) {
  const c=config({...env,META_APP_ID:env.META_APP_ID||'0',INSTAGRAM_ACCOUNT_ID:env.INSTAGRAM_ACCOUNT_ID||'0',INSTAGRAM_USERNAME:env.INSTAGRAM_USERNAME||'unset',KEYWORDS:'ROADMAP',MATCH_MODE:'word',CASE_INSENSITIVE:'true',REPLY_TEXT:'Follow to request the guide'})
  c.guide=env.GUIDE_URL||''
  c.reply=intro(c)
  if(c.enabled && (!/^https:\/\/docs\.google\.com\/document\/d\/[\w-]+\/(edit|view|preview)(\?[^\s]*)?$/.test(c.guide) || !/^[a-z0-9._]+$/.test(c.username) || !c.verify || !c.secret || c.account==='0' || c.app==='0' || c.reels.length!==1)) throw Error('Incomplete campaign')
  return c
}
async function identify(c,id){
  const bytes=await digest(JSON.stringify([c.secret,c.account,c.reels,c.live,id]))
  return Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('')
}
async function remember(c,db,recipientId,now){
  if(!numeric(recipientId)||recipientId===c.account)return
  const who=await identify(c,recipientId)
  await db.prepare("INSERT OR IGNORE INTO requests(who,opened,state) VALUES(?,?,'waiting')").bind(who,now).run()
}
async function replyToRequest(c,db,event){
  const id=event?.sender?.id, msg=event?.message, rawTime=Number(event?.timestamp)
  const stamp=rawTime<100000000000?rawTime*1000:rawTime
  const now=Date.now()
  if(!numeric(id)||id===c.account||event?.recipient?.id!==c.account||msg?.is_echo||msg?.is_deleted||!msg?.mid||
    typeof msg.text!=='string'||!/^roadmap[.!\s]*$/i.test(msg.text.trim())||
    !Number.isSafeInteger(stamp)||stamp>now+60000||now-stamp>=day-60000)return
  const who=await identify(c,id)
  const claim=await db.prepare("UPDATE requests SET state='checking',last_event=? WHERE who=? AND opened<=? AND opened>? AND last_event<? AND (state='waiting' OR (state='checking' AND last_event<?)) RETURNING reminded").bind(stamp,who,stamp,now-7*day,stamp,now-120000).first()
  if(!claim)return
  const update=async(state,remind=0)=>db.prepare("UPDATE requests SET state=?,reminded=MAX(reminded,?) WHERE who=? AND last_event=?").bind(state,remind,who,stamp).run()
  let profile
  try{
    if(!(await verify(c)).ready)return update('waiting')
    profile=await graph(c,id+'?fields=is_user_follow_business')
  }catch{return update('waiting')}
  const follows=profile.data?.is_user_follow_business
  if(!profile.ok || profile.data?.error || typeof follows!=='boolean' || (profile.data.id && profile.data.id!==id) || Date.now()-stamp>=day-30000)return update('waiting')
  if(!follows&&claim.reminded)return update('waiting')
  const message=follows?'Here’s your AI Beyond Chatbots roadmap, including the research prompt and exercise: '+c.guide:
    'I can’t see your follow yet. Follow @'+c.username+' at '+followURL(c)+' and reply ROADMAP again in a moment.'
  const lock=await update('sending',follows?0:1)
  if(lock.meta.changes!==1)return
  let sent
  try{
    sent=await graph(c,c.account+'/messages',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({recipient:{id},message:{text:message}})})
  }catch{return update('uncertain')}
  if(sent.ok && sent.data?.message_id && !sent.data.error)return update(follows?'delivered':'waiting')
  return update(sent.status>=400 && sent.status<500 && sent.status!==408 && sent.data?.error?'waiting':'uncertain')
}
async function followUps(c,db,data){
  for(const root of array(Array.isArray(data)?data:[data])){
    if(root?.object!=='instagram')continue
    for(const entry of array(root.entry)){
      if(entry?.id!==c.account)continue
      for(const event of array(entry.messaging)){
        if(!event?.message?.text || event.message.is_echo)continue
        await replyToRequest(c,db,event)
      }
    }
  }
}
async function cleanup(db){
  const before=Date.now()-30*day
  await db.batch([db.prepare('DELETE FROM requests WHERE opened<?').bind(before),db.prepare('DELETE FROM replies WHERE updated<?').bind(before)])
}

async function storage(db){
  if(!db) throw Error('Database missing')
  await db.prepare("CREATE TABLE IF NOT EXISTS requests(who TEXT PRIMARY KEY,opened INTEGER NOT NULL,state TEXT NOT NULL,last_event INTEGER DEFAULT 0,reminded INTEGER DEFAULT 0)").run()
  await db.prepare("CREATE TABLE IF NOT EXISTS replies(id TEXT PRIMARY KEY,account TEXT,media TEXT,author TEXT,lane TEXT,rule TEXT,state TEXT,reason TEXT DEFAULT '',attempts INTEGER DEFAULT 0,updated INTEGER,due INTEGER DEFAULT 0,lease TEXT)").run()
  await db.prepare('CREATE INDEX IF NOT EXISTS ready ON replies(state,due)').run()
  await db.prepare('CREATE TABLE IF NOT EXISTS throttle(id INTEGER PRIMARY KEY,until_ms INTEGER)').run()
  await db.prepare('INSERT OR IGNORE INTO throttle VALUES(1,0)').run()
}
const rule=c=>JSON.stringify(['roadmap-v1',c.username,c.keywords,c.mode,c.fold])
function queue(db,c){
  const sql=(s,...values)=>db.prepare(s).bind(...values)
  return {
    remember:(id,now)=>remember(c,db,id,now),
    async claim(c,now){
      const lease=crypto.randomUUID()
      const results=await db.batch([
        sql("UPDATE replies SET state=CASE WHEN state='sending' THEN 'uncertain' ELSE 'pending' END,lease=NULL,reason='worker_lost' WHERE state IN ('checking','sending') AND updated<?",now-120000),
        sql("UPDATE replies SET state='checking',attempts=attempts+1,lease=?,updated=? WHERE id=(SELECT id FROM replies WHERE state IN ('pending','held') AND due<=? AND account=? AND lane=? AND rule=? AND media IN (SELECT value FROM json_each(?)) AND (lane='public' OR (id=? AND author=?)) AND (SELECT until_ms FROM throttle WHERE id=1)<=? ORDER BY due,updated LIMIT 1) RETURNING id,lease,attempts",lease,now,now,c.account,c.live?'public':'test',rule(c),JSON.stringify(c.reels),c.testId,c.recipient,now),
        sql("UPDATE throttle SET until_ms=? WHERE id=1 AND EXISTS(SELECT 1 FROM replies WHERE state='checking' AND lease=?)",now+5000,lease)
      ])
      return results[1].results[0]
    },
    async beginSend(job,now){
      const r=await sql("UPDATE replies SET state='sending',updated=? WHERE id=? AND lease=? AND state='checking' AND updated>?",now,job.id,job.lease,now-120000).run()
      return r.meta.changes===1
    },
    async finish(job,result,reason,now,delay=0){
      const state=result==='retry'?(job.attempts>=5?'failed':'pending'):result
      const statements=[sql("UPDATE replies SET state=?,reason=?,due=?,updated=?,lease=NULL,author=CASE WHEN ?='pending' THEN author ELSE NULL END WHERE id=? AND lease=?",state,reason,now+delay,now,state,job.id,job.lease)]
      if(delay) statements.push(sql('UPDATE throttle SET until_ms=max(until_ms,?) WHERE id=1',now+delay))
      await db.batch(statements)
    }
  }
}
async function drain(c,db){
  if(!c.enabled||!db||!c.secret||!c.verify)return
  await storage(db)
  const pending=await db.prepare("SELECT 1 AS found FROM replies WHERE state IN ('held','pending','checking','sending') AND due<=? LIMIT 1").bind(Date.now()).first()
  if(pending && (await verify(c)).ready) await work(c,queue(db,c))
}
async function handle(req,env,ctx){
  const url=new URL(req.url)
  if(url.pathname==='/privacy'||url.pathname==='/deletion'){
    return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Instagram automation privacy | Kiran AI Updates</title>
<style>body{margin:7vh auto;padding:0 24px;max-width:680px;color:#183047;font:17px/1.6 system-ui,sans-serif}h1,h2{line-height:1.2}a,h2{color:#086960}h2{font-size:1.25em;margin-top:2em}</style>
<main><a href="https://www.instagram.com/kiran.ai.updates/">@kiran.ai.updates</a><h1>Instagram automation privacy notice</h1><p>Effective 27 December 2026</p>
<p>Kiran AI Updates runs the Automation app to answer requests for educational guides on Instagram. Participating is optional.</p>
<h2>What happens when you request a guide</h2>
<p>Meta sends the app Instagram events. It checks the account, Reel, comment, sender and message identifiers, username, text and timestamps to recognize requests and prevent duplicate replies. A matching ROADMAP comment can trigger a private message. If you reply ROADMAP, the app asks Instagram whether you follow the account. It sends the guide only after a positive result. You can stop by leaving the conversation.</p>
<h2>What we keep</h2>
<p>Cloudflare Workers processes the events. Our D1 database keeps delivery records, including comment and media IDs, timestamps, status, retry information and a pseudonymous recipient identifier. Restricted tests may also store an Instagram user ID. We do not save message bodies, comment text or follower lists in this database. Scheduled cleanup removes request records after 30 days and delivery records 30 days after their last update.</p>
<h2>Services involved</h2>
<p>We use Meta for Instagram messaging and Cloudflare for hosting and storage. The guide opens in Google Docs. Anyone with its link can view it. We do not sell these records or use them for advertising. Meta, Google and Cloudflare manage their own service records under their respective policies.</p>
<h2 id="deletion">Access or deletion requests</h2>
<p>Send a direct message to <a href="https://www.instagram.com/kiran.ai.updates/">@kiran.ai.updates</a> from the account you used. Write “Delete my automation data” or describe your privacy question. Include the Reel link and approximate date to help locate your request. We may ask you to verify the account. Never send a password. The account owner handles these requests manually. Deleting automation records does not remove messages or comments from Instagram.</p></main></html>`,{headers:{'Content-Type':'text/html;charset=utf-8','Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'"}})
  }

  if(url.pathname==='/healthz')return text('ok')
  const c=await selected(env)
  if(url.pathname==='/' && req.method==='GET'){
    const {html,nonce}=dashboard(c)
    return new Response(html,{headers:{'Content-Type':'text/html;charset=utf-8','Cache-Control':'no-store','Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'; style-src 'unsafe-inline'; connect-src 'self'; script-src 'nonce-"+nonce+"'"}})
  }
  if(url.pathname==='/preview-match'&&req.method==='POST'){
    if(req.headers.get('origin')!==url.origin)return deny()
    if(Number(req.headers.get('content-length')||Infinity)>6000)return text('Too large',413)
    return text(matches(c,await req.text())?'yes':'no')
  }
  if(url.pathname!=='/webhooks/instagram')return text('Not found',404)
  if(req.method==='GET'){
    const p=url.searchParams
    if(!c.verify||c.verify===c.secret||c.verify===c.token||p.get('hub.mode')!=='subscribe'||!p.get('hub.challenge')||!await equal(c.verify,p.get('hub.verify_token')||''))return deny()
    return text(p.get('hub.challenge'))
  }
  if(req.method!=='POST')return text('Method not allowed',405)
  const sig=req.headers.get('x-hub-signature-256')||''
  if(!c.secret||!/^sha256=[0-9a-f]{64}$/i.test(sig))return deny()
  if(Number(req.headers.get('content-length'))>2097152)return text('Too large',413)
  const raw=await req.arrayBuffer()
  if(raw.byteLength>2097152)return text('Too large',413)
  const key=await crypto.subtle.importKey('raw',enc.encode(c.secret),{name:'HMAC',hash:'SHA-256'},false,['verify'])
  if(!await crypto.subtle.verify('HMAC',key,Uint8Array.from(sig.slice(7).match(/../g),s=>parseInt(s,16)),raw))return deny()
  let data
  try{data=JSON.parse(new TextDecoder().decode(raw))}catch{return text('Bad JSON',400)}
  if(env.DB && env.ENABLED==null && env.META_ACCESS_TOKEN && env.GUIDE_URL){
    await initLaunch(env.DB)
    await env.DB.prepare('UPDATE launch SET signed=? WHERE id=1').bind(Date.now()).run()
  }
  if(!c.enabled&&!c.capture)return text('EVENT_RECEIVED')
  if(c.account==='0'||c.app==='0'||c.username==='unset'||!c.verify||!c.reels.length)return text('Setup incomplete',503)
  if(c.enabled){
    await storage(env.DB)
    ctx.waitUntil(followUps(c,env.DB,data))
  }
  const rows=events(c,data).filter(v=>c.capture||c.live||(v.id===c.testId&&v.author===c.recipient))
  if(rows.length){
    await storage(env.DB)
    await storeRows(env.DB,c,rows)
    if(c.enabled)ctx.waitUntil(drain(c,env.DB))
  }
  return text('EVENT_RECEIVED')
}

// A single owner-only control row. No HTTP route writes launch settings.
async function initLaunch(db){
  await db.prepare("CREATE TABLE IF NOT EXISTS launch(id INTEGER PRIMARY KEY CHECK(id=1), target TEXT DEFAULT '',media TEXT DEFAULT '',active INTEGER DEFAULT 0,checked INTEGER DEFAULT 0,status TEXT DEFAULT 'pending',signed INTEGER DEFAULT 0,sync TEXT DEFAULT '',started INTEGER DEFAULT 0)").run()
  await db.prepare("INSERT OR IGNORE INTO launch(id) VALUES(1)").run()
}
async function selected(env){
  if(!env.DB || env.ENABLED!=null || env.CAPTURE_TEST==='true' || env.REEL_IDS)return campaign(env)
  let row;try{row=await env.DB.prepare("SELECT media FROM launch WHERE id=1 AND active=1 AND media<>'' AND target<>''").first()}catch{return campaign(env)}
  return row?.media ? campaign({...env,ENABLED:'true',PUBLIC_SEND:'true',REEL_IDS:row.media}) : campaign(env)
}
const apiStatus=r=>r.ok?'ok':'http'+r.status+'_'+(Number(r.data?.error?.code)||0)
async function checkLaunch(env,now){
  const db=env.DB, c=campaign(env)
  await initLaunch(db)
  const row=await db.prepare('SELECT * FROM launch WHERE id=1').first()
  if(!row || row.active || row.checked>now-45000 || (!row.target && row.checked && row.sync!=='subscribe' && row.checked>now-900000))return
  const status=[]
  let media=''
  try{
    const v=await verify(c)
    status.push(v.valid?'valid':'invalid',v.appMatches?'app-ok':'wrong-app',v.accountMatches?'owner-ok':'owner-missing',v.grantedRequested.length+'-grants',v.ready?'verified':'blocked')
    const list=await graph(c,c.account+'/media?fields=id,permalink,media_product_type,timestamp&limit=12')
    status.push('media:'+apiStatus(list))
    const subs=await graph(c,c.account+'/subscribed_apps')
    const app=array(subs.data?.data).find(a=>String(a.id)===c.app)
    status.push('subscription:'+(app?'yes':subs.ok?'not-listed':apiStatus(subs)))
    // Only an explicit, one-time owner command in private D1 can change the subscription.
    if(row.sync==='subscribe' && v.ready && subs.ok){
      const claim=await db.prepare("UPDATE launch SET sync='registering' WHERE id=1 AND sync='subscribe' AND active=0").run()
      if(claim.meta.changes===1){
        const fields=[...new Set([...array(app?.subscribed_fields).filter(s=>typeof s==='string'&&/^[a-z_]+$/.test(s)),'comments','messages'])]
        const post=await graph(c,c.account+'/subscribed_apps',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({subscribed_fields:fields.join(',')}).toString()})
        const registered=post.ok && post.data?.success===true
        const check=await graph(c,c.account+'/subscribed_apps')
        const entry=array(check.data?.data).find(a=>String(a.id)===c.app)
        const summary=(registered?'registered':'failed:'+apiStatus(post))+' readback:'+(entry?'confirmed':check.ok?'unlisted':apiStatus(check))+' fields:'+array(entry?.subscribed_fields).filter(s=>['comments','messages'].includes(s)).join(',')
        await db.prepare("UPDATE launch SET sync=? WHERE id=1 AND sync='registering'").bind(summary).run()
      }
    }
    if(!row.target && Array.isArray(list.data?.data))status.push('reels:'+list.data.data.filter(x=>x.media_product_type==='REELS').length)
    if(row.target && v.ready && (app || row.sync.startsWith('registered ')) && list.ok && /^[A-Za-z0-9_-]{5,32}$/.test(row.target)){
      const item=array(list.data?.data).find(m=>m.media_product_type==='REELS' && numeric(m.id) && typeof m.permalink==='string' && m.permalink.split('/').filter(Boolean).at(-1)===row.target)
      if(item){
        const probe=await graph(c,item.id+'/comments?fields=id&limit=1')
        status.push('comments:'+apiStatus(probe))
        if(probe.ok && Array.isArray(probe.data?.data)){
          campaign({...env,ENABLED:'true',PUBLIC_SEND:'true',REEL_IDS:item.id})
          media=item.id
        }
      }else status.push('waiting-for-reel')
    }
  }catch(e){status.push(e?.message==='Debug request failed'?'token-check-failed':'check-failed')}
  await db.prepare('UPDATE launch SET checked=?,status=?,media=?,active=?,started=? WHERE id=1 AND target=? AND active=0').bind(now,status.join(' '),media,media?1:0,media?now:0,row.target).run()
}
async function storeRows(db,c,rows){
  for(let i=0;i<rows.length;i+=30)await db.batch(rows.slice(i,i+30).map(v=>db.prepare('INSERT OR IGNORE INTO replies(id,account,media,author,lane,rule,state,updated) VALUES(?,?,?,?,?,?,?,?)').bind(v.id,c.account,v.media,c.live?null:v.author,c.live?'public':'test',rule(c),c.capture?'held':'pending',Date.now())))
}
async function recoverComments(c,db,now){
  const row=await db.prepare('SELECT * FROM launch WHERE id=1 AND active=1 AND media=?').bind(c.reels[0]).first()
  if(!row || now-row.started>7*day || (now-row.started>3600000 && now-row.checked<15*60000))return
  const page=await graph(c,row.media+'/comments?fields=id,from,text,timestamp&limit=100')
  const values=array(page.data?.data)
  const changes=values.filter(v=>!v.parent_id && Date.parse(v.timestamp)>now-week+60000).map(v=>({field:'comments',value:{...v,media:{id:row.media,media_product_type:'REELS'}}}))
  const rows=events(c,{object:'instagram',entry:[{id:c.account,changes}]})
  await storeRows(db,c,rows)
  await db.prepare('UPDATE launch SET sync=?,checked=? WHERE id=1 AND media=?').bind(apiStatus(page)+' read '+values.length+' matched '+rows.length,now,row.media).run()
}
async function scheduled(event,env){
  if(!env.DB)return
  const now=Date.now()
  await storage(env.DB)
  const clean=new Date(event?.scheduledTime??now).getUTCMinutes()===0
  if(clean)await cleanup(env.DB)
  const managed=env.ENABLED==null && !env.REEL_IDS && env.CAPTURE_TEST!=='true' && env.META_ACCESS_TOKEN && env.META_APP_SECRET && env.GUIDE_URL
  if(managed)await checkLaunch(env,now)
  if(!managed && env.ENABLED!=='true')return
  const c=await selected(env)
  if(!c.enabled)return
  if(managed)await recoverComments(c,env.DB,now).catch(()=>{})
  await drain(c,env.DB)
}

export default {
  async fetch(req,env,ctx){try{return await handle(req,env,ctx)}catch{return text('Service unavailable',503)}},
  scheduled
}
