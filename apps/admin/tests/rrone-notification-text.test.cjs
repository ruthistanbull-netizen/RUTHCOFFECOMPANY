const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path"),ts=require("typescript");
const source=fs.readFileSync(path.resolve(__dirname,"../src/lib/rroneNotificationText.ts"),"utf8");
const mod={exports:{}};
new Function("exports",ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS}}).outputText)(mod.exports);
const f=mod.exports.formatRRoneNotification;
test("system errors and recovery do not carry brand names",()=>{
 assert.equal(f("ruth","health","Ruthistanbul servis hatası","generic",{service_key:"health-jobs",status:"unhealthy"}).title,"İşlem kuyruğu hatası");
 assert.equal(f("rosta","health","ROSTA Coffee Co. — ROSTA Panel düzeldi","generic",{service_key:"health-panel-sync",status:"recovered"}).title,"Panel senkronizasyonu düzeldi");
 assert.match(f("ruth","health","Ruth Istanbul servis uyarısı","generic",{service_key:"self-heal-supervisor",status:"degraded",body:"3 güvenli olmayan kalıcı kayıt inceleme bekliyor"}).body,/3 başarısız işlem/);
});
test("business events get exactly one brand, with their original body",()=>{
 for(const kind of ["order","contact","appointment","reminder","support","returnRequest","review","shipping","inventory","payment","cart"]){
 assert.deepEqual(f("ruth",kind,"Ruthistanbul — Yeni işlem","Ayrıntı"),{title:"Ruth Istanbul — Yeni işlem",body:"Ayrıntı"});
 assert.equal(f("rosta",kind,"ROSTA Coffee Co. — Yeni işlem","Ayrıntı").title,"ROSTA Coffee Co. — Yeni işlem");
 }
});
test("raw error details remain private; HTTP code and backup are explicit",()=>{
 const n=f("ruth","health","Veritabanı hatası","generic",{service_key:"database",body:"HTTP 503 secret=private"});
 assert.match(n.body,/503/);assert.doesNotMatch(n.body,/private/);
 assert.equal(f("ruth","health","Supabase yedeğini indir","generic").title,"Veritabanı yedekleme hatırlatması");
 assert.equal(f("rosta","test","ROSTA Coffee Co. — RR.ONE Test","test").title,"Bildirim testi");
});
