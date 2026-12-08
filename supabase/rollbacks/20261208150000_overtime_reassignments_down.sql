-- Rollback for 20261208150000_overtime_reassignments.sql. NOT a migration: run by
-- hand only with Dane's approval, after redeploying a frontend that predates the
-- feature. It discards every recorded overtime reassignment (audit_log keeps the
-- history), so export them first:
--   select * from public.overtime_reassignments;
begin;
drop trigger if exists time_entries_guard_delete_ot_reassignment on public.time_entries;
drop trigger if exists time_entries_guard_ot_reassignment_flag on public.time_entries;
drop table if exists public.overtime_reassignments;
drop function if exists public.guard_time_entry_delete_with_ot_reassignment();
drop function if exists public.guard_ot_reassignment_flag();
drop function if exists public.sync_overtime_reassignment_flag();
drop function if exists public.guard_overtime_reassignment();
alter table public.time_entries drop column if exists has_ot_reassignment;
commit;
