-- Persist sourced short-term-rental market research separately from user-entered financial scenarios.
create table if not exists public.market_data_snapshots (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  property_id uuid not null,
  provider text not null,
  query_address text not null,
  resolved_address text,
  uprn text,
  postcode text,
  bedrooms integer,
  market_data jsonb not null default '{}'::jsonb,
  property_estimate jsonb not null default '{}'::jsonb,
  retrieved_at timestamptz not null default now(),
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  constraint market_data_snapshots_bedrooms_check check (bedrooms is null or bedrooms >= 0),
  constraint market_data_snapshots_workspace_property_fk
    foreign key (workspace_id, property_id)
    references public.properties(workspace_id, id) on delete cascade
);

create index if not exists market_data_snapshots_property_retrieved_idx
  on public.market_data_snapshots (workspace_id, property_id, retrieved_at desc);

alter table public.market_data_snapshots enable row level security;

drop policy if exists market_data_snapshots_member_manage on public.market_data_snapshots;
create policy market_data_snapshots_member_manage
  on public.market_data_snapshots
  for all
  to authenticated
  using (public.is_workspace_member(workspace_id))
  with check (public.is_workspace_member(workspace_id));

grant select, insert, update, delete on public.market_data_snapshots to authenticated;
