-- What the master dashboard adds: authenticator set-up, stops by the team, hidden reviews, messages.
alter table admins add column totp_pending_enc text, add column last_sign_in_at timestamptz,
  -- The time step of the last code that signed them in: a code works once.
  add column totp_used bigint not null default 0;

-- A listing the team took off sale stays off, however the shop saves it again (even after removing it).
create table offer_holds (
  shop_id text not null,
  item_id text not null,
  why text not null,
  held_by text not null,
  at timestamptz not null default now(),
  primary key (shop_id, item_id)
);
create function keep_offer_held() returns trigger language plpgsql as $$
declare reason text;
begin
  select why into reason from offer_holds where shop_id = new.shop_id and item_id = new.item_id;
  if found then
    new.st := 'off';
    new.why := reason;
  end if;
  return new;
end $$;
create trigger offers_held before insert or update on offers for each row execute function keep_offer_held();

alter table boosts add column held boolean not null default false, add column held_why text not null default '';
create function keep_boost_held() returns trigger language plpgsql as $$
begin
  if new.held then new.active := false; end if;
  return new;
end $$;
create trigger boosts_held before insert or update on boosts for each row execute function keep_boost_held();

alter table reviews add column hidden boolean not null default false;
alter table returns add column photos jsonb not null default '[]';
alter table bags add column team_reminded_at timestamptz;

-- What the team sent to customers and shops.
create table messages (
  id bigint generated always as identity primary key,
  to_kind text not null,
  to_id text not null default '',
  title text not null,
  body text not null,
  go text not null default '',
  sent int not null,
  sent_by text not null,
  at timestamptz not null default now()
);

create index orders_newest on orders (created_at desc);
create index bookings_newest on bookings (created_at desc);
create index audit_at on audit_log (at);
