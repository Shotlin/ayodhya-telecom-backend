-- Real online payments (Razorpay), connectors set from the dashboard, and map usage counts.

-- An order waiting for its online payment holds stock but is not yet shown to any shop.
alter table orders drop constraint orders_st_check;
alter table orders add constraint orders_st_check check (st in ('paying','live','delivered','cancelled','returned'));
alter table orders drop constraint orders_pay_state_check;
alter table orders add constraint orders_pay_state_check check (pay_state in ('pending','due','paid','refunded'));
-- What to give back if the payment never comes: wallet, coins, coupon, auction deposit, bag lines.
alter table orders add column pay_hold jsonb not null default '{}';
alter table shipments drop constraint shipments_st_check;
alter table shipments add constraint shipments_st_check check (st in ('hold','new','packing','packed','way','done','off','back'));
create index orders_paying on orders (user_id) where st = 'paying';
create index orders_unpaid_age on orders (created_at) where st = 'paying';

-- One row for each order opened at the payment gateway.
create table payments (
  id bigint generated always as identity primary key,
  order_id text not null references orders(id),
  user_id bigint not null references users(id),
  gateway_order text not null unique,
  amount int not null check (amount > 0),
  st text not null default 'open' check (st in ('open','paid','closed')),
  payment_id text unique,
  method text not null default '',
  test boolean not null default false,
  checks int not null default 0,
  next_check timestamptz,                 -- null: no more need to ask the gateway
  created_at timestamptz not null default now(),
  paid_at timestamptz
);
create unique index payments_one_open on payments (order_id) where st = 'open';
create index payments_order on payments (order_id);
create index payments_check on payments (next_check) where next_check is not null;

-- Money going back the way it came. Queued with the change that caused it, sent afterwards.
create table refunds (
  id bigint generated always as identity primary key,
  payment_row bigint not null references payments(id),
  order_id text not null references orders(id),
  user_id bigint not null references users(id),
  amount int not null check (amount > 0),
  why text not null default '',
  st text not null default 'queued' check (st in ('queued','sent','done','failed','wallet')),
  gateway_refund text unique,
  tries int not null default 0,
  round int not null default 0,           -- goes up when the team retries a refused one
  next_at timestamptz not null default now(),
  note text not null default '',
  created_at timestamptz not null default now(),
  done_at timestamptz
);
create index refunds_due on refunds (next_at) where st in ('queued','sent');
create index refunds_payment on refunds (payment_row);

-- Gateway messages already handled, by their id.
create table webhook_events (
  id text primary key,
  event text not null,
  at timestamptz not null default now()
);

-- Keys of outside services, set by the owner in the dashboard. Secrets are encrypted with DATA_KEY.
create table connectors (
  id text primary key,
  enabled boolean not null default true,
  secrets_enc text not null default '',
  settings jsonb not null default '{}',
  test_ok boolean,
  test_note text not null default '',
  tested_at timestamptz,
  updated_at timestamptz not null default now(),
  updated_by text not null default ''
);

-- Calls made to outside services each day, so a bill cannot run away unnoticed.
create table api_usage (
  day date not null,
  api text not null,
  n int not null default 0,
  primary key (day, api)
);
