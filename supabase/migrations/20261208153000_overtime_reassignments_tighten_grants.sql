-- Production's default privileges granted every privilege on the new
-- overtime_reassignments table to anon and authenticated. Row level security
-- already blocked them, but the grants should match the design: no anonymous
-- access, and reassignments are never edited in place (undo and re-create).
revoke all on public.overtime_reassignments from anon;
revoke all on public.overtime_reassignments from authenticated;
grant select, insert, delete on public.overtime_reassignments to authenticated;
grant all on public.overtime_reassignments to service_role;
