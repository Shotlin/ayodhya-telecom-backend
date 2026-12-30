-- Chat about an online order, kept with each parcel so a shop sees only its own part.
alter table shipments add column msgs jsonb not null default '[]';
