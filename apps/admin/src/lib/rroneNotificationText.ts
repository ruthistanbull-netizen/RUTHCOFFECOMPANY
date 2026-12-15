// Native RR.ONE notification presentation only. Routing, consent and delivery are unchanged.
type Brand = "ruth" | "rosta";
type HealthPayload = Record<string, unknown>;
const brands: Record<Brand,string> = {ruth:"Ruth Istanbul",rosta:"ROSTA Coffee Co."};
const prefix = /^(?:ruth\s*istanbul|ruth\s+panel|ruth\s+commerce|rosta\s+coffee(?:\s+co\.?)?|rosta\s+panel|rosta)\s*(?:[—–:·-]\s*)?/i;
function unbrand(value:string) {
  let title=value.trim();
  for(let i=0;i<6;i++){const next=title.replace(prefix,"").trim();if(next===title)break;title=next;}
  return title;
}
function capitalize(value:string){return value.charAt(0).toLocaleUpperCase("tr-TR")+value.slice(1);}
const labels: Record<string,string> = {
  "database":"Veritabanı","database-ready":"Veritabanı","health-database":"Veritabanı",
  "health-outbox":"Olay kuyruğu","health-jobs":"İşlem kuyruğu",
  "health-payment-finalization":"Ödeme tamamlama servisi","health-instant-data":"Anlık veri servisi",
  "health-panel-sync":"Panel senkronizasyonu","health-self-heal":"Otomatik onarım servisi",
  "self-heal-supervisor":"Otomatik onarım servisi","health-service-monitor":"Servis izleyici",
  "service-health-monitor":"Servis izleyici","health-monitor-transport":"Servis izleyici bağlantısı",
  "admin-health-api":"Servis sağlığı API","platform-health":"Platform servisi",
  "commerce-core":"Ticaret altyapısı","health":"Sistem servisi",
};
export function formatRRoneNotification(brand:Brand,kind:string,title:string,body:string,health:HealthPayload={}) {
  const clean=capitalize(unbrand(title)) || "Yeni bildirim";
  if(kind==="test") return {title:"Bildirim testi",body};
  if(kind!=="health") return {title:brands[brand]+" — "+clean,body};
  const key=String(health.service_key||"");
  const rawStatus=String(health.status||"");
  const rawDetail=typeof health.body==="string"?health.body:"";
  if(key.startsWith("daily-selfhost-supabase-backup:")||clean==="Supabase yedeğini indir"){
    return {title:"Veritabanı yedekleme hatırlatması",body:"Supabase yedeğini indir ve güvenli bir yerde sakla."};
  }
  const recovered=rawStatus==="recovered"||rawStatus==="healthy"||health.recovered===true||/\b(düzeldi|kurtarıldı)\b/i.test(clean);
  const label=labels[key]||labels["health-"+key];
  const generic=/^(?:servis|sistem|işletme|panel)(?:\s+(?:servis|sistem))?\s+(?:hatası|uyarısı|düzeldi)$/i.test(clean);
  const subject=label||(generic?"Sistem servisi":clean.replace(/\s+(?:hatası|uyarısı|düzeldi|kurtarıldı)$/i,""))||"Sistem servisi";
  const heading=recovered?subject+" düzeldi":subject+(rawStatus==="degraded"||/uyarısı$/i.test(clean)?" uyarısı":" hatası");
  if(recovered)return {title:heading,body:subject+" yeniden normal çalışıyor."};
  // Only expose known, bounded diagnostics, never arbitrary logs or customer data on a lock screen.
  const count=rawDetail.match(/(\d{1,6}) güvenli olmayan kalıcı kayıt inceleme bekliyor/);
  if(count)return {title:heading,body:count[1]+" başarısız işlem manuel inceleme bekliyor."};
  const http=rawDetail.match(/\bHTTP\s+([1-5]\d{2})\b/i);
  return {title:heading,body:http?subject+" HTTP "+http[1]+" yanıtı verdi.":subject+(rawStatus==="degraded"?" kontrol gerektiriyor.":" için bağlantı veya işlem hatası bildirildi.")};
}
