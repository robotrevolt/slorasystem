-- Enforce that analyses and pipeline events can only reference a property
-- belonging to the same workspace recorded on the child row.
--
-- Existing property_id foreign keys may remain in place; these composite
-- foreign keys add the missing workspace-consistency guarantee.

create unique index if not exists properties_workspace_id_id_uidx
  on public.properties (workspace_id, id);

create index if not exists property_analyses_workspace_property_idx
  on public.property_analyses (workspace_id, property_id);

create index if not exists pipeline_events_workspace_property_idx
  on public.pipeline_events (workspace_id, property_id);

do $migration$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'property_analyses_workspace_property_fkey'
      and conrelid = 'public.property_analyses'::regclass
  ) then
    alter table public.property_analyses
      add constraint property_analyses_workspace_property_fkey
      foreign key (workspace_id, property_id)
      references public.properties (workspace_id, id)
      on delete cascade;
  end if;

  if not exists (
    select 1
    from pg_constraint
    where conname = 'pipeline_events_workspace_property_fkey'
      and conrelid = 'public.pipeline_events'::regclass
  ) then
    alter table public.pipeline_events
      add constraint pipeline_events_workspace_property_fkey
      foreign key (workspace_id, property_id)
      references public.properties (workspace_id, id)
      on delete cascade;
  end if;
end
$migration$;
