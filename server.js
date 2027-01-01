'use strict'
const http=require('node:http')
const Strain=require('./game/strain')
const Lab=require('./game/sim'),store=require('./store'),{WebSocketServer}=require('./ws'),{randomBytes,randomUUID}=require('node:crypto')
const port=Number(process.env.PORT||8451)
const origins=new Set((process.env.ALLOWED_ORIGINS||'').split(',').map(s=>s.trim()).filter(Boolean).map(s=>{
 const u=new URL(s)
 if(!(/^https:$/.test(u.protocol)||(u.protocol==='http:'&&['localhost','127.0.0.1'].includes(u.hostname)))||u.pathname!=='/'||u.username||u.password||u.search||u.hash)throw Error('Invalid ALLOWED_ORIGINS')
 return u.origin
}))
if(!origins.size)throw Error('Set ALLOWED_ORIGINS to the public game origin')
const server=http.createServer((req,res)=>{
 if(req.url==='/health')return res.writeHead(200,{'Content-Type':'text/plain'}).end('ok')
 res.writeHead(404).end()
})
const rooms=new Map(),wss=new WebSocketServer({noServer:true,maxPayload:2048})
server.on('upgrade',(req,socket,head)=>{
 try{if(!req.headers.origin||!origins.has(req.headers.origin)||wss.clients.size>=256||req.url!=='/')return socket.destroy()
 wss.handleUpgrade(req,socket,head,c=>wss.emit('connection',c,req))}catch{socket.destroy()}})
const send=(s,data)=>{if(s?.readyState===1)s.send(JSON.stringify(data))}
const validToken=t=>typeof t==='string'&&/^[a-f0-9]{64}$/.test(t)
const rand=n=>randomBytes(n).toString('hex')
function completeProfile(a){
 return typeof a.name==='string'&&a.name.length<=12&&/[\p{L}\p{N}]/u.test(a.name)&&
  !/[\x00-\x1f\x7f<>\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/.test(a.name)&&
  [a.face,a.hair,a.color].every((v,i)=>Number.isInteger(v)&&v>=0&&v<(i===2?5:4))
}
function skin(a){
 let idx=(v,max)=>Number.isInteger(v)&&v>=0&&v<=max?v:0
 return {name:String(a.name||'Subject').replace(/[\x00-\x1f<>\u202a-\u202e]/g,'').trim().slice(0,12)||'Subject',num:String(a.num||'').replace(/\D/g,'').slice(0,3).padStart(3,'0'),face:idx(a.face,3),hair:idx(a.hair,3),color:idx(a.color,4)}}
function create(code,publicMatch){
 let r={uid:randomUUID(),code,publicMatch,startAt:0,created:new Date().toISOString(),rev:0,g:Lab.game(),seats:new Map(),lastSave:0,lastFrame:0}
 rooms.set(code,r);return r}
function save(r){if(r.publicMatch&&!r.g.run)return
 r.lastSave=Date.now();store.save(r)}
function live(r){return [...r.seats.values()].filter(s=>s.ws)}
// One shared difficulty for the whole room. Keep only bounded, in-memory
// adjustments, never scores or identities in the public match snapshot.
const ratings=new Map()
function recordEscape(r,won){
 if(r.rated)return
 r.rated=true
 for(const s of r.seats.values()){
  const value=Lab.nextPressure(ratings.get(s.key)??0,won)
  ratings.delete(s.key);ratings.set(s.key,value)
  if(ratings.size>1024)ratings.delete(ratings.keys().next().value)
 }
}
function launch(r){
 const team=live(r)
 r.g.pressure=team.reduce((sum,s)=>sum+(ratings.get(s.key)??0),0)/team.length
 Lab.act(r.g,r.g.host,{type:'start'})
 Strain.start(r)
 for(const s of live(r))Strain.identify(r,s,send)
 save(r)
}
// One open public lobby per server. New arrivals do not extend the countdown.
function match(r,now){
 if(!r.publicMatch||r.g.run||r.closed)return
 const n=r.seats.size
 if(n<2)r.startAt=0
 else{
  if(!r.startAt)r.startAt=now+10000
  if((n===8||now>=r.startAt)&&[...r.seats.values()].every(s=>s.ws?.readyState===1)){
   launch(r)
  }
 }
 r.wait=r.startAt?Math.max(0,Math.ceil((r.startAt-now)/1000)):null
}
function host(r){
 if(!r.seats.get(r.g.host)?.ws)r.g.host=live(r)[0]?.id||''
 if(!r.g.run)for(let p of Object.values(r.g.players))if(p.id===r.g.host)p.ready=true}
function publish(r,force=false){
 let now=Date.now()
 if(!force&&(!r.g.run||r.g.end)&&now-r.lastFrame<1000)return
 r.lastFrame=now
 let payload=JSON.stringify({g:r.g,stamp:now,cloud:store.state(),wait:r.publicMatch&&!r.g.run?r.wait:undefined})
 for(let s of live(r))if(s.ws.readyState===1&&s.ws.bufferedAmount<45000)s.ws.send(payload)}
function drop(r,s){
 if(s.ws||!r.seats.has(s.id))return
 let p=r.g.players[s.id]
 if(!r.g.run){r.seats.delete(s.id);delete r.g.players[s.id]}
 else if(!r.g.end&&p.state!=='out'){p.state='left';s.expires=Infinity}
 s.expired=true;host(r)
 if(!live(r).length&&![...r.seats.values()].some(a=>!a.expired)){
 r.closed=true;rooms.delete(r.code)}
 if(!r.g.end)save(r)
 match(r,Date.now());publish(r,true)}
function disconnect(r,s,leave){
 delete s.lab
 s.ws=null;let p=r.g.players[s.id];p.connected=false;p.running=false;p.ready=false
 s.expires=Date.now()+(r.g.run?45000:12000)
 host(r)
 if(leave||r.g.end||(r.publicMatch&&!r.g.run))drop(r,s)
 else publish(r,true)}
function canStart(r){
 return r.seats.size>=2&&live(r).length===r.seats.size&&Object.values(r.g.players).every(p=>p.ready)}
function action(r,s,a){
 let g=r.g,p=g.players[s.id],now=Date.now()
 if(!p||g.end)return
 if(!g.run){
 if(r.publicMatch)return
 if(a.type==='ready'&&g.host!==p.id)p.ready=a.ready===true
 if(a.type==='start'&&g.host===p.id&&canStart(r))launch(r)
 publish(r,true);return}
 if(p.state==='left'||p.state==='out')return
 if(a.type==='strike'){
  if(Strain.strike(r,s,a,send)){save(r);publish(r,true)}
  return
 }
 if(a.type==='vote'){
  if(Strain.vote(r,s,a)){save(r);publish(r,true)}
  return
 }
 if(a.type==='labOpen'||a.type==='labSubmit'){
  if(Strain.action(r,s,a,send)){save(r);publish(r,true)}
  return
 }
 if(a.type==='use'&&a.i===Lab.EXIT&&p.id===r.agent)return
 if(a.type==='ping'&&now>(s.pingAt||0)&&p.state!=='out'&&g.t>=10){
 s.pingAt=now+3800;g.call={who:p.id,kind:p.state==='held'?2:a.kind===1?1:0,x:p.x,z:p.z,until:g.t+9};return}
 if(a.type==='move'){
 if(![a.x,a.z,a.yaw,a.pitch??0].every(Number.isFinite))return
 // Echo the processed input number even on a rejected move. The client compares
 // against that specific prediction instead of its newer, in-flight position.
 if(Number.isSafeInteger(a.seq)&&a.seq>0)p.moveSeq=a.seq
 // Allow several delayed updates to arrive together, keeping each individual
 // segment short and validating the route and sustained speed as before.
 let d=Lab.dist(p,a);s.budget=Math.min(Lab.SPRINT*.3,s.budget+(now-s.moveAt)*Lab.SPRINT*1.065/1000);s.moveAt=now
 if(d>=2.2||d>s.budget+.08||!Lab.sight(p,a))return
 s.budget=Math.max(0,s.budget-d)
 }
 if(!['move','use','grab','fault'].includes(a.type))return
 if(a.type==='use'&&(!Number.isInteger(a.i)||!Lab.sites[a.i]))return
 if(a.type==='grab'&&now<(s.grabAt||0))return
 if(a.type==='grab')s.grabAt=now+210
 if(a.type==='fault'&&(!Lab.choices(g).some(q=>Lab.dist(p,q)<3.7)&&!Lab.prisoners(g).some(c=>Lab.inReach(p,c))))return
 let before=g.done,held=Object.values(g.players).filter(q=>q.state==='held').length,old=p.state
 Lab.act(g,p.id,a)
 if(g.done>before){p.tasks++;Strain.repaired(r,s.id,a.i,send)}
 if(old!=='out'&&p.state==='out'){p.escaped=Math.floor(g.t);recordEscape(r,true)}
 if(a.type==='use'){
 let freed=held-Object.values(g.players).filter(q=>q.state==='held').length
 if(freed)p.rescues+=freed
 if(g.done!==before||old!==p.state||freed)save(r)}
}
wss.on('connection',(ws,req)=>{
 let room,seat,count=0,period=Date.now()
 ws.alive=true;ws.on('pong',()=>ws.alive=true);ws.on('error',()=>ws.terminate())
 const fail=error=>send(ws,{error})
 const timeout=setTimeout(()=>{if(!seat)ws.close()},11000)
 ws.on('message',async raw=>{try{
 if(Date.now()-period>1000){count=0;period=Date.now()}if(++count>70)return ws.close(1008)
 let a=JSON.parse(raw)
 if(!a||typeof a!=='object')return
 if(seat){
 if(seat.ws!==ws)return
 if(a.type==='leave'){disconnect(room,seat,true);ws.close();return}
 action(room,seat,a);return}
 if(!validToken(a.device))return fail('أعد تحميل اللعبة')
 let key=store.identity(a.device)
 if(a.type==='history'){
 if(ws.asked)return
 ws.asked=true
 try{send(ws,{history:await store.history(key)})}catch{fail('سجل الجولات غير متصل حاليًا')}
 return ws.close()}
 const search=a.type==='search'
 if(!search&&a.type!=='join')return
 if(!a.resume&&!completeProfile(a))return fail('اكتب اسمك واختار شكل شخصيتك الأول')
 let code=search?'':String(a.code||'').trim().toUpperCase()
 if(search){
  if(a.resume)return fail('طلب بحث غير صالح')
  for(const room of rooms.values()){
   if(!room.publicMatch||room.g.end)continue
   if([...room.seats.values()].some(s=>s.key===key&&!s.expired&&room.g.players[s.id].state!=='out'))
    return fail('أنت بالفعل في بحث أو جولة عامة على نفس المتصفح')
   if(!room.g.run&&room.seats.size<8)code=room.code
  }
 }
 if(!code){
  if(a.resume)return fail('انتهت مهلة الرجوع')
  if(rooms.size>=32)return fail("السيرفر ممتلئ حاليًا")
  do{code=rand(3).toUpperCase()}while(rooms.has(code));create(code,search)
 }
 let r=rooms.get(code)
 if(!r||(r.publicMatch&&!search&&(!r.g.run||!a.resume)))return fail('رمز غير صحيح أو الغرفة اتقفلت')
 let s=[...r.seats.values()].find(x=>x.key===key)
 if(s){
 if(!validToken(a.resume)||s.token!==a.resume||s.expired)return fail('اللاعب موجود بالفعل أو انتهت مهلة الرجوع')
 let old=s.ws;s.ws=ws;if(old)old.close(4001)
 }else{
 if(a.resume||r.g.run)return fail('الجولة بدأت أو انتهت مهلة الرجوع')
 if(r.seats.size>=8)return fail('الغرفة مكتملة')
 let id=rand(8),profile=skin(a)
 while(Object.values(r.g.players).some(p=>p.num===profile.num))profile.num=String((+profile.num+1)%1000).padStart(3,'0')
 s={key,id,token:rand(32),ws};r.seats.set(id,s);Lab.join(r.g,id,profile)
 Object.assign(r.g.players[id],{tasks:0,rescues:0,ready:search})
 }
 room=r;seat=s;clearTimeout(timeout);s.expires=0;s.moveAt=Date.now();s.budget=2.16
 r.g.players[s.id].connected=true;host(r)
 send(ws,{id:s.id,code,token:s.token,addresses:[],publicMatch:r.publicMatch})
 if(r.g.run)Strain.identify(r,s,send)
 if(r.publicMatch)match(r,Date.now())
 else if(!r.g.run)save(r)
 publish(r,true)
 }catch{fail('تعذّر تنفيذ الطلب')}})
 ws.on('close',()=>{clearTimeout(timeout);if(seat?.ws===ws)disconnect(room,seat,false)})
})
let last=Date.now()
setInterval(()=>{
 let now=Date.now(),dt=(now-last)/1000;last=now
 for(let r of rooms.values()){
 for(let s of r.seats.values())if(!s.ws&&!s.expired&&s.expires<=now)drop(r,s)
 if(r.closed)continue
 if(r.publicMatch&&!r.g.run){
  const previous=r.wait
  match(r,now)
  if(r.g.run||r.wait!==previous)publish(r,true)
  continue
 }
 if(!r.g.end&&r.g.run){
 Lab.tick(r.g,dt,r.agent)
 Strain.tick(r)
 if(r.g.end||now-r.lastSave>45000)save(r)
 if(r.g.end){recordEscape(r,Object.values(r.g.players).some(p=>p.state==='out'));r.endedAt=now;publish(r,true)}
 }
 if(r.endedAt&&now-r.endedAt>120000){rooms.delete(r.code);for(let s of live(r))s.ws.close();continue}
 publish(r)}
},50)
setInterval(()=>{for(let ws of wss.clients){if(!ws.alive){ws.terminate();continue}ws.alive=false;ws.ping()}},12000).unref()
store.init()
server.listen(port,'0.0.0.0',()=>console.log('Listening on port '+port))
module.exports={rooms,server}
