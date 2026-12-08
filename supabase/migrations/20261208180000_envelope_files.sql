-- Files kept with an envelope of category "memories" (photos, PDF): encrypted on the owner's phone, part by part, under
-- keys that travel inside the sealed envelope (the app's docs/crypto-protocol.md, "Files"). The objects are in a private
-- bucket only handover reads and writes; this table says what is in it.
--
-- handover.files: one row per file, from its reservation until its objects are really deleted. No foreign key to the
-- contract: a deleted draft's files must still be found to be erased. `deleted_at` marks what is to erase; the event
-- files.purge_due (handover to itself) erases it at once, and the daily retention catches what was missed.
--
-- Prerequisites: migrations 20261014220000 (handover) and 20261014180000 (messaging.subscriptions). Tested on PGlite
-- with every other migration (npm test); the bucket exists on Supabase only. Idempotent.
begin;

create table if not exists handover.files (
  id uuid primary key default gen_random_uuid(),
  contract_id uuid not null,
  owner_id text not null,
  -- Encrypted bytes, every part together.
  size integer not null check (size > 0),
  parts integer not null check (parts > 0),
  -- The parts received so far (1 to `parts`).
  uploaded_parts integer[] not null default '{}',
  created_at timestamptz not null default now(),
  -- Set by the sealing that lists it: it can no longer be written.
  attached_at timestamptz,
  deleted_at timestamptz
);

create index if not exists files_contract_id_idx on handover.files (contract_id);
create index if not exists files_owner_id_idx on handover.files (owner_id);

alter table handover.files enable row level security;
drop policy if exists service_access on handover.files;
create policy service_access on handover.files to svc_handover using (true) with check (true);

insert into messaging.subscriptions (event_type, queue)
values ('files.purge_due', 'handover')
on conflict do nothing;

-- The bucket: private, 4 MiB an object (one part). No policy on storage.objects: the public keys of the project have no
-- access to it, only the S3 keys the server holds.
do $$
begin
  if to_regclass('storage.buckets') is not null then
    insert into storage.buckets (id, name, public, file_size_limit)
    values ('envelope-files', 'envelope-files', false, 4194304)
    on conflict (id) do nothing;
  end if;
end $$;

-- Rights come from the default privileges of schema handover (20261013230000); check them, and that the bucket is
-- private if it was there already.
do $$
declare
  problems text[] := '{}';
  p text;
  is_public boolean;
begin
  foreach p in array array['SELECT', 'INSERT', 'UPDATE', 'DELETE'] loop
    if not has_table_privilege('svc_handover', 'handover.files', p) then
      problems := problems || format('svc_handover lacks %s on handover.files', p);
    end if;
  end loop;
  if not exists (
    select 1 from messaging.subscriptions where event_type = 'files.purge_due' and queue = 'handover'
  ) then
    problems := problems || 'files.purge_due is not routed to handover'::text;
  end if;
  if to_regclass('storage.buckets') is not null then
    execute 'select public from storage.buckets where id = ''envelope-files''' into is_public;
    if is_public is distinct from false then
      problems := problems || 'the bucket envelope-files is missing or public'::text;
    end if;
  end if;
  if cardinality(problems) > 0 then
    raise exception 'Not as expected, nothing was applied: %', array_to_string(problems, '; ');
  end if;
end $$;

commit;
