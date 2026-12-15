-- RR HUB native APNs devices. Apply independently to Ruth and ROSTA databases.
-- Never reuse a tenant's tokens, admin profile IDs, or credentials in another tenant.
create table if not exists public.admin_mobile_push_devices (
  id uuid primary key default gen_random_uuid(),
  admin_profile_id uuid not null,
  token_sha256 text not null unique,
  device_token text not null,
  bundle_id text not null,
  apns_environment text not null check (apns_environment in ('sandbox','production')),
  active boolean not null default true,
  enabled_kinds text[] not null default array['order','contact','reminder','health','test']::text[],
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  last_success_at timestamptz,
  last_error text
);
create index if not exists admin_mobile_push_devices_active_idx
  on public.admin_mobile_push_devices (active, admin_profile_id);
alter table public.admin_mobile_push_devices enable row level security;
revoke all on public.admin_mobile_push_devices from public, anon, authenticated;
grant all on public.admin_mobile_push_devices to service_role;
comment on table public.admin_mobile_push_devices is
  'Separate tenant-scoped APNs device registration for RR HUB. No client-side direct database access.';

-- Independent native outbox; browser delivery cannot mark a native event delivered.
begin;
create table if not exists public.rrone_native_outbox (
 id uuid primary key default gen_random_uuid(),
 device_id uuid not null references public.admin_mobile_push_devices(id) on delete cascade,
 profile_id uuid not null,
 event_key text not null,
 kind text not null,
 title text not null,
 body text not null,
 target_url text not null,
 status text not null default 'pending' check(status in ('pending','accepted','cancelled','failed')),
 attempts integer not null default 0,
 due_at timestamptz not null default now(),
 created_at timestamptz not null default now(),
 lease uuid, lease_until timestamptz,
 last_error text,
 unique(device_id,event_key)
);
create index if not exists rrone_native_due on public.rrone_native_outbox(due_at) where status='pending';
alter table public.rrone_native_outbox enable row level security;
revoke all on public.rrone_native_outbox from public,anon,authenticated;
grant all on public.rrone_native_outbox to service_role;
create or replace function public.rrone_enqueue_native(p_key text,p_kind text,p_title text,p_body text,p_url text)
returns void language sql security invoker set search_path='' as $$
 insert into public.rrone_native_outbox(device_id,profile_id,event_key,kind,title,body,target_url)
 select d.id,d.admin_profile_id,left(p_key,240),p_kind,left(p_title,120),left(p_body,220),p_url
 from public.admin_mobile_push_devices d
 where d.active and p_kind=any(d.enabled_kinds) and d.updated_at>now()-interval '30 days'
 on conflict(device_id,event_key) do nothing;
$$;
revoke all on function public.rrone_enqueue_native(text,text,text,text,text) from public,anon,authenticated;
grant execute on function public.rrone_enqueue_native(text,text,text,text,text) to service_role;
-- Trigger is invoked by the existing trusted event writers, not exposed as a client RPC.
create or replace function public.rrone_mirror_admin_push()
returns trigger language plpgsql security definer set search_path='' as $$
declare k text:=new.kind; t text; b text; u text:=new.target_url;
begin
 if k='test' then return new; end if;
 if new.order_id is not null and exists(select 1 from public.orders o where o.id=new.order_id and coalesce(to_jsonb(o)->>'is_test','false')='true') then return new; end if;
 if k='contact' and new.payload ? 'appointment_id' then k:='appointment'; end if;
 case k
 when 'order' then t:='Yeni sipariş'; b:='Yeni bir ödenmiş sipariş var.';
 when 'contact' then t:='Yeni iletişim mesajı'; b:='İletişim kutunu kontrol et.';
 when 'appointment' then t:='Yeni randevu talebi'; b:='Randevularını kontrol et.';
 when 'reminder' then t:=case when new.payload ? 'finance_entry_id' then 'Ödeme hatırlatıcısı' else 'Sipariş hatırlatıcısı' end; b:='Vadesi gelen bir hatırlatman var.';
 when 'health' then t:=coalesce(nullif(new.payload->>'title',''),'İşletme uyarısı'); b:='Ayrıntıları RR.ONE üzerinden kontrol et.';
 else return new;
 end case;
 if k='health' and coalesce(new.payload->>'service_key','') like 'operation:shipping:%' then k:='shipping'; end if;
 if k='health' and (coalesce(new.payload->>'service_key','') like 'operation:payment:%' or coalesce(new.payload->>'service_key','') like 'operation:refund:%') then k:='payment'; end if;
 perform public.rrone_enqueue_native('job:'||new.dedupe_key,k,t,b,coalesce(u,'/notifications'));
 return new;
end $$;
revoke all on function public.rrone_mirror_admin_push() from public,anon,authenticated;
grant execute on function public.rrone_mirror_admin_push() to service_role;
drop trigger if exists rrone_native_mirror on public.admin_push_jobs;
create trigger rrone_native_mirror after insert on public.admin_push_jobs for each row execute function public.rrone_mirror_admin_push();
create or replace function public.rrone_claim_native(p_lease uuid)
returns setof public.rrone_native_outbox language plpgsql security invoker set search_path='' as $$
begin
 update public.rrone_native_outbox o set status='cancelled',lease=null,lease_until=null
 where o.status='pending' and (o.created_at<now()-interval '24 hours' or o.attempts>=6 or not exists
 (select 1 from public.admin_mobile_push_devices d where d.id=o.device_id and d.admin_profile_id=o.profile_id and d.active and o.kind=any(d.enabled_kinds)));
 return query with picked as (
 select o.id from public.rrone_native_outbox o where o.status='pending' and o.due_at<=now()
 and (o.lease_until is null or o.lease_until<now()) order by o.due_at,o.id for update skip locked limit 10
 ) update public.rrone_native_outbox o set lease=p_lease,lease_until=now()+interval '90 seconds',attempts=o.attempts+1
 from picked where o.id=picked.id returning o.*;
end $$;
revoke all on function public.rrone_claim_native(uuid) from public,anon,authenticated;
grant execute on function public.rrone_claim_native(uuid) to service_role;
notify pgrst,'reload schema';
commit;
