-- Шежіре: курс истории Казахстана к ЕНТ.
-- Сервер ходит в базу напрямую (роль postgres), поэтому RLS включён без политик:
-- через публичный REST API Supabase эти таблицы недоступны никому.
-- Время хранится в миллисекундах Unix (bigint), как его использует код сервера.

create table users (
  id bigint generated always as identity primary key,
  email text not null unique,
  name text not null,
  phone text not null default '',
  pass_hash text not null,
  access_until bigint not null default 0,
  created_at bigint not null
);

create table sessions (
  token text primary key,
  user_id bigint not null references users(id) on delete cascade,
  expires_at bigint not null
);
create index sessions_user_id_idx on sessions(user_id);

create table orders (
  id bigint generated always as identity primary key,
  no text not null unique,
  user_id bigint not null references users(id) on delete cascade,
  plan text not null,
  amount integer not null check (amount > 0),
  method text not null check (method in ('card', 'kaspi')),
  status text not null check (status in ('new', 'pending', 'paid', 'rejected')),
  provider_tx text,
  created_at bigint not null,
  paid_at bigint
);
create index orders_user_id_idx on orders(user_id);

create table attempts (
  id bigint generated always as identity primary key,
  user_id bigint not null references users(id) on delete cascade,
  module integer not null,
  score integer not null,
  total integer not null,
  answers jsonb not null,
  created_at bigint not null
);
create index attempts_user_module_idx on attempts(user_id, module);

create table notes (
  user_id bigint primary key references users(id) on delete cascade,
  text text not null,
  updated_at bigint not null
);

create table questions (
  id bigint generated always as identity primary key,
  user_id bigint not null references users(id) on delete cascade,
  text text not null,
  answer text not null default '',
  created_at bigint not null,
  answered_at bigint
);
create index questions_user_id_idx on questions(user_id);

create table settings (
  key text primary key,
  value text not null
);

create table ai_usage (
  user_id bigint not null references users(id) on delete cascade,
  day text not null,
  count integer not null,
  primary key (user_id, day)
);

alter table users enable row level security;
alter table sessions enable row level security;
alter table orders enable row level security;
alter table attempts enable row level security;
alter table notes enable row level security;
alter table questions enable row level security;
alter table settings enable row level security;
alter table ai_usage enable row level security;
