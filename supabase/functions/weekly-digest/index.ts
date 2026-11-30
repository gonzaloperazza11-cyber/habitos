// Sends each user a weekly digest email (habit %, streak, upcoming + overdue tasks).
// Triggered by a pg_cron job (see migration SQL) carrying a shared-secret header.
// Not meant to be called directly by the frontend or any public client.

import { createClient } from 'npm:@supabase/supabase-js@2';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const CRON_SECRET = Deno.env.get('CRON_SECRET')!;
const SENDGRID_API_KEY = Deno.env.get('SENDGRID_API_KEY')!;
const SENDGRID_FROM_EMAIL = Deno.env.get('SENDGRID_FROM_EMAIL')!;

const DIAS_KEYS = ['L', 'M', 'X', 'J', 'V', 'S', 'D'];
const ALL_DAYS = DIAS_KEYS.slice();
const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const DOW_SHORT = ['LUN', 'MAR', 'MIÉ', 'JUE', 'VIE', 'SÁB', 'DOM'];
const CAT_STYLE: Record<string, { bg: string; fg: string }> = {
  Facultad: { bg: '#E0E7FF', fg: '#3730A3' },
  Emprendimiento: { bg: '#FEF3C7', fg: '#92400E' },
  Trabajo: { bg: '#F4F4F5', fg: '#52525B' },
  Personal: { bg: '#F0FDF4', fg: '#1B4332' },
};

function pad(n: number) { return String(n).padStart(2, '0'); }
function fmtDate(d: Date) { return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`; }
function addDays(d: Date, n: number) { const nd = new Date(d); nd.setUTCDate(nd.getUTCDate() + n); return nd; }
function dowMon0(d: Date) { return (d.getUTCDay() + 6) % 7; } // Monday=0 .. Sunday=6
function weekStart(d: Date) { return addDays(d, -dowMon0(d)); }
function keyForDate(d: Date) { return DIAS_KEYS[dowMon0(d)]; }
function habitDays(h: { dias_semana?: string[] | null }): string[] {
  return h.dias_semana && Array.isArray(h.dias_semana) && h.dias_semana.length ? h.dias_semana : ALL_DAYS;
}
function extractTags(s: string): string[] {
  return ((s || '').match(/#[\wÀ-ž]+/g) || []).map((m) => m.toLowerCase());
}
function dayLabel(d: Date) { return `${d.getUTCDate()} de ${MESES[d.getUTCMonth()]}`; }
function relativeDays(todayStr: string, dateStr: string) {
  const diff = Math.round((new Date(dateStr + 'T00:00:00Z').getTime() - new Date(todayStr + 'T00:00:00Z').getTime()) / 86400000);
  if (diff === 0) return 'Hoy';
  if (diff === 1) return 'Mañana';
  return `En ${diff} días`;
}
function escapeHtml(s: string) {
  return (s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}

type TaskRow = { fecha_limite: string; titulo: string; categoria: string; detalle: string; completada: boolean };
type HabitRow = { id: string; activo: boolean; dias_semana: string[] | null };
type LogRow = { fecha: string; habit_id: string };

async function sendEmail(to: string, subject: string, html: string) {
  const res = await fetch('https://api.sendgrid.com/v3/mail/send', {
    method: 'POST',
    headers: { Authorization: `Bearer ${SENDGRID_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      personalizations: [{ to: [{ email: to }] }],
      from: { email: SENDGRID_FROM_EMAIL, name: 'Habit Tracker' },
      subject,
      content: [{ type: 'text/html', value: html }],
    }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`SendGrid ${res.status}: ${body.slice(0, 300)}`);
  }
}

function activityRow(t: { fecha: string; titulo: string; categoria: string; detalle: string }, amber: boolean, today: string) {
  const d = new Date(t.fecha + 'T00:00:00Z');
  const cat = CAT_STYLE[t.categoria] || CAT_STYLE.Personal;
  const tags = extractTags(t.detalle);
  const rel = amber ? 'Atrasada' : relativeDays(today, t.fecha);
  return `
    <tr><td style="padding:14px 0;border-bottom:1px solid #F4F4F5;" valign="top">
      <table cellpadding="0" cellspacing="0" role="presentation"><tr>
        <td style="width:52px;text-align:center;background:${amber ? '#FFFBEB' : '#F4F4F5'};border-radius:10px;padding:6px 0;" valign="top">
          <div style="font-size:10px;font-weight:700;color:${amber ? '#92400E' : '#A1A1AA'};letter-spacing:.04em;">${DOW_SHORT[dowMon0(d)]}</div>
          <div style="font-size:19px;font-weight:700;color:${amber ? '#92400E' : '#111111'};line-height:1.1;">${pad(d.getUTCDate())}</div>
          <div style="font-size:10px;color:${amber ? '#92400E' : '#A1A1AA'};">${MESES[d.getUTCMonth()].slice(0, 3)}</div>
        </td>
        <td style="padding-left:14px;" valign="top">
          <div style="font-size:15px;font-weight:600;color:#111111;">${escapeHtml(t.titulo)}</div>
          <div style="margin-top:6px;">
            <span style="font-size:11px;font-weight:600;padding:3px 9px;border-radius:6px;background:${cat.bg};color:${cat.fg};">${escapeHtml(t.categoria)}</span>
            <span style="font-size:12px;color:#A1A1AA;margin-left:8px;">${rel}</span>
          </div>
          ${tags.length ? `<div style="margin-top:4px;font-size:12px;color:#A1A1AA;">${tags.map(escapeHtml).join(' ')}</div>` : ''}
        </td>
      </tr></table>
    </td></tr>`;
}

function buildEmailHtml(opts: {
  rangeLabel: string;
  weekPct: number; weekDone: number; weekExpected: number; streak: number;
  upcoming: { fecha: string; titulo: string; categoria: string; detalle: string }[];
  overdue: { fecha: string; titulo: string; categoria: string; detalle: string }[];
  today: string;
}) {
  const { rangeLabel, weekPct, weekDone, weekExpected, streak, upcoming, overdue, today } = opts;

  const upcomingHtml = upcoming.length
    ? `<table cellpadding="0" cellspacing="0" width="100%" role="presentation">${upcoming.map((t) => activityRow(t, false, today)).join('')}</table>`
    : `<div style="text-align:center;padding:36px 20px;color:#A1A1AA;">
        <div style="font-size:15px;font-weight:600;color:#111111;">Semana libre</div>
        <div style="font-size:13px;margin-top:4px;">No tenés actividades programadas para la semana que viene.</div>
      </div>`;

  const overdueHtml = overdue.length
    ? `<table cellpadding="0" cellspacing="0" width="100%" role="presentation">${overdue.map((t) => activityRow(t, true, today)).join('')}</table>`
    : '';

  return `
  <div style="font-family:'Helvetica Neue',Arial,sans-serif;background:#FAFAFA;padding:24px 0;">
    <div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:16px;overflow:hidden;border:1px solid #E4E4E7;">
      <div style="background:#1B4332;padding:24px 28px;">
        <div style="font-size:12px;font-weight:700;color:#95D5B2;letter-spacing:.08em;">RESUMEN SEMANAL</div>
        <div style="font-size:24px;font-weight:700;color:#ffffff;margin-top:6px;">${rangeLabel}</div>
        <div style="font-size:13px;color:#D8F3DC;margin-top:4px;">Tus compromisos de la semana que viene</div>
      </div>
      <table cellpadding="0" cellspacing="0" width="100%" role="presentation" style="border-bottom:1px solid #E4E4E7;">
        <tr>
          <td style="width:33%;text-align:center;padding:20px 8px;border-right:1px solid #E4E4E7;">
            <div style="font-size:22px;font-weight:700;color:#1B4332;">${weekPct}%</div>
            <div style="font-size:11px;color:#A1A1AA;margin-top:2px;">Esta semana</div>
          </td>
          <td style="width:33%;text-align:center;padding:20px 8px;border-right:1px solid #E4E4E7;">
            <div style="font-size:22px;font-weight:700;color:#1B4332;">${streak} días</div>
            <div style="font-size:11px;color:#A1A1AA;margin-top:2px;">Racha actual</div>
          </td>
          <td style="width:33%;text-align:center;padding:20px 8px;">
            <div style="font-size:22px;font-weight:700;color:#1B4332;">${weekDone}/${weekExpected}</div>
            <div style="font-size:11px;color:#A1A1AA;margin-top:2px;">Hábitos</div>
          </td>
        </tr>
      </table>
      <div style="padding:20px 28px 4px;">
        <div style="font-size:11px;font-weight:700;color:#A1A1AA;letter-spacing:.06em;">ACTIVIDADES PROGRAMADAS</div>
      </div>
      <div style="padding:0 28px;">${upcomingHtml}</div>
      ${overdue.length ? `
      <div style="padding:20px 28px 4px;">
        <div style="font-size:11px;font-weight:700;color:#B45309;letter-spacing:.06em;">PENDIENTES ATRASADAS</div>
      </div>
      <div style="padding:0 28px 8px;">${overdueHtml}</div>` : ''}
      <div style="text-align:center;padding:20px;color:#A1A1AA;font-size:11px;border-top:1px solid #F4F4F5;">
        Habit Tracker &middot; enviado automáticamente cada domingo
      </div>
    </div>
  </div>`;
}

async function processUser(admin: ReturnType<typeof createClient>, userId: string, email: string, todayD: Date) {
  const today = fmtDate(todayD);
  const wStart = weekStart(todayD); // Monday of the week ending today
  const nextMon = addDays(todayD, 1);
  const nextSun = addDays(nextMon, 6);

  const [{ data: habits }, { data: log }, { data: tasks }] = await Promise.all([
    admin.from('habits').select('id,activo,dias_semana').eq('user_id', userId),
    admin.from('log').select('fecha,habit_id').eq('user_id', userId).gte('fecha', fmtDate(addDays(todayD, -370))).lte('fecha', today),
    admin.from('tasks').select('fecha_limite,titulo,categoria,detalle,completada').eq('user_id', userId).eq('completada', false),
  ]);

  const habitList = (habits || []) as HabitRow[];
  const validIds = new Set(habitList.map((h) => String(h.id)));
  const activeHabits = habitList.filter((h) => h.activo);
  const logByDate: Record<string, number> = {};
  ((log || []) as LogRow[]).forEach((l) => {
    if (!validIds.has(String(l.habit_id))) return;
    logByDate[l.fecha] = (logByDate[l.fecha] || 0) + 1;
  });
  const logDateSet = new Set(Object.keys(logByDate));

  let expected = 0, done = 0;
  for (let d = new Date(wStart); d <= todayD; d = addDays(d, 1)) {
    const dow = keyForDate(d);
    expected += activeHabits.filter((h) => habitDays(h).includes(dow)).length;
    done += logByDate[fmtDate(d)] || 0;
  }
  const weekPct = expected ? Math.round((done / expected) * 100) : 0;

  let streak = 0;
  for (let d = new Date(todayD), i = 0; i < 365; i++, d = addDays(d, -1)) {
    if (logDateSet.has(fmtDate(d))) streak++; else break;
  }

  const taskList = (tasks || []) as TaskRow[];
  const upcoming = taskList
    .filter((t) => t.fecha_limite >= fmtDate(nextMon) && t.fecha_limite <= fmtDate(nextSun))
    .sort((a, b) => a.fecha_limite.localeCompare(b.fecha_limite));
  const overdue = taskList
    .filter((t) => t.fecha_limite < today)
    .sort((a, b) => a.fecha_limite.localeCompare(b.fecha_limite));

  const rangeLabel = `${dayLabel(nextMon)} al ${dayLabel(nextSun)}`;
  const html = buildEmailHtml({
    rangeLabel, weekPct, weekDone: done, weekExpected: expected, streak,
    upcoming: upcoming.map((t) => ({ fecha: t.fecha_limite, titulo: t.titulo, categoria: t.categoria, detalle: t.detalle })),
    overdue: overdue.map((t) => ({ fecha: t.fecha_limite, titulo: t.titulo, categoria: t.categoria, detalle: t.detalle })),
    today,
  });

  await sendEmail(email, `Resumen semanal: ${rangeLabel}`, html);
}

Deno.serve(async (req: Request) => {
  if (req.headers.get('x-cron-secret') !== CRON_SECRET) {
    return new Response('Unauthorized', { status: 401 });
  }

  const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);
  const nowMvd = new Date(Date.now() - 3 * 3600 * 1000); // Uruguay = UTC-3, no DST

  const results: { email: string; ok: boolean; error?: string }[] = [];
  try {
    let page = 1;
    const perPage = 100;
    while (true) {
      const { data, error } = await admin.auth.admin.listUsers({ page, perPage });
      if (error) { results.push({ email: '(listUsers)', ok: false, error: error.message }); break; }
      const users = data.users;
      if (!users.length) break;
      for (const u of users) {
        if (!u.email) continue;
        try {
          await processUser(admin, u.id, u.email, nowMvd);
          results.push({ email: u.email, ok: true });
        } catch (e) {
          results.push({ email: u.email, ok: false, error: String(e) });
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      if (users.length < perPage) break;
      page++;
    }
  } catch (e) {
    return new Response(JSON.stringify({ error: String(e), results }), { status: 500, headers: { 'Content-Type': 'application/json' } });
  }

  return new Response(JSON.stringify({ sent: results }, null, 2), { headers: { 'Content-Type': 'application/json' } });
});
