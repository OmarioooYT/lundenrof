const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto')
const host=process.env.LUDENDORF_HOME||path.join(require('node:os').tmpdir(),'ludendorf')
const dir=path.join(host,'pending')
let config,token,online=false,running=false,lastTry=0
if(process.env.LD_MATCH_URL||process.env.LD_ANON_JWT||process.env.LD_HOST_TOKEN){
config={url:process.env.LD_MATCH_URL,anon:process.env.LD_ANON_JWT}
token=process.env.LD_HOST_TOKEN
if(!/^https:\/\/[a-z0-9]+\.supabase\.co\/functions\/v1\/ludendorf-match$/.test(config.url)||!config.anon||!/^[a-f0-9]{64}$/.test(token))throw Error('Check the three LD_ environment variables')
fs.mkdirSync(dir,{recursive:true,mode:0o700})
}
async function request(body){
if(!config)throw Error('No host config')
let r=await fetch(config.url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(12000),headers:{authorization:'Bearer '+config.anon,apikey:config.anon,'x-lab-token':token,'content-type':'application/json'},body:JSON.stringify(body)})
if(!r.ok)throw Error('Supabase HTTP '+r.status)
return await r.json()}
async function health(){let r=await request({action:'health'});online=r.ok;return online}
function identity(v){return crypto.createHash('sha256').update('LD/v5/'+v).digest('hex')}
function state(){return config?(online?'online':'pending'):'local'}
function snapshot(room){
let g=room.g,phase=g.end?'finished':room.closed?'abandoned':g.run?'playing':'lobby'
return {action:'sync',room:{id:room.uid,rev:++room.rev,created:room.created,phase,time:Math.min(900,Math.floor(g.t)),done:g.done},
players:Object.values(g.players).map(p=>({key:room.seats.get(p.id).key,name:p.name,num:p.num,slot:p.slot,appearance:{face:p.face,hair:p.hair,color:p.color},outcome:!g.run?'lobby':p.state==='out'?'out':p.state==='left'?'left':g.end?'lost':p.state,tasks:p.tasks||0,rescues:p.rescues||0,escaped:p.escaped??null}))}}
function save(room){
if(!config||room.test)return
try{
let data=snapshot(room),file=path.join(dir,room.uid+'.json')
fs.writeFileSync(file+'.tmp',JSON.stringify(data),{mode:0o600});fs.renameSync(file+'.tmp',file)
void flush()
}catch{console.warn('Could not queue room update')}}
async function flush(){
if(!config||running||Date.now()<lastTry)return
running=true
try{
for(let file of fs.readdirSync(dir).filter(f=>/^[a-f0-9-]{36}\.json$/.test(f))){
let fn=path.join(dir,file),data=fs.readFileSync(fn,'utf8')
await request(JSON.parse(data));online=true
if(data===fs.readFileSync(fn,'utf8'))fs.unlinkSync(fn)
}
}catch(e){online=false;console.warn('Cloud sync pending',e.message);lastTry=Date.now()+10000}
finally{running=false}}
async function history(key){return request({action:'history',player:key})}
function init(){
if(!config){console.log('Multiplayer without cloud storage. Supabase configuration absent.');return}
health().then(()=>console.log('Supabase connected')).catch(e=>console.warn('Supabase unavailable',e.message))
setInterval(flush,2500).unref();void flush()}
module.exports={state,init,save,identity,history,health,flush}

