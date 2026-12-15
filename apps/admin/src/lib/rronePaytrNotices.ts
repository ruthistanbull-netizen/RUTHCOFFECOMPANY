import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { loadPaytrSettlementReport } from "@/lib/paytrSettlementReport";
import { mobileAPNsConfigured } from "@/lib/mobileApns";
export async function enqueueRRonePaytrReport(now=new Date()) {
 if(!mobileAPNsConfigured()) return {ok:true,skipped:true};
 const credentials={merchantId:process.env.PAYTR_MERCHANT_ID||"",merchantKey:process.env.PAYTR_MERCHANT_KEY||"",merchantSalt:process.env.PAYTR_MERCHANT_SALT||""};
 if(!credentials.merchantId||!credentials.merchantKey||!credentials.merchantSalt)return {ok:true,skipped:true};
 const db=getSupabaseAdmin();
 const start=await db.from("rrone_notification_rollout").select("started_at").eq("id",true).single();
 if(start.error||!start.data)return {ok:false};
 const date=(v:Date)=>new Intl.DateTimeFormat("sv-SE",{timeZone:"Europe/Istanbul",year:"numeric",month:"2-digit",day:"2-digit"}).format(v);
 const today=date(now),yesterday=date(new Date(now.getTime()-86400000)),baseline=date(new Date(start.data.started_at));
 const report=await loadPaytrSettlementReport({...credentials,startDate:yesterday,endDate:today});
 // Never send from a stale/partial response or a future scheduled payout.
 if(report.providerStatus!=="success")return {ok:false,skipped:true};
 let count=0;
 for(const row of report.rows) {
  if(row.future||row.date<baseline||row.date<yesterday||row.date>today||!Number.isFinite(row.net)||row.net<=0)continue;
  const result=await db.rpc("rrone_enqueue_native",{p_key:"paytr-report:"+row.date+":"+row.currency,p_kind:"payment",p_title:"PayTR hakediş raporu",p_body:"PayTR raporunda ödenmiş bir hakediş görünüyor. Banka hesabındaki tahsilatı ayrıca kontrol et.",p_url:"/settlements"});
  if(result.error)return {ok:false};
  count++;
 }
 return {ok:true,count};
}
