-- An exchange places the order for the new phone; boosts rank a listing and are paid per click.

alter table bookings add column order_id text;

-- What the old phone and the bonus take off the new phone's order.
alter table orders
  add column swap_id text,
  add column swap_value int not null default 0;

-- The vendor app's boost records are copies of these rows.
create table boosts (
  shop_id text not null references shops(id),
  id text not null,
  item_id text not null,
  day_cap int not null check (day_cap > 0),
  active boolean not null default true,
  views int not null default 0,
  clicks int not null default 0,
  orders int not null default 0,
  spent int not null default 0,
  day date,
  day_spent int not null default 0,
  dirty boolean not null default false,   -- counts changed since the shop's copy was written
  created_at timestamptz not null default now(),
  primary key (shop_id, id)
);
create index boosts_item on boosts (shop_id, item_id);

-- One paid click per visitor per boost per day.
create table boost_clicks (
  shop_id text not null,
  boost_id text not null,
  day date not null,
  who text not null,
  user_id bigint,
  at timestamptz not null default now(),
  primary key (shop_id, boost_id, day, who)
);
create index boost_clicks_user on boost_clicks (user_id, at) where user_id is not null;
