import { randomUUID } from "node:crypto";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { panelRole } from "@/lib/adminPanelPolicy";
import { APNsError, mobileAPNsConfigured, mobileDevicesFrom, sendNativeAPNs } from "@/lib/mobileApns";
import { formatRRoneNotification } from "@/lib/rroneNotificationText";
type Claim = {event_key:string;id:string;device_id:string;profile_id:string;kind:string;title:string;body:string;target_url:string;attempts:number};
export async function runRRoneNativePush() {
  if (!mobileAPNsConfigured()) return { ok:true, skipped:true };
  const db=getSupabaseAdmin(), lease=randomUUID();
  // Existing canonical reminder producers, including finance, run even with no browser subscription.
  const due=await db.rpc("enqueue_due_admin_reminders");
  if(due.error) return {ok:false,error:"Order reminder queue unavailable"};
  const finance=await db.rpc("finance_enqueue_due_reminders");
  if(finance.error && !["42883","PGRST202"].includes(finance.error.code||"")) return {ok:false,error:"Finance reminder queue unavailable"};
  const operations=await db.rpc("rrone_enqueue_due_operations");
  if(operations.error) return {ok:false,error:"Operational reminder queue unavailable"};
  const claimed=await db.rpc("rrone_claim_native",{p_lease:lease});
  if(claimed.error) return {ok:false,error:"Native queue unavailable"};
  const rows=(claimed.data||[]) as Claim[];
  const results=await Promise.all(rows.map(async row=>{
    const retry=(error:string)=>({status:"pending",due_at:new Date(Date.now()+Math.min(30,2**row.attempts)*60000).toISOString(),last_error:error.slice(0,200),lease:null,lease_until:null});
    let patch:Record<string,unknown>;
    try {
      const [d,p]=await Promise.all([
        db.from("admin_mobile_push_devices").select("id,device_token,bundle_id,apns_environment,enabled_kinds").eq("id",row.device_id).eq("admin_profile_id",row.profile_id).eq("active",true).gt("updated_at",new Date(Date.now()-30*86400000).toISOString()).maybeSingle(),
        db.from("profiles").select("auth_user_id,role").eq("id",row.profile_id).maybeSingle()
      ]);
      if(d.error||p.error) throw new Error("Device or profile lookup failed");
      const device=mobileDevicesFrom(d.data?[d.data]:[])[0];
      if(!device||p.data?.role!=="admin"||!p.data.auth_user_id||!d.data?.enabled_kinds?.includes(row.kind)) patch={status:"cancelled",lease:null,lease_until:null};
      else {
        const user=await db.auth.admin.getUserById(p.data.auth_user_id);
        if(user.error) throw new Error("Live role lookup failed");
        if(!user.data.user||!["owner","admin"].includes(panelRole(user.data.user)||"")) patch={status:"cancelled",lease:null,lease_until:null};
        else {
          let health:Record<string,unknown>={};
          if(row.kind==="health"&&row.event_key.startsWith("job:")){
            // Look up the trusted originating event; old outbox rows still work if it was purged.
            const source=await db.from("admin_push_jobs").select("payload").eq("dedupe_key",row.event_key.slice(4)).maybeSingle();
            if(!source.error&&source.data?.payload&&typeof source.data.payload==="object") health=source.data.payload as Record<string,unknown>;
          }
          const notification=formatRRoneNotification("rosta",row.kind,row.title,row.body,health);
          await sendNativeAPNs(device,{...notification,url:row.target_url,kind:row.kind,brand:"rosta",eventId:row.id});
          patch={status:"accepted",lease:null,lease_until:null,last_error:null};
          await db.from("admin_mobile_push_devices").update({last_success_at:new Date().toISOString(),last_error:null}).eq("id",device.id).eq("admin_profile_id",row.profile_id);
        }
      }
    }catch(e){
      const message=e instanceof Error?e.message:"Delivery failed";
      const invalid=e instanceof APNsError&&(e.statusCode===410||/BadDeviceToken|DeviceTokenNotForTopic/.test(message));
      patch=invalid?{status:"failed",lease:null,lease_until:null,last_error:"Invalid APNs token"}:retry(message);
    }
    const update=await db.from("rrone_native_outbox").update(patch).eq("id",row.id).eq("lease",lease);
    return !update.error;
  }));
  return {ok:results.every(Boolean),processed:rows.length};
}
