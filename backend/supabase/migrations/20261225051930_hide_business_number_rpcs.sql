-- Table defaults still need a callable function, but clients should not be able
-- to call the underlying SECURITY DEFINER number generators over PostgREST.
create or replace function private.next_inventory_item_no()
returns text language sql security definer set search_path = ''
as $$ select public.next_inventory_item_no() $$;
create or replace function private.next_purchase_no()
returns text language sql security definer set search_path = ''
as $$ select public.next_purchase_no() $$;
create or replace function private.next_stock_movement_no()
returns text language sql security definer set search_path = ''
as $$ select public.next_stock_movement_no() $$;
create or replace function private.next_bom_no()
returns text language sql security definer set search_path = ''
as $$ select public.next_bom_no() $$;

revoke all on function private.next_inventory_item_no() from public, anon;
revoke all on function private.next_purchase_no() from public, anon;
revoke all on function private.next_stock_movement_no() from public, anon;
revoke all on function private.next_bom_no() from public, anon;
grant usage on schema private to authenticated, service_role;
grant execute on function private.next_inventory_item_no() to authenticated, service_role;
grant execute on function private.next_purchase_no() to authenticated, service_role;
grant execute on function private.next_stock_movement_no() to authenticated, service_role;
grant execute on function private.next_bom_no() to authenticated, service_role;

alter table public.inventory_items alter column item_code set default private.next_inventory_item_no();
alter table public.purchases alter column purchase_no set default private.next_purchase_no();
alter table public.stock_movements alter column movement_no set default private.next_stock_movement_no();
alter table public.product_materials alter column bom_no set default private.next_bom_no();

revoke all on function public.next_inventory_item_no() from public, anon, authenticated, service_role;
revoke all on function public.next_purchase_no() from public, anon, authenticated, service_role;
revoke all on function public.next_stock_movement_no() from public, anon, authenticated, service_role;
revoke all on function public.next_bom_no() from public, anon, authenticated, service_role;
