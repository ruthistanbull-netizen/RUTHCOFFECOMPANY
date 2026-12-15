-- Apply after 01-native-apns.sql, independently on each tenant.
-- No replay of historic carts, reviews, shipments or customer messages.
begin;
create table if not exists public.rrone_notification_rollout (
 id boolean primary key default true check(id),
 started_at timestamptz not null default now()
);
insert into public.rrone_notification_rollout(id) values(true) on conflict do nothing;
alter table public.rrone_notification_rollout enable row level security;
revoke all on public.rrone_notification_rollout from public,anon,authenticated;
grant select on public.rrone_notification_rollout to service_role;
create or replace function public.rrone_operational_event()
returns trigger language plpgsql security definer set search_path='' as $$
declare
 n jsonb:=to_jsonb(new); o jsonb:='{}'::jsonb;
 k text:=tg_argv[0]; key text; t text; b text; u text;
 oid uuid; support_status text;
begin
 if tg_op='UPDATE' then o:=to_jsonb(old); end if;
 if coalesce(n->>'is_test','false')='true' then return new; end if;
 if n->>'order_id' ~ '^[0-9a-fA-F-]{36}$' then
  oid:=(n->>'order_id')::uuid;
  if exists(select 1 from public.orders x where x.id=oid and coalesce(to_jsonb(x)->>'is_test','false')='true') then return new; end if;
 end if;
 key:=tg_table_name||':'||(n->>'id');
 case k
 when 'supportThread' then
   if tg_op<>'INSERT' or n->>'status' is distinct from 'pending' then return new; end if;
   k:='support'; t:='Yeni canlı destek talebi'; b:='Bir müşteri destek temsilcisi bekliyor.'; u:='/live-support';
 when 'supportMessage' then
   if tg_op<>'INSERT' or n->>'sender' is distinct from 'customer' then return new; end if;
   execute format('select status from public.%I where id=$1',tg_argv[1]) into support_status using (n->>'thread_id')::uuid;
   -- The first message of a pending thread is covered by the thread alert.
   if support_status is distinct from 'active' then return new; end if;
   k:='support'; t:='Yeni canlı destek mesajı'; b:='Açık destek görüşmesine müşteri yanıt verdi.'; u:='/live-support';
 when 'returnRequest' then
   if tg_op<>'INSERT' then return new; end if;
   t:='Yeni iade / değişim talebi'; b:='Yeni iade veya değişim kaydını incele.'; u:='/returns';
 when 'review' then
   if tg_op<>'INSERT' then return new; end if;
   t:='Yeni ürün değerlendirmesi'; b:='Bir müşteri ürün değerlendirmesi bıraktı.'; u:='/reviews';
 when 'shipping' then
   if tg_op<>'UPDATE' or (n->>'shipping_status') is not distinct from (o->>'shipping_status')
      or coalesce(n->>'shipping_status','') in ('','not_created') then return new; end if;
   key:=key||':'||(n->>'shipping_status');
   t:=case when n->>'shipping_status'='delivered' then 'Kargo teslim edildi' else 'Kargo durumu değişti' end;
   b:='Siparişin kargo durumunu RR.ONE üzerinden kontrol et.'; u:='/shipping';
 when 'inventory' then
   if tg_op<>'UPDATE' then return new; end if;
   -- ROSTA has a numerical variant stock field; alert once on crossing 3.
   if n->>'stock_status'='out_of_stock' and (n->>'stock_status') is distinct from (o->>'stock_status') then
    t:='Stok tükendi'; b:='Bir ürün veya varyant artık stokta değil.';
   elsif tg_table_name='product_variants' and coalesce(n->>'stock','') ~ '^[0-9]+
 when 'payment' then
   if tg_op<>'INSERT' or n->>'source' not in ('expense_payment','manual','order_refund') then return new; end if;
   t:='Finans hareketi kaydedildi'; b:='Yeni ödeme veya iade hareketini kontrol et.'; u:='/payments';
 else return new;
 end case;
 perform public.rrone_enqueue_native('event:'||key,k,t,b,u);
 return new;
end $$;
revoke all on function public.rrone_operational_event() from public,anon,authenticated;
grant execute on function public.rrone_operational_event() to service_role;
-- All named relations and fields are used by the existing tenant admin APIs.
do $$
declare spec record;
begin
 for spec in select * from (values
   ('returns_exchanges','returnRequest','insert',''),
   ('product_reviews','review','insert',''),
   ('orders','shipping','update of shipping_status',''),
   ('products','inventory','update of stock_status',''),
   ('product_variants','inventory','update of stock_status,stock',''),
   ('finance_payments','payment','insert',''),
   ('rosta_live_support_threads','supportThread','insert',''),
   ('rosta_live_support_messages','supportMessage','insert','rosta_live_support_threads')
 ) as x(rel,kind,operation,arg) loop
  if to_regclass('public.'||spec.rel) is null then
   raise exception 'Required RR.ONE event source missing: %',spec.rel;
  end if;
  execute format('drop trigger if exists rrone_operational_notification on public.%I',spec.rel);
  execute format('create trigger rrone_operational_notification after %s on public.%I for each row execute function public.rrone_operational_event(%L,%L)',spec.operation,spec.rel,spec.kind,spec.arg);
 end loop;
end $$;
create or replace function public.rrone_enqueue_due_operations()
returns integer language plpgsql security invoker set search_path='' as $$
declare r record; n integer:=0; today date:=(now() at time zone 'Europe/Istanbul')::date;
begin
 -- Only new checkout drafts, once per device and cart; purchased carts are excluded.
 for r in select d.id from public.checkout_drafts d cross join public.rrone_notification_rollout a
 where d.created_at>=a.started_at and d.created_at between now()-interval '4 hours' and now()-interval '3 hours'
 and d.order_id is null and coalesce(d.status,'') not in ('paid','cancelled')
 and coalesce(to_jsonb(d)->>'is_test','false')<>'true'
 and coalesce(d.customer->>'email','')<>''
 order by d.created_at limit 100
 loop
  perform public.rrone_enqueue_native('cart:'||r.id::text,'cart','Terk edilen sepet','Satın almaya dönüşmemiş bir sepet var.','/abandoned-carts'); n:=n+1;
 end loop;
 -- First overdue day, once per entry; never notify a fully paid/cancelled expense.
 for r in select e.id from public.finance_entries e cross join public.rrone_notification_rollout a
 where e.direction='expense' and not e.cancelled and e.source in ('manual','recurring','purchase_payable')
 and coalesce(e.due_on,e.occurred_on)=today-1
 and coalesce(e.due_on,e.occurred_on)>=(a.started_at at time zone 'Europe/Istanbul')::date
 and coalesce((select sum(p.amount) from public.finance_payments p where p.entry_id=e.id and p.direction='out'),0)<e.gross
 loop
  perform public.rrone_enqueue_native('overdue:'||r.id::text,'reminder','Geciken ödeme','Vadesi geçen bir giderin ödemesi bekliyor.','/finance/payables'); n:=n+1;
 end loop;
 return n;
end $$;
revoke all on function public.rrone_enqueue_due_operations() from public,anon,authenticated;
grant execute on function public.rrone_enqueue_due_operations() to service_role;
notify pgrst,'reload schema';
commit;

      and coalesce(o->>'stock','') ~ '^[0-9]+
 when 'payment' then
   if tg_op<>'INSERT' or n->>'source' not in ('expense_payment','manual','order_refund') then return new; end if;
   t:='Finans hareketi kaydedildi'; b:='Yeni ödeme veya iade hareketini kontrol et.'; u:='/payments';
 else return new;
 end case;
 perform public.rrone_enqueue_native('event:'||key,k,t,b,u);
 return new;
end $$;
revoke all on function public.rrone_operational_event() from public,anon,authenticated;
grant execute on function public.rrone_operational_event() to service_role;
-- All named relations and fields are used by the existing tenant admin APIs.
do $$
declare spec record;
begin
 for spec in select * from (values
   ('returns_exchanges','returnRequest','insert',''),
   ('product_reviews','review','insert',''),
   ('orders','shipping','update of shipping_status',''),
   ('products','inventory','update of stock_status',''),
   ('product_variants','inventory','update of stock_status',''),
   ('finance_payments','payment','insert',''),
   ('rosta_live_support_threads','supportThread','insert',''),
   ('rosta_live_support_messages','supportMessage','insert','rosta_live_support_threads')
 ) as x(rel,kind,operation,arg) loop
  if to_regclass('public.'||spec.rel) is null then
   raise exception 'Required RR.ONE event source missing: %',spec.rel;
  end if;
  execute format('drop trigger if exists rrone_operational_notification on public.%I',spec.rel);
  execute format('create trigger rrone_operational_notification after %s on public.%I for each row execute function public.rrone_operational_event(%L,%L)',spec.operation,spec.rel,spec.kind,spec.arg);
 end loop;
end $$;
create or replace function public.rrone_enqueue_due_operations()
returns integer language plpgsql security invoker set search_path='' as $$
declare r record; n integer:=0; today date:=(now() at time zone 'Europe/Istanbul')::date;
begin
 -- Only new checkout drafts, once per device and cart; purchased carts are excluded.
 for r in select d.id from public.checkout_drafts d cross join public.rrone_notification_rollout a
 where d.created_at>=a.started_at and d.created_at between now()-interval '4 hours' and now()-interval '3 hours'
 and d.order_id is null and coalesce(d.status,'') not in ('paid','cancelled')
 and coalesce(to_jsonb(d)->>'is_test','false')<>'true'
 and coalesce(d.customer->>'email','')<>''
 order by d.created_at limit 100
 loop
  perform public.rrone_enqueue_native('cart:'||r.id::text,'cart','Terk edilen sepet','Satın almaya dönüşmemiş bir sepet var.','/abandoned-carts'); n:=n+1;
 end loop;
 -- First overdue day, once per entry; never notify a fully paid/cancelled expense.
 for r in select e.id from public.finance_entries e cross join public.rrone_notification_rollout a
 where e.direction='expense' and not e.cancelled and e.source in ('manual','recurring','purchase_payable')
 and coalesce(e.due_on,e.occurred_on)=today-1
 and coalesce(e.due_on,e.occurred_on)>=(a.started_at at time zone 'Europe/Istanbul')::date
 and coalesce((select sum(p.amount) from public.finance_payments p where p.entry_id=e.id and p.direction='out'),0)<e.gross
 loop
  perform public.rrone_enqueue_native('overdue:'||r.id::text,'reminder','Geciken ödeme','Vadesi geçen bir giderin ödemesi bekliyor.','/finance/payables'); n:=n+1;
 end loop;
 return n;
end $$;
revoke all on function public.rrone_enqueue_due_operations() from public,anon,authenticated;
grant execute on function public.rrone_enqueue_due_operations() to service_role;
notify pgrst,'reload schema';
commit;
 then
    if (n->>'stock')::numeric=0 and (o->>'stock')::numeric>0 then
     t:='Stok tükendi'; b:='Bir varyantın stoğu kalmadı.';
    elsif (n->>'stock')::numeric between 1 and 3 and (o->>'stock')::numeric>3 then
     t:='Kritik stok'; b:='Bir varyantın stoğu 3 adede veya altına düştü.';
    else return new;
    end if;
   else return new;
   end if;
   key:=key||':'||coalesce(n->>'updated_at',statement_timestamp()::text);
   u:='/inventory';
 when 'payment' then
   if tg_op<>'INSERT' or n->>'source' not in ('expense_payment','manual','order_refund') then return new; end if;
   t:='Finans hareketi kaydedildi'; b:='Yeni ödeme veya iade hareketini kontrol et.'; u:='/payments';
 else return new;
 end case;
 perform public.rrone_enqueue_native('event:'||key,k,t,b,u);
 return new;
end $$;
revoke all on function public.rrone_operational_event() from public,anon,authenticated;
grant execute on function public.rrone_operational_event() to service_role;
-- All named relations and fields are used by the existing tenant admin APIs.
do $$
declare spec record;
begin
 for spec in select * from (values
   ('returns_exchanges','returnRequest','insert',''),
   ('product_reviews','review','insert',''),
   ('orders','shipping','update of shipping_status',''),
   ('products','inventory','update of stock_status',''),
   ('product_variants','inventory','update of stock_status',''),
   ('finance_payments','payment','insert',''),
   ('rosta_live_support_threads','supportThread','insert',''),
   ('rosta_live_support_messages','supportMessage','insert','rosta_live_support_threads')
 ) as x(rel,kind,operation,arg) loop
  if to_regclass('public.'||spec.rel) is null then
   raise exception 'Required RR.ONE event source missing: %',spec.rel;
  end if;
  execute format('drop trigger if exists rrone_operational_notification on public.%I',spec.rel);
  execute format('create trigger rrone_operational_notification after %s on public.%I for each row execute function public.rrone_operational_event(%L,%L)',spec.operation,spec.rel,spec.kind,spec.arg);
 end loop;
end $$;
create or replace function public.rrone_enqueue_due_operations()
returns integer language plpgsql security invoker set search_path='' as $$
declare r record; n integer:=0; today date:=(now() at time zone 'Europe/Istanbul')::date;
begin
 -- Only new checkout drafts, once per device and cart; purchased carts are excluded.
 for r in select d.id from public.checkout_drafts d cross join public.rrone_notification_rollout a
 where d.created_at>=a.started_at and d.created_at between now()-interval '4 hours' and now()-interval '3 hours'
 and d.order_id is null and coalesce(d.status,'') not in ('paid','cancelled')
 and coalesce(to_jsonb(d)->>'is_test','false')<>'true'
 and coalesce(d.customer->>'email','')<>''
 order by d.created_at limit 100
 loop
  perform public.rrone_enqueue_native('cart:'||r.id::text,'cart','Terk edilen sepet','Satın almaya dönüşmemiş bir sepet var.','/abandoned-carts'); n:=n+1;
 end loop;
 -- First overdue day, once per entry; never notify a fully paid/cancelled expense.
 for r in select e.id from public.finance_entries e cross join public.rrone_notification_rollout a
 where e.direction='expense' and not e.cancelled and e.source in ('manual','recurring','purchase_payable')
 and coalesce(e.due_on,e.occurred_on)=today-1
 and coalesce(e.due_on,e.occurred_on)>=(a.started_at at time zone 'Europe/Istanbul')::date
 and coalesce((select sum(p.amount) from public.finance_payments p where p.entry_id=e.id and p.direction='out'),0)<e.gross
 loop
  perform public.rrone_enqueue_native('overdue:'||r.id::text,'reminder','Geciken ödeme','Vadesi geçen bir giderin ödemesi bekliyor.','/finance/payables'); n:=n+1;
 end loop;
 return n;
end $$;
revoke all on function public.rrone_enqueue_due_operations() from public,anon,authenticated;
grant execute on function public.rrone_enqueue_due_operations() to service_role;
notify pgrst,'reload schema';
commit;
