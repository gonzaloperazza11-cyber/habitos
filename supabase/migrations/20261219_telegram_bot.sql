-- Telegram check-in bot ("Mi coach de hábitos").
-- New tables are server-only: RLS on, no policies, so only the Edge Function
-- (service role) can read/write them. The app keeps working as before.

-- Which check-in a habit belongs to: 'manana' (antes de salir), 'mediodia',
-- 'tarde', 'noche'. NULL = derived from habits.hora (no hora -> mediodia).
alter table public.habits add column if not exists momento text;

-- One row per linked Telegram chat, with the user's schedule (local time, America/Montevideo).
create table if not exists public.bot_users (
  user_id          uuid primary key,
  chat_id          bigint unique not null,
  activo           boolean not null default true,
  h_manana_semana  text not null default '07:15',
  h_manana_finde   text not null default '09:00',
  h_mediodia       text not null default '13:00',
  h_tarde          text not null default '18:00',
  tarde_finde      boolean not null default false,
  h_cierre         text not null default '21:30',
  created_at       timestamptz not null default now()
);

-- One-time codes for t.me/<bot>?start=<code>, which link a chat to a user.
create table if not exists public.bot_link_codes (
  code       text primary key,
  user_id    uuid not null,
  created_at timestamptz not null default now()
);

-- Daily mood log: energía al levantarse (1 muy cansado, 2 más o menos, 3 con energía),
-- cómo estuvo el día (1-5) and free-text notes.
create table if not exists public.checkins (
  id          bigserial primary key,
  user_id     uuid not null,
  fecha       text not null,           -- YYYY-MM-DD, local date
  energia     smallint,
  energia_at  timestamptz,
  animo_dia   smallint,
  nota        text,
  created_at  timestamptz not null default now(),
  unique (user_id, fecha)
);

-- Which scheduled message was already sent today (dedupe for the 15-min tick).
create table if not exists public.bot_sent (
  user_id    uuid not null,
  fecha      text not null,
  slot       text not null,            -- manana | mediodia | tarde | cierre
  sent_at    timestamptz not null default now(),
  primary key (user_id, fecha, slot)
);

-- Everything marked from Telegram, with the time it was marked (proactividad).
create table if not exists public.bot_events (
  id         bigserial primary key,
  user_id    uuid not null,
  fecha      text not null,
  tipo       text not null,            -- habit_done | habit_undone | task_done | task_undone
  ref_id     text,
  at         timestamptz not null default now()
);

alter table public.bot_users      enable row level security;
alter table public.bot_link_codes enable row level security;
alter table public.checkins       enable row level security;
alter table public.bot_sent       enable row level security;
alter table public.bot_events     enable row level security;

-- Shared secret between pg_cron and the Edge Function, generated inside the DB
-- and kept in Vault (nobody needs to see or copy it).
do $$
begin
  if not exists (select 1 from vault.secrets where name = 'bot_tick_secret') then
    perform vault.create_secret(encode(gen_random_bytes(24), 'hex'), 'bot_tick_secret');
  end if;
end $$;

create or replace function public.bot_tick_secret_ok(s text)
returns boolean
language sql
security definer
set search_path = ''
as $$
  select exists (
    select 1 from vault.decrypted_secrets
    where name = 'bot_tick_secret' and decrypted_secret = s
  );
$$;
revoke all on function public.bot_tick_secret_ok(text) from public, anon, authenticated;
grant execute on function public.bot_tick_secret_ok(text) to service_role;

-- "Antes de salir" checklist.
update public.habits set momento = 'manana'
where nombre like 'Primera alarma%' or nombre in ('Salir a caminar 30 min', 'Desayunar', 'Tender la cama');

-- Tick every 15 minutes; the function decides what (if anything) to send.
select cron.unschedule('telegram-bot-tick') where exists (select 1 from cron.job where jobname = 'telegram-bot-tick');
select cron.schedule(
  'telegram-bot-tick',
  '*/15 * * * *',
  $cron$
  select net.http_post(
    url := 'https://heyvxsfgezzvqdjmieck.supabase.co/functions/v1/telegram-bot?tick=1',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-tick-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'bot_tick_secret')
    ),
    body := '{}'::jsonb
  );
  $cron$
);
