-- Overtime reassignment.
--
-- The database stores the admin's decision only: "move N overtime hours from
-- this shift to that job, for this reason". The app stays the single place
-- that calculates overtime and applies these decisions to job costing.
-- Employee pay is never changed by a reassignment; only which job carries the
-- overtime premium.
--
-- time_entries.has_ot_reassignment is a plain marker on the source shift so a
-- system reading time_entries alone can see that its overtime was reassigned.
-- It is maintained by the database and cannot be set by hand.

alter table public.time_entries
  add column if not exists has_ot_reassignment boolean not null default false;

create table if not exists public.overtime_reassignments (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete restrict,
  source_entry_id uuid not null references public.time_entries(id) on delete restrict,
  target_job_code_id uuid not null references public.job_codes(id) on delete restrict,
  hours numeric(6, 2) not null check (hours > 0 and hours <= 168),
  reason text not null check (length(btrim(reason)) > 0),
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now()
);

create index if not exists overtime_reassignments_user_idx on public.overtime_reassignments(user_id);
create index if not exists overtime_reassignments_source_idx on public.overtime_reassignments(source_entry_id);

alter table public.overtime_reassignments enable row level security;

drop policy if exists overtime_reassignments_admin_select on public.overtime_reassignments;
create policy overtime_reassignments_admin_select on public.overtime_reassignments
  for select to authenticated using (public.is_admin());

drop policy if exists overtime_reassignments_admin_insert on public.overtime_reassignments;
create policy overtime_reassignments_admin_insert on public.overtime_reassignments
  for insert to authenticated with check (public.is_admin());

drop policy if exists overtime_reassignments_admin_delete on public.overtime_reassignments;
create policy overtime_reassignments_admin_delete on public.overtime_reassignments
  for delete to authenticated using (public.is_admin());

-- Reassignments are never edited in place: undo (delete) and record a new one.
grant select, insert, delete on public.overtime_reassignments to authenticated;
grant all on public.overtime_reassignments to service_role;

-- Validate every reassignment against the shift it comes from.
create or replace function public.guard_overtime_reassignment()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  source_entry public.time_entries%rowtype;
begin
  if not public.is_admin() then
    raise exception 'Only admins can reassign overtime.';
  end if;

  select * into source_entry
  from public.time_entries
  where id = case when tg_op = 'DELETE' then old.source_entry_id else new.source_entry_id end;

  if tg_op = 'DELETE' then
    if found and public.is_timesheet_week_approved(source_entry.user_id, source_entry.clock_in) then
      raise exception 'This pay period has been approved. Unlock it before undoing an overtime reassignment.';
    end if;
    return old;
  end if;

  if not found then
    raise exception 'Shift not found.';
  end if;
  if source_entry.event_type <> 'work' then
    raise exception 'Overtime can only be reassigned from a work shift.';
  end if;
  if source_entry.clock_out is null then
    raise exception 'Close this shift before reassigning its overtime.';
  end if;
  if new.user_id <> source_entry.user_id then
    raise exception 'The reassignment must belong to the shift''s employee.';
  end if;
  if exists (select 1 from public.profiles p where p.id = source_entry.user_id and p.worker_type = 'contractor') then
    raise exception 'Contractors do not earn overtime, so there is nothing to reassign.';
  end if;
  if new.target_job_code_id = source_entry.job_code_id then
    raise exception 'Choose a different job than the one this shift is on.';
  end if;
  if public.is_timesheet_week_approved(source_entry.user_id, source_entry.clock_in) then
    raise exception 'This pay period has been approved. Unlock it before reassigning overtime.';
  end if;

  new.reason := btrim(new.reason);
  new.created_by := auth.uid();
  new.created_at := now();
  return new;
end;
$$;

drop trigger if exists overtime_reassignments_guard on public.overtime_reassignments;
create trigger overtime_reassignments_guard
  before insert or delete on public.overtime_reassignments
  for each row execute function public.guard_overtime_reassignment();

drop trigger if exists overtime_reassignments_audit on public.overtime_reassignments;
create trigger overtime_reassignments_audit
  after insert or delete on public.overtime_reassignments
  for each row execute function public.write_audit_log();

-- Keep the marker on the source shift in step with its reassignments.
create or replace function public.sync_overtime_reassignment_flag()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  entry_id uuid := case when tg_op = 'DELETE' then old.source_entry_id else new.source_entry_id end;
begin
  perform set_config('time_clock.sync_ot_reassignment_flag', 'on', true);
  update public.time_entries
  set has_ot_reassignment = exists (
    select 1 from public.overtime_reassignments r where r.source_entry_id = entry_id
  )
  where id = entry_id;
  perform set_config('time_clock.sync_ot_reassignment_flag', 'off', true);
  return null;
end;
$$;

drop trigger if exists overtime_reassignments_sync_flag on public.overtime_reassignments;
create trigger overtime_reassignments_sync_flag
  after insert or delete on public.overtime_reassignments
  for each row execute function public.sync_overtime_reassignment_flag();

-- The marker can only change through the sync above.
create or replace function public.guard_ot_reassignment_flag()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  -- A shift whose overtime was reassigned keeps its employee and type until the
  -- reassignment is undone, so the decision can never silently detach.
  if old.has_ot_reassignment and (new.user_id is distinct from old.user_id or new.event_type is distinct from old.event_type) then
    raise exception 'This shift has overtime reassigned from it. Undo the reassignment before changing its employee or type.';
  end if;
  if new.has_ot_reassignment is distinct from old.has_ot_reassignment
    and coalesce(current_setting('time_clock.sync_ot_reassignment_flag', true), '') <> 'on' then
    raise exception 'The overtime reassignment marker is maintained automatically.';
  end if;
  return new;
end;
$$;

drop trigger if exists time_entries_guard_ot_reassignment_flag on public.time_entries;
create trigger time_entries_guard_ot_reassignment_flag
  before update on public.time_entries
  for each row execute function public.guard_ot_reassignment_flag();

-- A shift with reassigned overtime cannot be deleted until the reassignment is
-- undone, so the decision never disappears silently.
create or replace function public.guard_time_entry_delete_with_ot_reassignment()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if exists (select 1 from public.overtime_reassignments r where r.source_entry_id = old.id) then
    raise exception 'This shift has overtime reassigned from it. Undo the reassignment first.';
  end if;
  return old;
end;
$$;

drop trigger if exists time_entries_guard_delete_ot_reassignment on public.time_entries;
create trigger time_entries_guard_delete_ot_reassignment
  before delete on public.time_entries
  for each row execute function public.guard_time_entry_delete_with_ot_reassignment();

revoke all on function public.guard_overtime_reassignment() from public, anon;
revoke all on function public.sync_overtime_reassignment_flag() from public, anon;
revoke all on function public.guard_ot_reassignment_flag() from public, anon;
revoke all on function public.guard_time_entry_delete_with_ot_reassignment() from public, anon;
