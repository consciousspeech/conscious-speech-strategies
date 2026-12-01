-- Let staff add and edit students at their own schools
--
-- Creating, editing and archiving students were all made admin-only by the
-- HIPAA work, so an SLPA filling in the Add Student form only found out at
-- Save, with a row-level-security error. Rachel asked for staff to be able
-- to add and edit students at the schools they are assigned to, with
-- archiving still hers.
--
-- Only INSERT and UPDATE change. Reading is untouched (already limited to a
-- staff member's own schools) and DELETE stays admin-only.

-- The old policies are dropped by lookup rather than by name: their names are
-- quoted identifiers with spaces, which do not survive being piped to the CLI
-- through a shell.
do $$
declare
  r record;
begin
  for r in
    select p.polname as pol
    from pg_policy p
    join pg_class c on c.oid = p.polrelid
    where c.relname = 'students' and p.polcmd in ('a', 'w')
  loop
    execute format('drop policy if exists %I on public.students', r.pol);
  end loop;
end $$;

-- Adding: a staff member may create a student only at a school they are
-- assigned to. coalesce because `archived` is nullable -- a bare
-- `archived = false` would be NULL for a row that left it unset, and a NULL
-- check fails, which would block the insert outright.
create policy students_insert_own_schools
  on public.students for insert to authenticated
  with check (
    public.is_admin()
    or (public.staff_can_access_school(school_id) and coalesce(archived, false) = false)
  );

-- Editing: USING says which rows a staff member may change, WITH CHECK says
-- what those rows may become. Both are needed, and both matter here:
--
--   * without WITH CHECK, a staff member could move a student to a school
--     they have no access to, losing sight of them;
--   * the archived test is what keeps archiving with Rachel. The Archive
--     Student button is an UPDATE setting archived = true, not a DELETE, so
--     an admin-only DELETE policy would not have stopped it. A staff member
--     can only act on an active student and can only leave it active.
create policy students_update_own_schools
  on public.students for update to authenticated
  using (
    public.is_admin()
    or (public.staff_can_access_school(school_id) and coalesce(archived, false) = false)
  )
  with check (
    public.is_admin()
    or (public.staff_can_access_school(school_id) and coalesce(archived, false) = false)
  );
