-- Shop ERP. The books themselves (units, lots, sales, crn, supbook ...) live in `records`,
-- in the same shape the vendor app keeps them. These tables are the guards around them.

-- Server-made numbers, one series per shop.
create table counters (
  shop_id text not null,
  k text not null,
  n bigint not null,
  primary key (shop_id, k)
);

-- An IMEI or serial can be in one shop's stock only once. Freed when the unit is sold or sent back.
create table unit_codes (
  shop_id text not null references shops(id),
  code text not null,
  unit_id text not null,
  primary key (shop_id, code)
);
create index unit_codes_unit on unit_codes (shop_id, unit_id);

-- Every change to a money or stock document is kept, so a corrected or removed bill leaves a trace.
create table record_history (
  id bigint generated always as identity primary key,
  shop_id text not null,
  book text not null,
  rec_id text not null,
  data jsonb,                            -- as it was before the change; null for a new record
  actor text not null,
  at timestamptz not null default now()
);
create index record_history_rec on record_history (shop_id, book, rec_id, id desc);
create trigger history_frozen before update or delete on record_history for each row execute function forbid_change();

-- Ayodhya Telecom's own double-entry book: customer money, what is owed to shops, fees, payouts.
-- Entries are never edited; a correction is a new entry. Amounts are paise.
create table journal (
  id bigint generated always as identity primary key,
  day date not null,
  ref text not null,
  memo text not null default '',
  actor text not null,
  created_at timestamptz not null default now()
);
create index journal_day on journal (day, id);

create table journal_lines (
  entry_id bigint not null references journal(id),
  account text not null,
  party text not null default '',
  debit_p bigint not null default 0 check (debit_p >= 0),
  credit_p bigint not null default 0 check (credit_p >= 0),
  check ((debit_p = 0) <> (credit_p = 0))
);
create index journal_lines_entry on journal_lines (entry_id);
create index journal_lines_account on journal_lines (account, party);

create trigger journal_frozen before update or delete on journal for each row execute function forbid_change();
create trigger journal_lines_frozen before update or delete on journal_lines for each row execute function forbid_change();

create function journal_balanced() returns trigger language plpgsql as $$
begin
  if (select coalesce(sum(debit_p), 0) - coalesce(sum(credit_p), 0) from journal_lines where entry_id = new.entry_id) <> 0 then
    raise exception 'journal entry % does not balance', new.entry_id using errcode = 'check_violation';
  end if;
  return null;
end $$;
create constraint trigger journal_balance after insert on journal_lines deferrable initially deferred for each row execute function journal_balanced();
