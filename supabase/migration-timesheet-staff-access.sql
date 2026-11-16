-- Staff access to their own submitted timesheets
--
-- Until now a submitted timesheet was only reachable from Payments, which is
-- admin-only, so the person who submitted it could never look at it again.
-- This adds the Timesheets page for staff and closes three holes that the
-- original blanket "authenticated can do anything" policies left open.
--
-- NOTHING here widens what staff can reach. Every policy below is narrower
-- than the one it replaces.

-- ── 1. Record who submitted a timesheet ────────────────────────────────
--
-- A timesheet records WHOSE hours it covers (user_id) but not who created
-- it. Rachel can submit on a staff member's behalf, and those submissions
-- are hers to manage, not theirs to see -- which is impossible to honour
-- without knowing who pressed the button.
alter table public.timesheets
  add column if not exists submitted_by uuid references public.profiles(id) on delete set null;

-- Existing rows are treated as self-submitted. Rachel confirmed she had
-- already deleted the on-behalf timesheets she created, so everything left
-- belongs to the person it names.
update public.timesheets set submitted_by = user_id where submitted_by is null;

-- ── 2. Withdrawal requests ─────────────────────────────────────────────
--
-- Staff cannot delete or alter a submitted timesheet. They can ask for one
-- to be withdrawn, which just raises a flag for Rachel; she decides.
alter table public.timesheets
  add column if not exists withdrawal_requested_at timestamptz,
  add column if not exists withdrawal_reason text;

-- -- 3. Policies --------------------------------------------------------
--
-- Every policy on these two tables is replaced, so the old blanket
-- "authenticated can do anything" rules go whatever they were named. They
-- are dropped by lookup rather than by name: the names are quoted
-- identifiers with spaces in them, which do not survive being piped to the
-- CLI through a shell, and dropping the whole set is what we want anyway.
do $$
declare
  r record;
begin
  for r in
    select c.relname as tbl, p.polname as pol
    from pg_policy p
    join pg_class c on c.oid = p.polrelid
    where c.relname in ('timesheets', 'timesheet_hours')
  loop
    execute format('drop policy if exists %I on public.%I', r.pol, r.tbl);
  end loop;
end $$;

-- Reading: was any signed-in user, for every timesheet including other
-- people's. Now your own, or anything if you are an admin.
create policy timesheets_read_own_or_admin
  on public.timesheets for select to authenticated
  using (user_id = auth.uid() or public.is_admin());

create policy timesheet_hours_read_own_or_admin
  on public.timesheet_hours for select to authenticated
  using (
    exists (
      select 1 from public.timesheets t
      where t.id = timesheet_id and (t.user_id = auth.uid() or public.is_admin())
    )
  );

-- Inserting: staff submit for themselves, admins for anyone. submitted_by
-- now has to be honest, or the rule that hides an admin's on-behalf
-- submissions could be sidestepped by sending a different value.
create policy timesheets_insert_self_or_admin
  on public.timesheets for insert to authenticated
  with check (
    (user_id = auth.uid() and submitted_by = auth.uid())
    or public.is_admin()
  );

create policy timesheet_hours_insert_self_or_admin
  on public.timesheet_hours for insert to authenticated
  with check (
    exists (
      select 1 from public.timesheets t
      where t.id = timesheet_id and (t.user_id = auth.uid() or public.is_admin())
    )
  );

-- Updating: was any signed-in user, who could therefore have set their own
-- timesheet to approved. Now admins only. A staff member's withdrawal
-- request goes through /api/timesheets/request-withdrawal, which checks
-- ownership on the server and writes only the two withdrawal columns, so
-- staff need no update rights on the table at all.
create policy timesheets_update_admin
  on public.timesheets for update to authenticated
  using (public.is_admin());

create policy timesheet_hours_update_admin
  on public.timesheet_hours for update to authenticated
  using (public.is_admin());

-- Deleting: staff could remove their own timesheets, though no button ever
-- offered it. Withdrawal is a request now, so deleting is admin-only in the
-- database as well as in the interface.
create policy timesheets_delete_admin
  on public.timesheets for delete to authenticated
  using (public.is_admin());

create policy timesheet_hours_delete_admin
  on public.timesheet_hours for delete to authenticated
  using (public.is_admin());
