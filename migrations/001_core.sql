-- Core: people, sign-in, safety rails.
-- Money is whole rupees (int) unless a column ends in _p, which is paise (bigint). Times are timestamptz.
create extension if not exists pg_trgm;

create table users (
  id bigint generated always as identity primary key,
  phone text not null unique,
  name text not null default '',
  email text not null default '',
  wallet int not null default 0 check (wallet >= 0),
  coins int not null default 0 check (coins >= 0),
  blocked boolean not null default false,
  created_at timestamptz not null default now()
);

create table admins (
  id bigint generated always as identity primary key,
  username text not null unique,
  pass_hash text not null,
  role text not null default 'admin' check (role in ('owner','admin','approver','support')),
  totp_secret_enc text,
  failed int not null default 0,
  locked_until timestamptz,
  active boolean not null default true,
  created_at timestamptz not null default now()
);

create table shops (
  id text primary key,
  owner_phone text not null unique,
  node text not null unique,            -- opaque "ships from here" id shown to customers
  st text not null default 'none' check (st in ('none','review','fix','approved','suspended','closed')),
  why text not null default '',
  name text not null default '',
  owner_name text not null default '',
  addr text not null default '',
  pin text not null default '',
  area text not null default '',
  gst text not null default '',
  state_code text not null default '09',
  does text[] not null default '{}',
  fee_pct numeric(5,2) not null default 5,
  open boolean not null default true,
  auto boolean not null default false,
  bank_enc text,
  invoice_prefix text not null default 'INV',
  rev bigint not null default 0,        -- bumps on every change of the shop's books; orders the sync cursor
  close_asked_at timestamptz,
  created_at timestamptz not null default now(),
  approved_at timestamptz
);
create index shops_pick on shops (st, open, pin);

create table shop_docs (
  shop_id text not null references shops(id),
  k text not null,
  pic text not null default '',
  st text not null default 'look' check (st in ('','look','ok','bad')),
  why text not null default '',
  updated_at timestamptz not null default now(),
  primary key (shop_id, k)
);

create table sessions (
  token_hash bytea primary key,
  kind text not null check (kind in ('customer','vendor','staff','admin')),
  user_id bigint references users(id),
  shop_id text references shops(id),
  staff_id text,
  admin_id bigint references admins(id),
  perm_rev bigint not null default 0,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  seen_at timestamptz not null default now()
);
create index sessions_shop on sessions (shop_id) where shop_id is not null;
create index sessions_user on sessions (user_id) where user_id is not null;
create index sessions_expiry on sessions (expires_at);

create table otp_codes (
  phone text not null,
  app text not null,
  code_hash bytea not null,
  tries int not null default 0,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  primary key (phone, app)
);

create table rate_hits (
  k text not null,
  at timestamptz not null default now()
);
create index rate_hits_k on rate_hits (k, at);

-- A write that arrives twice is answered with the first answer.
create table idempotency (
  scope text not null,
  k text not null,
  route text not null,
  req_hash bytea not null,
  status int,
  body jsonb,
  created_at timestamptz not null default now(),
  primary key (scope, k)
);
create index idempotency_age on idempotency (created_at);

create table audit_log (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  actor text not null,                  -- e.g. admin:1, shop:shp_x, staff:shp_x:E-1, user:7, system
  shop_id text,
  action text not null,
  target text not null default '',
  detail jsonb not null default '{}',
  ip text not null default ''
);
create index audit_shop on audit_log (shop_id, id desc);
create index audit_target on audit_log (target, id desc);

create function forbid_change() returns trigger language plpgsql as $$
begin
  raise exception '% rows cannot be changed or removed', tg_table_name using errcode = 'restrict_violation';
end $$;
create trigger audit_frozen before update or delete on audit_log for each row execute function forbid_change();

create table files (
  owner text not null,                  -- shop:<id> or user:<id>
  name text not null,
  size int not null,
  mime text not null,
  encrypted boolean not null default false,
  created_at timestamptz not null default now(),
  primary key (owner, name)
);

create table push_outbox (
  id bigint generated always as identity primary key,
  to_kind text not null,
  to_id text not null,
  title text not null,
  body text not null,
  go text not null default '',
  created_at timestamptz not null default now(),
  sent_at timestamptz,
  tries int not null default 0
);
create index push_waiting on push_outbox (id) where sent_at is null;

create table devices (
  token text primary key,
  to_kind text not null,
  to_id text not null,
  updated_at timestamptz not null default now()
);
create index devices_to on devices (to_kind, to_id);
