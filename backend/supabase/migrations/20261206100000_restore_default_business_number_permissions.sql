-- Defaults execute as the caller, even for administrators in the app.
-- These SECURITY DEFINER helpers expose only generated business numbers.
-- Table RLS still controls who may create inventory, purchase, and BOM rows.
grant execute on function public.next_inventory_item_no() to authenticated, service_role;
grant execute on function public.next_purchase_no() to authenticated, service_role;
grant execute on function public.next_stock_movement_no() to authenticated, service_role;
grant execute on function public.next_bom_no() to authenticated, service_role;

-- Rollback: revoke execute on these four functions from authenticated;
-- only roll back after replacing every table default that calls them.
