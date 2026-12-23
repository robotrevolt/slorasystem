-- LoraLocating workspace ownership hardening
-- Apply in Supabase SQL Editor before enabling workspace onboarding.
-- This replaces the previously created owner policy whose workspace comparison
-- was tautological and adds a safe RPC for creating the first workspace owner.

create or replace function public.is_workspace_owner(target_workspace uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $function$
  select exists (
    select 1
    from public.workspace_members wm
    where wm.workspace_id = target_workspace
      and wm.user_id = auth.uid()
      and wm.role = 'owner'
  );
$function$;

revoke all on function public.is_workspace_owner(uuid) from public;
grant execute on function public.is_workspace_owner(uuid) to authenticated;

drop policy if exists "owners manage workspace members" on public.workspace_members;

create policy "owners manage workspace members"
on public.workspace_members
for all
to authenticated
using (public.is_workspace_owner(workspace_id))
with check (public.is_workspace_owner(workspace_id));

-- The first membership cannot be inserted through the owner-only policy because
-- no owner exists yet. This function creates the workspace and its owner as one
-- transaction, using the authenticated caller as the owner.
create or replace function public.create_workspace(workspace_name text)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
declare
  new_workspace_id uuid;
  clean_name text;
begin
  if auth.uid() is null then
    raise exception 'Authentication required';
  end if;

  clean_name := nullif(btrim(workspace_name), '');
  if clean_name is null then
    raise exception 'Workspace name is required';
  end if;

  insert into public.workspaces (name)
  values (clean_name)
  returning id into new_workspace_id;

  insert into public.workspace_members (workspace_id, user_id, role)
  values (new_workspace_id, auth.uid(), 'owner');

  return new_workspace_id;
end;
$function$;

revoke all on function public.create_workspace(text) from public;
grant execute on function public.create_workspace(text) to authenticated;

comment on function public.is_workspace_owner(uuid) is
  'True only when the authenticated user is an owner of the requested workspace.';
comment on function public.create_workspace(text) is
  'Creates a workspace and assigns the authenticated caller as its first owner.';
