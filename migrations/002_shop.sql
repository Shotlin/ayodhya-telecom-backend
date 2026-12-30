-- The shared marketplace: catalogue, stock, orders, services, money.

create table content (
  k text primary key,
  data jsonb not null,
  updated_at timestamptz not null default now()
);

create table products (
  id text primary key,
  cat text not null,
  sub text not null default '',
  name text not null,
  img text not null default '',
  brand text not null default '',
  spec text not null default '',
  extra jsonb not null default '{}',    -- rating, reviews, tags, vibe, bg, score, pn, fits, layer
  sort int not null default 100000,
  st text not null default 'live' check (st in ('live','hidden','auction','used')),
  search text generated always as (lower(name || ' ' || sub || ' ' || brand || ' ' || spec)) stored,
  created_at timestamptz not null default now()
);
create index products_list on products (sort, id) where st in ('live','used');
create index products_cat on products (cat, sub, sort, id) where st in ('live','used');
create index products_search on products using gin (search gin_trgm_ops);

-- The one stock truth for a product in one shop. Every stock change locks its row.
create table stock_items (
  shop_id text not null references shops(id),
  item_id text not null,
  qty int not null default 0,           -- counted from moves, or from ready units when serial
  reserved int not null default 0 check (reserved >= 0),  -- held for online orders not yet taken off the shelf
  serial boolean not null default false, -- tracked unit by unit (IMEI / serial)
  kind text not null default '',
  name text not null default '',
  spec text not null default '',
  cat text not null default '',
  img text not null default '',
  cost int not null default 0,
  price int not null default 0,
  mrp int not null default 0,
  primary key (shop_id, item_id)
);

-- One seller's listing of a product. Customers only ever see id, node, price, mrp, stock, eta.
create table offers (
  id text primary key,
  product_id text not null references products(id),
  shop_id text not null,
  item_id text not null,
  price int not null check (price > 0),
  mrp int not null check (mrp >= price),
  eta int not null default 30,
  st text not null default 'review' check (st in ('live','off','review','rejected')),
  why text not null default '',
  updated_at timestamptz not null default now(),
  unique (shop_id, item_id),
  foreign key (shop_id, item_id) references stock_items(shop_id, item_id)
);
create index offers_product on offers (product_id) where st = 'live';

create table listing_requests (
  id bigint generated always as identity primary key,
  shop_id text not null references shops(id),
  item_id text not null,
  kind text not null check (kind in ('new','used')),
  data jsonb not null,
  st text not null default 'review' check (st in ('review','live','rejected','gone')),
  why text not null default '',
  product_id text,
  created_at timestamptz not null default now()
);
create unique index listing_open on listing_requests (shop_id, item_id, kind) where st = 'review';

-- The shop's own books, as the vendor app keeps them.
create table records (
  shop_id text not null references shops(id),
  book text not null,
  id text not null,
  data jsonb not null,
  up bigint not null default 0,
  rev bigint not null,
  deleted boolean not null default false,
  primary key (shop_id, book, id)
);
create index records_rev on records (shop_id, rev);

-- Books every shop sees: community posts, shared match lists.
create sequence shared_rev;
create table shared (
  book text not null,
  id text not null,
  data jsonb not null,
  shop_id text,
  rev bigint not null,
  deleted boolean not null default false,
  primary key (book, id)
);
create index shared_rev_i on shared (rev);

create table addresses (
  id text primary key,
  user_id bigint not null references users(id),
  tag text not null,
  line text not null,
  area text not null,
  pin text not null default '',
  extra jsonb not null default '{}',
  deleted boolean not null default false,
  created_at timestamptz not null default now()
);
create index addresses_user on addresses (user_id) where not deleted;

create table wishlist (
  user_id bigint not null references users(id),
  product_id text not null,
  created_at timestamptz not null default now(),
  primary key (user_id, product_id)
);

create table bags (
  user_id bigint primary key references users(id),
  items jsonb not null default '{}',
  updated_at timestamptz not null default now(),
  reminded_at timestamptz
);
create index bags_age on bags (updated_at);

-- Whose waiting bag a shop's "carts" record stands for. The shop only ever sees an area.
create table cart_owners (
  shop_id text not null references shops(id),
  cart_id text not null,
  user_id bigint not null references users(id),
  at timestamptz not null default now(),
  primary key (shop_id, cart_id)
);
create index cart_owners_user on cart_owners (user_id, at desc);

create table money_txns (
  id bigint generated always as identity primary key,
  user_id bigint not null references users(id),
  kind text not null check (kind in ('wallet','coins')),
  amount int not null,
  title text not null,
  ref text not null default '',
  at timestamptz not null default now()
);
create index money_txns_user on money_txns (user_id, id desc);

create table notifications (
  id bigint generated always as identity primary key,
  user_id bigint not null references users(id),
  t text not null,
  d text not null,
  go text not null default '',
  unread boolean not null default true,
  at timestamptz not null default now()
);
create index notifications_user on notifications (user_id, id desc);

create table coupons (
  code text primary key,
  shop_id text references shops(id),    -- null: an Ayodhya Telecom coupon; else paid for by that shop
  t text not null default '',
  d text not null default '',
  save int not null default 0,          -- rupees off
  pct int not null default 0,           -- percent off (shop coupons)
  min int not null default 0,
  rule text not null default 'flat' check (rule in ('flat','accessories10','firstPhone','combo','percent')),
  first_only boolean not null default false,
  ends_at timestamptz,
  active boolean not null default true,
  used int not null default 0,
  user_id bigint references users(id)   -- set when the offer is for one person only
);

create sequence order_no start 2848;
create sequence shipment_no start 2852;
create sequence repair_no start 319;
create sequence sell_no start 105;
create sequence return_no start 119;
create sequence business_no start 1;
create sequence payout_no start 13;
create sequence auction_no start 1;
create sequence review_no start 1;
create sequence cart_no start 1;
create sequence address_no start 4;
create sequence product_no start 1;

create table orders (
  id text primary key,
  user_id bigint not null references users(id),
  st text not null default 'live' check (st in ('live','delivered','cancelled','returned')),
  items jsonb not null,
  sub int not null,
  bonus int not null default 0,
  combo int not null default 0,
  coupon text not null default '',
  coupon_off int not null default 0,
  coins_used int not null default 0,
  wallet_used int not null default 0,
  tip int not null default 0,
  total int not null,                   -- what the order is worth to the customer
  due int not null,                     -- still to be paid after coins and wallet
  payment text not null,
  pay_state text not null default 'due' check (pay_state in ('due','paid','refunded')),
  address jsonb not null,
  code text not null,                   -- the customer tells this to the rider
  eta_at timestamptz not null,
  created_at timestamptz not null default now(),
  delivered_at timestamptz
);
create index orders_user on orders (user_id, created_at desc, id);
create index orders_live on orders (created_at) where st = 'live';

create table payouts (
  id text primary key,
  shop_id text not null references shops(id),
  amt int not null,
  lines jsonb not null,
  st text not null default 'due' check (st in ('due','sent')),
  utr text not null default '',
  created_at timestamptz not null default now(),
  sent_at timestamptz
);
create index payouts_shop on payouts (shop_id, created_at desc);

create table shipments (
  id text primary key,
  order_id text not null references orders(id),
  shop_id text not null references shops(id),
  st text not null default 'new' check (st in ('new','packing','packed','way','done','off','back')),
  items jsonb not null,
  total int not null,
  fee int not null,
  shop_discount int not null default 0,
  net int not null,
  eta int not null default 30,
  carrier jsonb not null default '{}',
  why text not null default '',
  code_tries int not null default 0,
  tried text[] not null default '{}',
  payout_id text references payouts(id),
  created_at timestamptz not null default now(),
  done_at timestamptz
);
create index shipments_order on shipments (order_id);
create index shipments_shop on shipments (shop_id, st);
create index shipments_unpaid on shipments (done_at) where st = 'done' and payout_id is null;

create table reservations (
  shipment_id text not null references shipments(id),
  shop_id text not null,
  item_id text not null,
  qty int not null check (qty > 0),
  st text not null default 'held' check (st in ('held','taken','released')),
  primary key (shipment_id, item_id),
  foreign key (shop_id, item_id) references stock_items(shop_id, item_id)
);

create table bookings (
  id text primary key,
  user_id bigint not null references users(id),
  kind text not null check (kind in ('repair','sell','exchange','business')),
  st text not null default 'new',       -- new, quote, yes, done, back, no, cancelled
  stage int not null default 0,
  details jsonb not null,
  secret_enc text,                      -- payout account details
  quote int not null default 0,
  offer int,
  why text not null default '',
  shop_id text references shops(id),
  tried text[] not null default '{}',
  job_id text not null default '',
  msgs jsonb not null default '[]',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index bookings_user on bookings (user_id, created_at desc);
create index bookings_shop on bookings (shop_id, st);

create table returns (
  id text primary key,
  user_id bigint not null references users(id),
  order_id text not null references orders(id),
  shipment_id text not null unique references shipments(id),
  shop_id text not null,
  name text not null,
  img text not null default '',
  qty int not null,
  amt int not null,
  why text not null,
  note text not null default '',
  slot text not null default '',
  refund_to text not null default 'source',
  st text not null default 'ask' check (st in ('ask','coming','check','team','done','no')),
  reply text not null default '',
  msgs jsonb not null default '[]',
  created_at timestamptz not null default now()
);
create index returns_user on returns (user_id);

create table auctions (
  id text primary key,
  shop_id text not null references shops(id),
  old_id text not null,
  product_id text not null references products(id),
  name text not null,
  img text not null default '',
  grade text not null default '',
  start int not null check (start > 0),
  reserve int not null,
  buy_now int not null default 0,
  inc int not null default 200,
  fee int not null default 99,
  bid int not null default 0,
  bids int not null default 0,
  top_user bigint references users(id),
  start_at timestamptz not null default now(),
  end_at timestamptz not null,
  st text not null default 'on' check (st in ('on','won','unsold','off','paid'))
);
create index auctions_open on auctions (end_at) where st = 'on';

create table bids (
  id bigint generated always as identity primary key,
  auction_id text not null references auctions(id),
  user_id bigint not null references users(id),
  amount int not null,
  deposit int not null default 0,
  refunded boolean not null default false,
  at timestamptz not null default now()
);
create index bids_auction on bids (auction_id, id desc);

create table reviews (
  id text primary key,
  shop_id text not null references shops(id),
  user_id bigint not null references users(id),
  order_id text not null,
  product_id text not null,
  stars int not null check (stars between 1 and 5),
  about text not null,
  body text not null default '',
  reply text not null default '',
  at timestamptz not null default now(),
  unique (user_id, order_id, product_id)
);

create table tickets (
  id text not null,
  shop_id text references shops(id),
  user_id bigint references users(id),
  title text not null,
  st text not null default 'open',
  msgs jsonb not null default '[]',
  updated_at timestamptz not null default now(),
  primary key (shop_id, id)
);

create table stolen_imeis (
  imei text primary key,
  note text not null default '',
  at timestamptz not null default now()
);
