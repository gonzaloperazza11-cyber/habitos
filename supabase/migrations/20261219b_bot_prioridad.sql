-- Prioridad #1 del día + estado conversacional del bot.
alter table public.checkins add column if not exists prioridad text;
alter table public.checkins add column if not exists prioridad_ok boolean;
-- What the bot is waiting for, e.g. 'prioridad:2026-12-19' (next text/audio is the answer).
alter table public.bot_users add column if not exists esperando text;
