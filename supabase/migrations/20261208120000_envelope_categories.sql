-- Two more categories of envelopes: "letter" (a few words to someone) and "memories" (photos and papers), both under the
-- ordinary rules. "networks" now also covers the cloud: "storage" stays valid for the envelopes that have it (their log,
-- a hash chain, names it) and shows under the same name; the app no longer offers it. No row changes.
--
-- Prerequisite: migration 20261122120000 (contracts_category_check). Tested on PGlite with every other migration
-- (npm test). Idempotent.
begin;

alter table handover.contracts drop constraint if exists contracts_category_check;
alter table handover.contracts
  add constraint contracts_category_check
  check (category in ('letter', 'memories', 'networks', 'devices', 'storage', 'finances'));

commit;
