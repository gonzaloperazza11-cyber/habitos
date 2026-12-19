// "Mi coach de hábitos" — Telegram check-in bot for the habit app.
//
// One function, three entry points:
//   POST (Telegram webhook)  — button taps, commands and notes. Checked with the
//                              secret_token header derived from the bot token.
//   POST ?tick=1             — pg_cron every 15 min (header x-tick-secret, checked
//                              against Vault). Sends the scheduled check-ins.
//   GET  ?setup=1            — (re)registers the webhook and the command menu. Harmless.
//
// Deploy with JWT verification OFF (Telegram and pg_cron don't send a Supabase JWT).
// Habits marked here are written to the same `log` table the app uses, so the app
// updates live through Realtime.

import { createClient } from 'npm:@supabase/supabase-js@2';

const TOKEN = Deno.env.get('TELEGRAM_BOT_TOKEN')!;
const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const SELF_URL = `${SUPABASE_URL}/functions/v1/telegram-bot`;
// Optional: enables voice notes and natural-language messages. Without it, texts are saved as notes.
const GEMINI_KEY = Deno.env.get('GEMINI_API_KEY');
// Se prueban en orden: si el primero falla o no contesta a tiempo, sigue el otro.
const GEMINI_MODELS = [
  { id: Deno.env.get('GEMINI_MODEL') || 'gemini-3.5-flash-lite', ms: 20000 },
  { id: 'gemini-3.6-flash', ms: 35000 },
];
const TZ = 'America/Montevideo';
const DIAS = ['L', 'M', 'X', 'J', 'V', 'S', 'D'];
const DIAS_LARGO = ['lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado', 'domingo'];
const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const MOMENTOS = ['manana', 'mediodia', 'tarde', 'noche'];
const ENERGIA = ['', '😴 Muy cansado', '😐 Más o menos', '⚡ Con energía'];
const ANIMO = ['', '😣', '😕', '😐', '🙂', '😄'];

const db = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, { auth: { persistSession: false } });

// ── Types ────────────────────────────────────────────────────────────────
type Habit = { id: string; nombre: string; hora: string | null; dias_semana: string[] | null; momento: string | null; orden: number | null };
type Task = { id: string; titulo: string; fecha_limite: string; hora_inicio: string | null; duracion_min: number | null; categoria: string | null; completada: boolean };
type BotUser = {
  user_id: string; chat_id: number; activo: boolean;
  h_manana_semana: string; h_manana_finde: string; h_mediodia: string;
  h_tarde: string; tarde_finde: boolean; h_cierre: string; esperando: string | null;
};
type Checkin = { energia: number | null; animo_dia: number | null; prioridad: string | null; prioridad_ok: boolean | null };
type Btn = { text: string; callback_data: string };
type Markup = { inline_keyboard: Btn[][] };

// ── Small helpers ───────────────────────────────────────────────────────
const esc = (s: string) => (s || '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]!));
const toMin = (hhmm: string) => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + (m || 0); };
const pad = (n: number) => String(n).padStart(2, '0');
const compact = (fecha: string) => fecha.replaceAll('-', '');
const expand = (f: string) => `${f.slice(0, 4)}-${f.slice(4, 6)}-${f.slice(6, 8)}`;

/** Local (Montevideo) date/time. dow: 0 = lunes … 6 = domingo. */
function localNow(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(d).map((x) => [x.type, x.value]));
  const fecha = `${p.year}-${p.month}-${p.day}`;
  return { fecha, min: Number(p.hour) * 60 + Number(p.minute), dow: dowOf(fecha) };
}
function dowOf(fecha: string) { return (new Date(fecha + 'T12:00:00Z').getUTCDay() + 6) % 7; }
function addDays(fecha: string, n: number) {
  const d = new Date(fecha + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function fechaLarga(fecha: string) {
  const d = new Date(fecha + 'T12:00:00Z');
  return `${DIAS_LARGO[dowOf(fecha)]} ${d.getUTCDate()} de ${MESES[d.getUTCMonth()]}`;
}
/** Same week number the app stores in log.semana. */
function wkNum(fecha: string) {
  const d = new Date(fecha + 'T12:00:00Z');
  const jan1 = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  return Math.ceil(((d.getTime() - jan1.getTime()) / 86400000 + jan1.getUTCDay() + 1) / 7);
}
function localHourOf(iso: string) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return Number(p.hour) * 60 + Number(p.minute);
}
const fmtMin = (m: number) => `${pad(Math.floor(m / 60))}:${pad(Math.round(m % 60))}`;

function momentoOf(h: Habit) {
  if (h.momento && MOMENTOS.includes(h.momento)) return h.momento;
  if (!h.hora) return 'mediodia';
  if (h.hora < '09:30') return 'manana';
  if (h.hora < '15:00') return 'mediodia';
  if (h.hora < '20:00') return 'tarde';
  return 'noche';
}
function dueOn(h: Habit, dow: number) {
  return !h.dias_semana || !h.dias_semana.length || h.dias_semana.includes(DIAS[dow]);
}

async function sha256hex(s: string) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
const webhookSecret = async () => (await sha256hex('whsec:' + TOKEN)).slice(0, 48);

// ── Telegram API ─────────────────────────────────────────────────────────
async function tg(method: string, body: Record<string, unknown>) {
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  const j = await r.json();
  if (!j.ok && !String(j.description || '').includes('message is not modified')) console.error(method, j.description);
  return j;
}
const send = (chat_id: number, text: string, reply_markup?: Markup) =>
  tg('sendMessage', { chat_id, text, parse_mode: 'HTML', disable_web_page_preview: true, ...(reply_markup ? { reply_markup } : {}) });

// ── Data ─────────────────────────────────────────────────────────────────
async function loadDay(uid: string, fecha: string) {
  const [h, l, t, c] = await Promise.all([
    db.from('habits').select('id,nombre,hora,dias_semana,momento,orden').eq('user_id', uid).eq('activo', true).order('orden'),
    db.from('log').select('habit_id').eq('user_id', uid).eq('fecha', fecha),
    db.from('tasks').select('id,titulo,fecha_limite,hora_inicio,duracion_min,categoria,completada').eq('user_id', uid).eq('fecha_limite', fecha),
    db.from('checkins').select('energia,animo_dia,prioridad,prioridad_ok').eq('user_id', uid).eq('fecha', fecha).maybeSingle(),
  ]);
  const dow = dowOf(fecha);
  const habits = ((h.data || []) as Habit[]).filter((x) => dueOn(x, dow))
    .sort((a, b) => (a.hora || '99').localeCompare(b.hora || '99') || (a.orden ?? 0) - (b.orden ?? 0));
  const done = new Set(((l.data || []) as { habit_id: string }[]).map((x) => x.habit_id));
  const tasks = ((t.data || []) as Task[]).sort((a, b) => (a.hora_inicio || '').localeCompare(b.hora_inicio || ''));
  return { habits, done, tasks, checkin: c.data as Checkin | null };
}

async function setHabit(uid: string, fecha: string, habitId: string, value: boolean) {
  const { data } = await db.from('log').select('id').eq('user_id', uid).eq('fecha', fecha).eq('habit_id', habitId);
  const exists = (data || []).length > 0;
  if (value && !exists) {
    await db.from('log').insert({ fecha, habit_id: habitId, semana: wkNum(fecha), user_id: uid });
  } else if (!value && exists) {
    await db.from('log').delete().eq('user_id', uid).eq('fecha', fecha).eq('habit_id', habitId);
  }
  if (value !== exists) await db.from('bot_events').insert({ user_id: uid, fecha, tipo: value ? 'habit_done' : 'habit_undone', ref_id: habitId });
}
async function setTask(uid: string, fecha: string, taskId: string, value: boolean) {
  await db.from('tasks').update({ completada: value }).eq('user_id', uid).eq('id', taskId);
  await db.from('bot_events').insert({ user_id: uid, fecha, tipo: value ? 'task_done' : 'task_undone', ref_id: taskId });
}
async function isHabitDone(uid: string, fecha: string, habitId: string) {
  const { data } = await db.from('log').select('id').eq('user_id', uid).eq('fecha', fecha).eq('habit_id', habitId).limit(1);
  return (data || []).length > 0;
}

// ── Checklists ───────────────────────────────────────────────────────────
type Item = { kind: 'h' | 't'; id: string; label: string; done: boolean };

function checklist(items: Item[], fecha: string, prio?: Checkin | null): Markup {
  const f = compact(fecha);
  const rows: Btn[][] = [];
  if (prio?.prioridad && !prio.prioridad_ok) rows.push([{ text: `🎯 Cumplí la prioridad`, callback_data: `p:${f}` }]);
  rows.push(...items
    .filter((it) => `${it.kind}:${f}:${it.id}`.length <= 64)
    .map((it) => [{ text: `${it.done ? '✅' : '⬜'} ${it.label}`, callback_data: `${it.kind}:${f}:${it.id}` }]));
  if (items.length > 1) rows.push([{ text: '🙌 Marcar todo', callback_data: `a:${f}` }]);
  return { inline_keyboard: rows };
}
/** "🎯 Prioridad: …" line for check-ins, or '' when there is none / it's done. */
function prioLine(c: Checkin | null) {
  if (!c?.prioridad) return '';
  return c.prioridad_ok ? `🎯 Prioridad cumplida: <s>${esc(c.prioridad)}</s> ✅\n` : `🎯 <b>Prioridad de hoy:</b> ${esc(c.prioridad)}\n`;
}
function taskLabel(t: Task) { return `${t.hora_inicio ? t.hora_inicio + ' ' : ''}${t.titulo}`; }

function pendingItems(day: Awaited<ReturnType<typeof loadDay>>, momentos: string[], withTasks: boolean): Item[] {
  const items: Item[] = day.habits
    .filter((h) => momentos.includes(momentoOf(h)) && !day.done.has(h.id))
    .map((h) => ({ kind: 'h', id: h.id, label: h.nombre, done: false }));
  if (withTasks) {
    for (const t of day.tasks) if (!t.completada) items.push({ kind: 't', id: t.id, label: '📅 ' + taskLabel(t), done: false });
  }
  return items;
}

// ── Juego (niveles, jefe semanal, récords) ───────────────────────────────
// Entre las marcas, el motor es copia textual del de index.html: si cambia uno, hay que
// actualizar el otro, o el bot y la app van a mostrar números distintos.
const addD = addDays;
const monOf = (ds: string) => addDays(ds, -dowOf(ds));
const fmt = (d: Date) => localNow(d).fecha;
const keyForDate = (d: Date) => DIAS[(d.getDay() + 6) % 7];
const habitDays = (h: any): string[] => (h.dias_semana && h.dias_semana.length ? h.dias_semana : DIAS);
// <motor>
var XP = { habito:10, tarea:15, manana:15, dia:20, perfecto:30, jefe:100 };
var MUNDOS = ['El Despertar','Valle del Envión','Montaña de la Constancia','Ciudad del Foco','Mar Abierto','La Cumbre'];
var JEFES = [
  {n:'Don Después',f:'Siempre te promete que mañana sí.',c:'#7C3AED'},
  {n:'La Niebla del Scroll',f:'Te roba una hora sin que te des cuenta.',c:'#0369A1'},
  {n:'El Sillón Eterno',f:'Te abraza y no te suelta.',c:'#B45309'},
  {n:'Cinco Minutitos Más',f:'Vive adentro de tu despertador.',c:'#BE123C'},
  {n:'La Gran Excusa',f:'Siempre tiene una razón perfecta.',c:'#0F766E'},
  {n:'El Caos',f:'Se alimenta de las cosas a medias.',c:'#4D7C0F'}
];

/** XP para pasar del nivel n al n+1. */
function xpNivel(n){ return 150+50*(n-1); }

function gameCalc(habits, log, tasks, holidays, today){
  var byDay={}, first={}, ids={}, free={};
  habits.forEach(function(h){ ids[String(h.id)]=true; });
  holidays.forEach(function(h){ free[h.fecha]=true; });
  var start=today;
  log.forEach(function(l){
    var id=String(l.habit_id);
    if(!ids[id]||!l.fecha||l.fecha>today) return;
    (byDay[l.fecha]=byDay[l.fecha]||{})[id]=true;   // un registro por hábito y día
    if(!first[id]||l.fecha<first[id]) first[id]=l.fecha;
    if(l.fecha<start) start=l.fecha;
  });
  // Un hábito cuenta desde que existe, para no castigar los nuevos.
  var since={};
  habits.forEach(function(h){
    var id=String(h.id), c=h.created_at?fmt(new Date(h.created_at)):start;
    since[id]=first[id]&&first[id]<c?first[id]:c;
  });
  function dueOn(ds){
    var k=keyForDate(new Date(ds+'T12:00:00'));
    return habits.filter(function(h){ return h.activo&&habitDays(h).indexOf(k)!==-1&&since[String(h.id)]<=ds; });
  }
  var g={days:{},weeks:[],xp:0,hechos:0,ganados:0,perfectos:0,racha:0,mejorRacha:0,mejorDia:null,mejorSemana:null,jefes:0}, run=0, wk=null;
  for(var ds=start,n=0; ds<=today&&n<4000; ds=addD(ds,1),n++){
    var done=byDay[ds]||{}, due=dueOn(ds), hechos=Object.keys(done).length;
    var ok=due.filter(function(h){return done[String(h.id)];}).length;
    var man=due.filter(function(h){return h.momento==='manana';});
    var d={due:due.length,ok:ok,hechos:hechos,meta:Math.ceil(due.length/2)};
    d.manTot=man.length; d.manOk=man.filter(function(h){return done[String(h.id)];}).length;
    d.descanso=!due.length||(free[ds]&&!hechos);
    d.ganado=due.length>0&&hechos>=d.meta;
    d.perfecto=due.length>0&&ok===due.length;
    d.arranque=d.manTot>1&&d.manOk===d.manTot;
    d.xp=hechos*XP.habito+(d.ganado?XP.dia:0)+(d.perfecto?XP.perfecto:0)+(d.arranque?XP.manana:0);
    g.days[ds]=d; g.xp+=d.xp; g.hechos+=hechos;
    if(d.ganado){ g.ganados++; run++; } else if(!d.descanso&&ds!==today) run=0;
    if(d.perfecto) g.perfectos++;
    g.mejorRacha=Math.max(g.mejorRacha,run);
    if(hechos&&(!g.mejorDia||hechos>g.mejorDia.n)) g.mejorDia={n:hechos,fecha:ds};
    var m=monOf(ds);
    if(!wk||wk.ini!==m){ wk={ini:m,n:0}; g.weeks.push(wk); }
    wk.n+=hechos;
  }
  g.racha=run;
  // Jefe semanal: superar en 20% lo de la semana anterior (mínimo 8, máximo 80% de lo posible).
  g.weeks.forEach(function(w,i){
    var tot=0; for(var j=0;j<7;j++) tot+=dueOn(addD(w.ini,j)).length;
    var prev=i?g.weeks[i-1].n:0;
    w.meta=Math.max(1,Math.min(Math.max(8,Math.ceil(prev*1.2)),Math.max(1,Math.floor(tot*.8))));
    w.ganada=w.n>=w.meta;
    w.jefe=JEFES[Math.round(new Date(w.ini+'T12:00:00').getTime()/604800000)%JEFES.length];
    if(w.ganada){ g.jefes++; g.xp+=XP.jefe; }
    if(w.n&&(!g.mejorSemana||w.n>g.mejorSemana.n)) g.mejorSemana={n:w.n,fecha:w.ini};
  });
  g.tareas=tasks.filter(function(t){return t.completada;}).length;
  g.xp+=g.tareas*XP.tarea;
  g.nivel=1; var left=g.xp;
  while(left>=xpNivel(g.nivel)){ left-=xpNivel(g.nivel); g.nivel++; }
  g.enNivel=left; g.paraNivel=xpNivel(g.nivel);
  g.mundo=MUNDOS[Math.min(Math.floor((g.nivel-1)/5),MUNDOS.length-1)];
  g.hoy=g.days[today]; g.semana=g.weeks[g.weeks.length-1];
  // Por hábito: racha en los días que toca (hoy no corta) y semana hasta hoy.
  g.habitos={};
  habits.forEach(function(h){
    var id=String(h.id),r=0,x=today,wdue=0,wok=0,mon=monOf(today);
    for(;x>=since[id]&&x>=start;x=addD(x,-1)){
      if(habitDays(h).indexOf(keyForDate(new Date(x+'T12:00:00')))===-1||(free[x]&&!(byDay[x]||{})[id])) continue;
      if((byDay[x]||{})[id]) r++; else if(x!==today) break;
    }
    for(x=mon;x<=today;x=addD(x,1)){
      var yes=!!(byDay[x]||{})[id];
      if(yes) wok++;
      if(yes||(since[id]<=x&&habitDays(h).indexOf(keyForDate(new Date(x+'T12:00:00')))!==-1)) wdue++;
    }
    g.habitos[id]={racha:r,ok:wok,due:wdue};
  });
  g.logros=[
    ['🌱','Primer paso','Registrá tu primer hábito',g.hechos,1],
    ['☀️','Día ganado','Cumplí la mitad de un día',g.ganados,1],
    ['🔥','En racha','3 días ganados seguidos',g.mejorRacha,3],
    ['⚔️','Cazador','Vencé a 3 jefes semanales',g.jefes,3],
    ['💯','Centenario','100 hábitos cumplidos',g.hechos,100],
    ['💎','Impecable','Un día perfecto',g.perfectos,1],
    ['🛡️','Imparable','7 días ganados seguidos',g.mejorRacha,7],
    ['👑','Leyenda','500 hábitos cumplidos',g.hechos,500]
  ].map(function(a){ return {i:a[0],n:a[1],d:a[2],v:Math.min(a[3],a[4]),t:a[4],ok:a[3]>=a[4]}; });
  return g;
}

function aJefe(n){ return n.indexOf("El ")===0?"al "+n.slice(3):"a "+n; }
// </motor>

async function allRows(table: string, uid: string, cols: string): Promise<any[]> {
  const out: any[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from(table).select(cols).eq('user_id', uid).order('id').range(from, from + 999);
    if (error) throw new Error(table + ': ' + error.message);
    out.push(...data!);
    if (data!.length < 1000) return out;
  }
}
/** Partida a hoy y a ayer: comparar las dos dice qué se logró hoy. */
async function loadGame(uid: string, fecha: string) {
  const [habits, log, tasks, holidays] = await Promise.all([
    allRows('habits', uid, '*'), allRows('log', uid, 'fecha,habit_id'), allRows('tasks', uid, 'completada'), allRows('holidays', uid, 'fecha'),
  ]);
  if (!habits.length) return null;
  return {
    hoy: gameCalc(habits, log, tasks, holidays, fecha) as any,
    ayer: gameCalc(habits, log, tasks, holidays, addDays(fecha, -1)) as any,
  };
}
/** El juego es un extra: si falla, el mensaje del día sale igual, sin esta parte. */
async function gameText(uid: string, fecha: string, build: (g: any, ayer: any, fecha: string) => string) {
  try {
    const p = await loadGame(uid, fecha);
    return p ? build(p.hoy, p.ayer, fecha) : '';
  } catch (e) { console.error('juego', e); return ''; }
}
const golpes = (n: number) => `<b>${n} golpe${n === 1 ? '' : 's'}</b>`;
const nivelLine = (g: any) => `🎮 <b>Nivel ${g.nivel}</b> · ${g.mundo}\nFaltan ${g.paraNivel - g.enNivel} XP para el nivel ${g.nivel + 1}.`;

function bossLine(g: any, fecha: string) {
  const w = g.semana, resta = w.meta - w.n, dias = 6 - dowOf(fecha);
  if (w.ganada) return `⚔️ Ya venciste ${aJefe(w.jefe.n)}: ${w.n} golpes y necesitabas ${w.meta}.`;
  const plazo = dias === 0 ? 'Hoy es el último día.' : dias === 1 ? 'Te queda mañana.' : `Te quedan ${dias} días después de hoy.`;
  return `⚔️ <b>${w.jefe.n}</b>: te falta${resta === 1 ? '' : 'n'} ${golpes(resta)} para vencerlo. ${plazo}`;
}
/** Lunes a la mañana: cómo terminó la semana pasada y quién es el jefe nuevo. */
function bossIntro(g: any, ayer: any) {
  const w = g.semana, v = ayer.semana;
  let txt = '';
  if (g.weeks.length > 1) {
    txt += v.ganada ? `🏆 La semana pasada venciste ${aJefe(v.jefe.n)} con ${v.n} golpes.\n\n`
      : `La semana pasada se te escapó <b>${v.jefe.n}</b> por ${golpes(v.meta - v.n)}. Esta semana vas por la revancha.\n\n`;
  }
  return txt + `⚔️ <b>Jefe de la semana: ${w.jefe.n}</b>\n<i>${w.jefe.f}</i>\n\nCada hábito es un golpe. Necesitás ${golpes(w.meta)} hasta el domingo para ganar ${XP.jefe} XP.\n\n${nivelLine(g)}`;
}
/** Cierre: lo que se ganó hoy, cuánto le queda al jefe y los récords rotos hoy. */
function gameClose(g: any, ayer: any, fecha: string) {
  const w = g.semana, d = g.hoy, misma = ayer.semana.ini === w.ini, out: string[] = [];
  if (g.nivel > ayer.nivel) out.push(`🆙 ¡Subiste al nivel <b>${g.nivel}</b>!`);
  if (w.ganada && !(misma && ayer.semana.ganada)) out.push(`💥 ¡Hoy venciste ${aJefe(w.jefe.n)}! +${XP.jefe} XP`);
  else out.push(bossLine(g, fecha));
  if (ayer.mejorDia && d.hechos > ayer.mejorDia.n) out.push(`🥇 Récord: <b>${d.hechos} hábitos</b> en un día (antes ${ayer.mejorDia.n}).`);
  if (g.mejorRacha > ayer.mejorRacha && g.mejorRacha > 1) out.push(`🔥 Récord: <b>${g.mejorRacha} días ganados</b> seguidos.`);
  const antes = ayer.weeks.filter((x: any) => x.ini !== w.ini).reduce((m: number, x: any) => Math.max(m, x.n), 0);
  if (antes && w.n > antes && !(misma && ayer.semana.n > antes)) out.push(`📈 Récord: tu mejor semana, con <b>${w.n} hábitos</b> (antes ${antes}).`);
  g.logros.forEach((a: any, i: number) => { if (a.ok && !ayer.logros[i].ok) out.push(`${a.i} Logro desbloqueado: <b>${a.n}</b>`); });
  if (!d.ganado && !d.descanso) {
    const f = d.meta - d.hechos;
    out.push(`☀️ Te falta${f === 1 ? '' : 'n'} <b>${f}</b> hábito${f === 1 ? '' : 's'} para ganar el día (+${XP.dia} XP).`);
  }
  return `${nivelLine(g)}\nHoy tus hábitos te dieron <b>${d.xp} XP</b>.\n\n${out.join('\n')}`;
}

// ── Scheduled messages ───────────────────────────────────────────────────
async function tasksOn(uid: string, fecha: string) {
  const { data } = await db.from('tasks').select('id,titulo,fecha_limite,hora_inicio,duracion_min,categoria,completada')
    .eq('user_id', uid).eq('fecha_limite', fecha).eq('completada', false);
  return ((data || []) as Task[]).sort((a, b) => (a.hora_inicio || '').localeCompare(b.hora_inicio || ''));
}
function agendaLines(tasks: Task[], empty: string) {
  if (!tasks.length) return empty + '\n';
  return tasks.map((t) => {
    let when = 'Todo el día';
    if (t.hora_inicio) {
      when = t.hora_inicio;
      if (t.duracion_min) when += '–' + fmtMin((toMin(t.hora_inicio) + t.duracion_min) % 1440);
    }
    return `• <b>${esc(when)}</b> ${esc(t.titulo)}${t.categoria ? ` <i>(${esc(t.categoria)})</i>` : ''}`;
  }).join('\n') + '\n';
}

async function sendAgenda(u: BotUser, fecha: string, ask = true) {
  const day = await loadDay(u.user_id, fecha);
  const { data: overdue } = await db.from('tasks').select('titulo,fecha_limite')
    .eq('user_id', u.user_id).eq('completada', false)
    .gte('fecha_limite', addDays(fecha, -30)).lt('fecha_limite', fecha).order('fecha_limite');

  let txt = `☀️ <b>¡Buen día!</b> Hoy es ${fechaLarga(fecha)}.\n\n📅 <b>Hoy</b>\n`;
  txt += agendaLines(day.tasks.filter((t) => !t.completada), 'No tenés actividades en el calendario hoy.');
  txt += `\n🗓️ <b>Mañana</b> (${fechaLarga(addDays(fecha, 1))})\n` + agendaLines(await tasksOn(u.user_id, addDays(fecha, 1)), 'Nada agendado todavía.');
  if (overdue && overdue.length) {
    txt += `\n⚠️ <b>Atrasadas (${overdue.length})</b>\n` +
      overdue.slice(0, 3).map((t) => `• ${esc(t.titulo)} <i>(${t.fecha_limite.slice(8)}/${t.fecha_limite.slice(5, 7)})</i>`).join('\n') +
      (overdue.length > 3 ? `\n• y ${overdue.length - 3} más` : '') + '\n';
  }
  txt += `\n🎯 Hábitos para hoy: <b>${day.habits.length}</b>`;
  await send(u.chat_id, txt);
  if (!ask) return;

  if (dowOf(fecha) === 0) {
    const jefe = await gameText(u.user_id, fecha, bossIntro);
    if (jefe) await send(u.chat_id, jefe);
  }

  await send(u.chat_id, '¿Cómo te levantaste hoy?', {
    inline_keyboard: [[1, 2, 3].map((n) => ({ text: ENERGIA[n], callback_data: `e:${compact(fecha)}:${n}` }))],
  });
}

async function sendMorningChecklist(u: BotUser, fecha: string) {
  const day = await loadDay(u.user_id, fecha);
  const items = day.habits.filter((h) => momentoOf(h) === 'manana')
    .map((h) => ({ kind: 'h' as const, id: h.id, label: h.nombre, done: day.done.has(h.id) }));
  if (!items.length) return;
  if (items.every((i) => i.done)) { await send(u.chat_id, '🏠 Ya completaste todo lo de antes de salir. ¡Bien ahí!'); return; }
  await send(u.chat_id, '🏠 <b>Antes de salir de casa</b>\nTocá lo que ya hiciste:', checklist(items, fecha));
}

async function sendPending(u: BotUser, fecha: string, slot: 'mediodia' | 'tarde' | 'hoy') {
  const day = await loadDay(u.user_id, fecha);
  const momentos = slot === 'mediodia' ? ['manana', 'mediodia'] : slot === 'tarde' ? ['manana', 'mediodia', 'tarde'] : MOMENTOS;
  const items = pendingItems(day, momentos, slot !== 'mediodia');
  const total = day.habits.length, hechos = day.habits.filter((h) => day.done.has(h.id)).length;
  const head = slot === 'mediodia' ? '🕐 <b>Mediodía</b>' : slot === 'tarde' ? '🌇 <b>Saliendo del trabajo</b>' : '📋 <b>Hoy</b>';
  const prio = prioLine(day.checkin);
  const prioPend = !!(day.checkin?.prioridad && !day.checkin.prioridad_ok);
  if (!items.length && !prioPend) {
    await send(u.chat_id, `${head}\n${prio}Vas ${hechos}/${total} en hábitos y no te queda nada pendiente para esta parte del día. 🙌`);
    return;
  }
  await send(u.chat_id, `${head} · llevás ${hechos}/${total} hábitos\n${prio}${items.length ? '¿Cumpliste con esto? Tocá lo que ya hiciste:' : '¿Ya la cumpliste?'}`,
    checklist(items, fecha, day.checkin));
}

/** Habits due today that were skipped on ≥3 of their last due days → suggest a minimum version. */
async function shrinkTips(uid: string, fecha: string, pending: Habit[]) {
  if (!pending.length) return '';
  const start = addDays(fecha, -7);
  const { data } = await db.from('log').select('fecha,habit_id').eq('user_id', uid).gte('fecha', start).lt('fecha', fecha);
  const done = new Set(((data || []) as { fecha: string; habit_id: string }[]).map((x) => x.fecha + '|' + x.habit_id));
  const tips: string[] = [];
  for (const h of pending) {
    let due = 0, miss = 0;
    for (let i = 1; i <= 7; i++) {
      const f = addDays(fecha, -i);
      if (!dueOn(h, dowOf(f))) continue;
      due++; if (!done.has(f + '|' + h.id)) miss++;
    }
    if (due >= 3 && miss >= 3 && miss / due >= 0.6) tips.push(`• <b>${esc(h.nombre)}</b>: lo salteaste ${miss} de los últimos ${due} días.`);
    if (tips.length >= 2) break;
  }
  if (!tips.length) return '';
  return `\n\n💡 <b>Achicalo para no cortar la cadena</b>\n${tips.join('\n')}\nMañana probá una versión mínima (5 minutos o la mitad). Hacer poco cuenta más que no hacer nada.`;
}

async function sendClose(u: BotUser, fecha: string) {
  const day = await loadDay(u.user_id, fecha);
  const total = day.habits.length, hechos = day.habits.filter((h) => day.done.has(h.id)).length;
  const pct = total ? Math.round((hechos / total) * 100) : 100;
  const tTot = day.tasks.length, tOk = day.tasks.filter((t) => t.completada).length;
  let txt = `🌙 <b>Cierre del día</b>\n\nHábitos: <b>${hechos}/${total}</b> (${pct}%)`;
  if (tTot) txt += `\nActividades: <b>${tOk}/${tTot}</b>`;
  if (day.checkin?.energia) txt += `\nTe levantaste: ${ENERGIA[day.checkin.energia]}`;
  if (day.checkin?.prioridad) txt += '\n' + prioLine(day.checkin).trimEnd();
  const juego = await gameText(u.user_id, fecha, gameClose);
  if (juego) txt += '\n\n' + juego;
  const items = pendingItems(day, MOMENTOS, true);
  const prioPend = !!(day.checkin?.prioridad && !day.checkin.prioridad_ok);
  const pendingHabits = day.habits.filter((h) => !day.done.has(h.id));
  txt += await shrinkTips(u.user_id, fecha, pendingHabits);
  if (items.length || prioPend) {
    txt += `\n\nTe falta esto. Si te da el tiempo, hacelo antes de dormir y marcalo:`;
    await send(u.chat_id, txt, checklist(items, fecha, day.checkin));
  } else {
    txt += `\n\n🏆 ¡Completaste todo lo de hoy!`;
    await send(u.chat_id, txt);
  }
  const manana = addDays(fecha, 1);
  await send(u.chat_id, `🗓️ <b>Para preparar mañana</b> (${fechaLarga(manana)})\n` + agendaLines(await tasksOn(u.user_id, manana), 'No tenés nada agendado. 🙂'));
  await send(u.chat_id, '¿Cómo estuvo tu día?', {
    inline_keyboard: [[1, 2, 3, 4, 5].map((n) => ({ text: `${ANIMO[n]} ${n}`, callback_data: `d:${compact(fecha)}:${n}` }))],
  });
  if (dowOf(fecha) === 6) await sendWeekly(u, fecha);
}

// ── Weekly summary ───────────────────────────────────────────────────────
async function weekStats(uid: string, endFecha: string, habits: Habit[]) {
  const start = addDays(endFecha, -6);
  const [l, c] = await Promise.all([
    db.from('log').select('fecha,habit_id,created_at').eq('user_id', uid).gte('fecha', start).lte('fecha', endFecha),
    db.from('checkins').select('fecha,energia,animo_dia,prioridad,prioridad_ok').eq('user_id', uid).gte('fecha', start).lte('fecha', endFecha),
  ]);
  const logs = (l.data || []) as { fecha: string; habit_id: string; created_at: string }[];
  const checks = (c.data || []) as ({ fecha: string } & Checkin)[];
  const days: { fecha: string; pct: number }[] = [];
  let exp = 0, ok = 0;
  for (let i = 0; i < 7; i++) {
    const f = addDays(start, i), dow = dowOf(f);
    const due = habits.filter((h) => dueOn(h, dow));
    const doneIds = new Set(logs.filter((x) => x.fecha === f).map((x) => x.habit_id));
    const d = due.filter((h) => doneIds.has(h.id)).length;
    exp += due.length; ok += d;
    days.push({ fecha: f, pct: due.length ? d / due.length : 1 });
  }
  // Completion time, only for habits marked on the same day (not back-filled).
  const sameDay = logs.filter((x) => x.created_at && localNow(new Date(x.created_at)).fecha === x.fecha);
  const mins = sameDay.map((x) => localHourOf(x.created_at));
  const avgMin = mins.length ? mins.reduce((a, b) => a + b, 0) / mins.length : null;
  const before13 = mins.length ? mins.filter((m) => m < 13 * 60).length / mins.length : null;
  const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
  const franjas = [['a la mañana', 0, 12 * 60], ['al mediodía', 12 * 60, 15 * 60], ['a la tarde', 15 * 60, 19 * 60], ['a la noche', 19 * 60, 1440]] as const;
  const porFranja = franjas.map(([n, a, b]) => ({ n, c: mins.filter((m) => m >= a && m < b).length })).sort((x, y) => y.c - x.c);
  const prios = checks.filter((x) => x.prioridad);
  return {
    start, pct: exp ? ok / exp : 0, ok, exp, days, avgMin, before13,
    mejorFranja: mins.length >= 5 ? { n: porFranja[0].n, pct: porFranja[0].c / mins.length } : null,
    prio: { total: prios.length, ok: prios.filter((x) => x.prioridad_ok).length },
    energia: avg(checks.map((x) => x.energia!).filter(Boolean)),
    animo: avg(checks.map((x) => x.animo_dia!).filter(Boolean)),
    byEnergy: [1, 2, 3].map((e) => avg(days.filter((d) => checks.find((c) => c.fecha === d.fecha)?.energia === e).map((d) => d.pct))),
  };
}

async function sendWeekly(u: BotUser, fecha: string) {
  const { data } = await db.from('habits').select('id,nombre,hora,dias_semana,momento,orden').eq('user_id', u.user_id).eq('activo', true);
  const habits = (data || []) as Habit[];
  const cur = await weekStats(u.user_id, fecha, habits);
  const prev = await weekStats(u.user_id, addDays(fecha, -7), habits);
  const p = Math.round(cur.pct * 100), pp = Math.round(prev.pct * 100), diff = p - pp;
  const s = new Date(cur.start + 'T12:00:00Z'), e = new Date(fecha + 'T12:00:00Z');
  let txt = `📊 <b>Tu semana</b> (${s.getUTCDate()}/${s.getUTCMonth() + 1} – ${e.getUTCDate()}/${e.getUTCMonth() + 1})\n\n`;
  txt += `Hábitos: <b>${p}%</b> (${cur.ok}/${cur.exp}) · semana anterior ${pp}% ${diff > 0 ? '▲' + diff : diff < 0 ? '▼' + -diff : '='}\n`;
  if (cur.energia) txt += `Energía promedio: ${cur.energia.toFixed(1)}/3`;
  if (cur.animo) txt += `${cur.energia ? ' · ' : ''}Ánimo: ${cur.animo.toFixed(1)}/5`;
  if (cur.energia || cur.animo) txt += '\n';
  if (cur.avgMin !== null) {
    txt += `\n⏰ <b>Proactividad</b>\nHora promedio en que cumplís: <b>${fmtMin(cur.avgMin)}</b>`;
    if (prev.avgMin !== null) txt += ` (antes ${fmtMin(prev.avgMin)})`;
    txt += `\nCumplido antes de las 13 h: <b>${Math.round(cur.before13! * 100)}%</b>`;
    if (prev.before13 !== null) txt += ` (antes ${Math.round(prev.before13 * 100)}%)`;
    txt += '\n';
  }
  if (cur.mejorFranja) {
    txt += `🕐 Rendís más <b>${cur.mejorFranja.n}</b> (${Math.round(cur.mejorFranja.pct * 100)}% de lo que cumplís). Poné ahí lo más difícil de la semana.\n`;
  }
  if (cur.prio.total) txt += `🎯 Prioridad del día cumplida: <b>${cur.prio.ok}/${cur.prio.total}</b> días\n`;
  const [lo, , hi] = cur.byEnergy;
  if (lo !== null && hi !== null) txt += `\n💡 Días con energía cumpliste ${Math.round(hi * 100)}%; días cansado, ${Math.round(lo * 100)}%.`;
  const best = [...cur.days].sort((a, b) => b.pct - a.pct)[0];
  if (best) txt += `\n🏆 Mejor día: ${DIAS_LARGO[dowOf(best.fecha)]} (${Math.round(best.pct * 100)}%)`;
  await send(u.chat_id, txt);
}

// ── Tick (pg_cron) ───────────────────────────────────────────────────────
async function runSlot(u: BotUser, slot: string, fecha: string) {
  if (slot === 'manana') await sendAgenda(u, fecha);
  else if (slot === 'mediodia') await sendPending(u, fecha, 'mediodia');
  else if (slot === 'tarde') await sendPending(u, fecha, 'tarde');
  else if (slot === 'cierre') await sendClose(u, fecha);
}

async function tick() {
  const now = localNow();
  const weekend = now.dow >= 5;
  const { data } = await db.from('bot_users').select('*').eq('activo', true);
  for (const u of (data || []) as BotUser[]) {
    const slots: [string, string | null][] = [
      ['manana', weekend ? u.h_manana_finde : u.h_manana_semana],
      ['mediodia', u.h_mediodia],
      ['tarde', weekend && !u.tarde_finde ? null : u.h_tarde],
      ['cierre', u.h_cierre],
    ];
    for (const [slot, hhmm] of slots) {
      if (!hhmm) continue;
      const delta = now.min - toMin(hhmm);
      if (delta < 0 || delta >= 45) continue;
      const { error } = await db.from('bot_sent').insert({ user_id: u.user_id, fecha: now.fecha, slot });
      if (error) continue; // already sent (primary key) or DB error: never double-send
      try { await runSlot(u, slot, now.fecha); } catch (e) { console.error('slot', slot, e); }
    }
  }
}

// ── Webhook ──────────────────────────────────────────────────────────────
async function userByChat(chatId: number) {
  const { data } = await db.from('bot_users').select('*').eq('chat_id', chatId).maybeSingle();
  return data as BotUser | null;
}

const AYUDA = `<b>Mi coach de hábitos</b>

Te escribo solo en estos momentos:
• Mañana: agenda de hoy y mañana, cómo te levantaste, checklist de antes de salir y tu prioridad #1
• Mediodía y 18 h: lo que te falta
• Noche: cierre del día, cómo vas en el juego y lo que tenés mañana
• Lunes: el jefe de la semana

Hablame como a una persona 🎙️ Mandame un audio o escribí, por ejemplo:
"Ya desayuné y tendí la cama", "hoy me levanté re cansado", "terminé la reunión de las 18".
Lo marco solo y lo ves en la app.

Comandos:
/hoy — lo que te falta hoy
/agenda — tus actividades de hoy y mañana
/juego — tu nivel, el jefe de la semana y tu racha
/semana — resumen de los últimos 7 días
/ayuda — este mensaje`;

async function onMessage(msg: any) {
  const chatId: number = msg.chat.id;
  const text: string = (msg.text || '').trim();
  const now = localNow();

  if (text.startsWith('/start')) {
    const code = text.split(/\s+/)[1];
    if (code) {
      const { data } = await db.from('bot_link_codes').select('user_id').eq('code', code).maybeSingle();
      if (data) {
        await db.from('bot_users').upsert({ user_id: data.user_id, chat_id: chatId, activo: true }, { onConflict: 'user_id' });
        await db.from('bot_link_codes').delete().eq('code', code);
        await send(chatId, '✅ ¡Listo, quedamos conectados!\n\n' + AYUDA);
        return;
      }
    }
    const u = await userByChat(chatId);
    await send(chatId, u ? AYUDA : 'Este bot es privado. 🔒');
    return;
  }

  const u = await userByChat(chatId);
  if (!u) { await send(chatId, 'Este bot es privado. 🔒'); return; }
  const cmd = text.split(/[\s@]/)[0].toLowerCase();

  if (cmd === '/hoy') return sendPending(u, now.fecha, 'hoy');
  if (cmd === '/agenda') return sendAgenda(u, now.fecha, false);
  if (cmd === '/juego') {
    const partida = await gameText(u.user_id, now.fecha, (g, _ayer, f) =>
      `${nivelLine(g)}\n\n${bossLine(g, f)}\n🔥 Días ganados seguidos: <b>${g.racha}</b> (récord ${g.mejorRacha})`);
    return send(chatId, partida || 'No pude cargar tu partida. Probá de nuevo en un rato.');
  }
  if (cmd === '/semana') return sendWeekly(u, now.fecha);
  if (cmd === '/ayuda' || cmd === '/help') return send(chatId, AYUDA);
  if (cmd === '/probar') {
    const slot = text.split(/\s+/)[1];
    if (['manana', 'mediodia', 'tarde', 'cierre'].includes(slot)) return runSlot(u, slot, now.fecha);
    return send(chatId, 'Usá: /probar manana | mediodia | tarde | cierre');
  }
  if (text.startsWith('/')) return send(chatId, 'No conozco ese comando. Mandá /ayuda.');

  const voice = msg.voice || msg.audio;
  if (!text && !voice) return;
  const esperandoPrio = u.esperando === 'prioridad:' + now.fecha;

  // Typed answer to "¿Cuál es tu prioridad?" → save as is, no AI needed.
  if (esperandoPrio && text) {
    await savePriority(u, now.fecha, text);
    return;
  }

  if (!GEMINI_KEY) {
    if (voice) return send(chatId, '🎙️ Todavía no puedo escuchar audios: falta cargar la clave de Gemini en Supabase.');
    await appendNote(u.user_id, now.fecha, now.min, text);
    await send(chatId, '📝 Nota guardada.');
    return;
  }

  if (voice) await send(chatId, '🎙️ Recibí tu audio, dame unos segundos…');
  else await tg('sendChatAction', { chat_id: chatId, action: 'typing' });
  let audio: { mime: string; data: string } | undefined;
  if (voice) {
    if ((voice.file_size || 0) > 15 * 1024 * 1024) return send(chatId, 'Ese audio es muy largo. Probá con uno más corto 🙏');
    audio = await downloadAudio(voice.file_id, voice.mime_type || 'audio/ogg');
  }
  const r = await interpret(u, now.fecha, now.min, text, audio, esperandoPrio);
  if (!r) {
    if (text) { await appendNote(u.user_id, now.fecha, now.min, text); return send(chatId, '📝 No te entendí del todo, pero lo guardé como nota.'); }
    return send(chatId, 'No pude procesar el audio 😕 ¿Probás de nuevo o me lo escribís?');
  }
  await applyInterpretation(u, now.fecha, now.min, r, !!voice);
}

async function appendNote(uid: string, fecha: string, min: number, text: string) {
  const { data: c } = await db.from('checkins').select('nota').eq('user_id', uid).eq('fecha', fecha).maybeSingle();
  const nota = (c?.nota ? c.nota + '\n' : '') + `[${fmtMin(min)}] ${text}`;
  await db.from('checkins').upsert({ user_id: uid, fecha, nota }, { onConflict: 'user_id,fecha' });
}

async function savePriority(u: BotUser, fecha: string, prioridad: string) {
  await db.from('checkins').upsert({ user_id: u.user_id, fecha, prioridad: prioridad.slice(0, 300), prioridad_ok: false }, { onConflict: 'user_id,fecha' });
  await db.from('bot_users').update({ esperando: null }).eq('user_id', u.user_id);
  await send(u.chat_id, `🎯 Anotado: <b>${esc(prioridad)}</b>\nTe la recuerdo al mediodía y a la tarde. ¡Arrancá por ahí! 💪`);
}

// ── Gemini: audio + natural language ─────────────────────────────────────
async function downloadAudio(fileId: string, mime: string) {
  const f = await tg('getFile', { file_id: fileId });
  const res = await fetch(`https://api.telegram.org/file/bot${TOKEN}/${f.result.file_path}`, { signal: AbortSignal.timeout(20000) });
  const bytes = new Uint8Array(await res.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return { mime: mime === 'audio/oga' ? 'audio/ogg' : mime, data: btoa(bin) };
}

type Interp = {
  transcripcion?: string; habitos_hechos?: string[]; habitos_deshacer?: string[]; tareas_hechas?: string[];
  energia?: number | null; animo?: number | null; prioridad?: string | null; prioridad_cumplida?: boolean;
  nota?: string | null; respuesta?: string;
};

async function interpret(u: BotUser, fecha: string, min: number, text: string, audio: { mime: string; data: string } | undefined, esperandoPrio: boolean): Promise<Interp | null> {
  const day = await loadDay(u.user_id, fecha);
  const habitos = day.habits.map((h) => `${h.id} | ${h.nombre} | ${day.done.has(h.id) ? 'hecho' : 'pendiente'}`).join('\n') || '(ninguno)';
  const tareas = day.tasks.filter((t) => !t.completada).map((t) => `${t.id} | ${taskLabel(t)}`).join('\n') || '(ninguna)';
  const prompt = `Sos el coach de hábitos por Telegram de un usuario uruguayo. Hoy es ${fechaLarga(fecha)}, son las ${fmtMin(min)}.

Hábitos de hoy (id | nombre | estado):
${habitos}

Actividades de hoy pendientes (id | título):
${tareas}

Prioridad del día: ${day.checkin?.prioridad ? `"${day.checkin.prioridad}" (${day.checkin.prioridad_ok ? 'cumplida' : 'pendiente'})` : 'todavía no definida'}.
${esperandoPrio ? 'El bot le acaba de preguntar cuál es su prioridad número 1 de hoy: lo que diga es la respuesta (ponela en "prioridad").' : ''}

Interpretá el mensaje del usuario (${audio ? 'audio adjunto' : `texto: "${text.replaceAll('"', "'")}"`}) y devolvé SOLO un JSON con esta forma:
{
 "transcripcion": "lo que dijo, textual y prolijo",
 "habitos_hechos": ["ids de hábitos que dice que YA hizo hoy"],
 "habitos_deshacer": ["ids de hábitos que dice que en realidad NO hizo"],
 "tareas_hechas": ["ids de actividades que dice que ya hizo"],
 "energia": 1, 2, 3 o null (cómo se levantó: 1 muy cansado, 2 más o menos, 3 con energía; solo si lo dice),
 "animo": 1 a 5 o null (cómo estuvo su día; solo si lo dice),
 "prioridad": "su prioridad principal de hoy" o null,
 "prioridad_cumplida": true si dice que ya cumplió la prioridad del día, si no false,
 "nota": "sentimientos, reflexiones o datos útiles para guardar" o null,
 "respuesta": "respuesta breve en español rioplatense, cálida y motivadora, máximo 2 frases, confirmando lo que entendiste"
}
Usá solo ids que estén en las listas. Si algo es ambiguo no lo marques y preguntalo en "respuesta".`;

  const parts: unknown[] = [{ text: prompt }];
  if (audio) parts.push({ inline_data: { mime_type: audio.mime, data: audio.data } });
  for (const m of GEMINI_MODELS) {
    const t0 = Date.now();
    try {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m.id}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_KEY! },
        body: JSON.stringify({
          contents: [{ role: 'user', parts }],
          generationConfig: { responseMimeType: 'application/json', thinkingConfig: { thinkingLevel: 'minimal' } },
        }),
        signal: AbortSignal.timeout(m.ms),
      });
      const j = await res.json();
      console.log('gemini', m.id, res.status, Date.now() - t0, 'ms');
      if (!res.ok) { console.error('gemini', m.id, JSON.stringify(j).slice(0, 300)); continue; }
      const out = j.candidates?.[0]?.content?.parts?.map((p: { text?: string }) => p.text || '').join('') || '';
      return JSON.parse(out.replace(/^```(json)?|```$/g, '').trim()) as Interp;
    } catch (e) {
      console.error('gemini', m.id, Date.now() - t0, 'ms', String(e));
    }
  }
  return null;
}

async function applyInterpretation(u: BotUser, fecha: string, min: number, r: Interp, fromVoice: boolean) {
  const day = await loadDay(u.user_id, fecha);
  const habitIds = new Set(day.habits.map((h) => h.id));
  const taskIds = new Set(day.tasks.map((t) => t.id));
  const marked: Item[] = [];
  const cambios: string[] = [];

  for (const id of r.habitos_hechos || []) if (habitIds.has(id)) {
    await setHabit(u.user_id, fecha, id, true);
    marked.push({ kind: 'h', id, label: day.habits.find((h) => h.id === id)!.nombre, done: true });
  }
  for (const id of r.habitos_deshacer || []) if (habitIds.has(id)) {
    await setHabit(u.user_id, fecha, id, false);
    marked.push({ kind: 'h', id, label: day.habits.find((h) => h.id === id)!.nombre, done: false });
  }
  for (const id of r.tareas_hechas || []) if (taskIds.has(id)) {
    await setTask(u.user_id, fecha, id, true);
    marked.push({ kind: 't', id, label: '📅 ' + taskLabel(day.tasks.find((t) => t.id === id)!), done: true });
  }
  const upd: Record<string, unknown> = {};
  if (r.energia && [1, 2, 3].includes(r.energia)) { upd.energia = r.energia; upd.energia_at = new Date().toISOString(); cambios.push(`Energía: ${ENERGIA[r.energia]}`); }
  if (r.animo && r.animo >= 1 && r.animo <= 5) { upd.animo_dia = r.animo; cambios.push(`Día: ${ANIMO[r.animo]} ${r.animo}/5`); }
  if (r.prioridad_cumplida && day.checkin?.prioridad) { upd.prioridad_ok = true; cambios.push('🎯 Prioridad cumplida ✅'); }
  if (Object.keys(upd).length) await db.from('checkins').upsert({ user_id: u.user_id, fecha, ...upd }, { onConflict: 'user_id,fecha' });
  if (r.nota) { await appendNote(u.user_id, fecha, min, r.nota); cambios.push('📝 Nota guardada'); }

  let txt = fromVoice && r.transcripcion ? `🎙️ <i>"${esc(r.transcripcion)}"</i>\n\n` : '';
  txt += esc(r.respuesta || 'Anotado.');
  if (cambios.length) txt += '\n\n' + cambios.join('\n');
  if (marked.length) txt += '\n\nMarqué esto (tocá para corregir):';
  await send(u.chat_id, txt, marked.length ? checklist(marked, fecha) : undefined);
  if (r.prioridad && !r.prioridad_cumplida) await savePriority(u, fecha, r.prioridad);
}

async function onCallback(q: any) {
  const chatId: number = q.message.chat.id;
  const u = await userByChat(chatId);
  if (!u) { await tg('answerCallbackQuery', { callback_query_id: q.id, text: 'Bot privado' }); return; }
  const [kind, f, arg] = String(q.data).split(':');
  const fecha = expand(f);
  const markup: Markup | undefined = q.message.reply_markup;

  if (kind === 'e') {
    const n = Number(arg);
    await db.from('checkins').upsert({ user_id: u.user_id, fecha, energia: n, energia_at: new Date().toISOString() }, { onConflict: 'user_id,fecha' });
    const tip = n === 1 ? 'Día tranqui: enfocate en lo mínimo indispensable, sin culpa. 💪'
      : n === 2 ? 'Arrancá por lo más fácil para tomar ritmo.' : '¡Bien ahí! Usá la energía para lo más difícil primero. 🚀';
    await tg('answerCallbackQuery', { callback_query_id: q.id, text: 'Anotado' });
    await tg('editMessageText', { chat_id: chatId, message_id: q.message.message_id, parse_mode: 'HTML', text: `¿Cómo te levantaste hoy?\n→ <b>${ENERGIA[n]}</b>\n${tip}` });
    await sendMorningChecklist(u, fecha);
    const { data: c } = await db.from('checkins').select('prioridad').eq('user_id', u.user_id).eq('fecha', fecha).maybeSingle();
    if (!c?.prioridad) {
      await db.from('bot_users').update({ esperando: 'prioridad:' + fecha }).eq('user_id', u.user_id);
      await send(chatId, '🎯 ¿Cuál es tu <b>prioridad número 1</b> de hoy? Lo único que no puede quedar sin hacer.\nEscribila o mandame un audio 🎙️');
    }
    return;
  }

  if (kind === 'p') {
    await db.from('checkins').upsert({ user_id: u.user_id, fecha, prioridad_ok: true }, { onConflict: 'user_id,fecha' });
    await db.from('bot_events').insert({ user_id: u.user_id, fecha, tipo: 'prioridad_done' });
    if (markup) {
      for (const row of markup.inline_keyboard) for (const b of row) if (b.callback_data === q.data) b.text = '🎯✅ ¡Prioridad cumplida!';
      await tg('editMessageReplyMarkup', { chat_id: chatId, message_id: q.message.message_id, reply_markup: markup });
    }
    await tg('answerCallbackQuery', { callback_query_id: q.id, text: '¡Bien ahí! Lo más importante del día, hecho 💪' });
    return;
  }

  if (kind === 'd') {
    const n = Number(arg);
    await db.from('checkins').upsert({ user_id: u.user_id, fecha, animo_dia: n }, { onConflict: 'user_id,fecha' });
    await tg('answerCallbackQuery', { callback_query_id: q.id, text: 'Anotado' });
    await tg('editMessageText', { chat_id: chatId, message_id: q.message.message_id, parse_mode: 'HTML', text: `¿Cómo estuvo tu día?\n→ <b>${ANIMO[n]} ${n}/5</b>\n\nSi querés, escribime en una línea qué salió bien o qué te frenó, y lo guardo como nota. Buen descanso 🌙` });
    return;
  }

  if (!markup) { await tg('answerCallbackQuery', { callback_query_id: q.id }); return; }

  if (kind === 'h' || kind === 't') {
    let nowDone: boolean;
    if (kind === 'h') {
      nowDone = !(await isHabitDone(u.user_id, fecha, arg));
      await setHabit(u.user_id, fecha, arg, nowDone);
    } else {
      const { data } = await db.from('tasks').select('completada').eq('user_id', u.user_id).eq('id', arg).maybeSingle();
      nowDone = !data?.completada;
      await setTask(u.user_id, fecha, arg, nowDone);
    }
    for (const row of markup.inline_keyboard) for (const b of row) {
      if (b.callback_data === q.data) b.text = (nowDone ? '✅' : '⬜') + b.text.slice(b.text.indexOf(' '));
    }
  } else if (kind === 'a') {
    for (const row of markup.inline_keyboard) for (const b of row) {
      const [k, , id] = b.callback_data.split(':');
      if ((k === 'h' || k === 't') && b.text.startsWith('⬜')) {
        if (k === 'h') await setHabit(u.user_id, fecha, id, true); else await setTask(u.user_id, fecha, id, true);
        b.text = '✅' + b.text.slice(b.text.indexOf(' '));
      }
    }
  }

  const items = markup.inline_keyboard.flat().filter((b) => /^[ht]:/.test(b.callback_data));
  const allDone = items.length > 0 && items.every((b) => b.text.startsWith('✅'));
  await tg('answerCallbackQuery', { callback_query_id: q.id, text: allDone ? '¡Completaste todo! 💪' : 'Anotado ✅' });
  await tg('editMessageReplyMarkup', { chat_id: chatId, message_id: q.message.message_id, reply_markup: markup });
}

/** Corre después de contestarle a Telegram: si se demora, Telegram no reenvía el mensaje. */
async function handleMessage(msg: any) {
  try { await onMessage(msg); } catch (e) {
    console.error('mensaje', e);
    await send(msg.chat.id, 'Algo falló de mi lado y no pude procesar tu mensaje 😕 Probá de nuevo en un rato.').catch(() => {});
  }
}

// ── Entry ────────────────────────────────────────────────────────────────
Deno.serve(async (req) => {
  const url = new URL(req.url);
  try {
    if (url.searchParams.has('setup')) {
      const secret_token = await webhookSecret();
      const hook = await tg('setWebhook', { url: SELF_URL, secret_token, allowed_updates: ['message', 'callback_query'], drop_pending_updates: true });
      const cmds = await tg('setMyCommands', {
        commands: [
          { command: 'hoy', description: 'Lo que te falta hoy' },
          { command: 'agenda', description: 'Tus actividades de hoy' },
          { command: 'juego', description: 'Tu nivel y el jefe de la semana' },
          { command: 'semana', description: 'Resumen de los últimos 7 días' },
          { command: 'ayuda', description: 'Cómo funciono' },
        ],
      });
      return Response.json({ webhook: hook.ok, webhook_msg: hook.description, commands: cmds.ok });
    }

    if (url.searchParams.has('tick')) {
      const s = req.headers.get('x-tick-secret') || '';
      const { data: ok } = await db.rpc('bot_tick_secret_ok', { s });
      if (!ok) return new Response('Unauthorized', { status: 401 });
      await tick();
      return new Response('ok');
    }

    if (req.method !== 'POST') return new Response('ok');
    if (req.headers.get('x-telegram-bot-api-secret-token') !== (await webhookSecret())) {
      return new Response('Unauthorized', { status: 401 });
    }
    const update = await req.json();
    if (update.callback_query) await onCallback(update.callback_query);
    else if (update.message) (globalThis as any).EdgeRuntime.waitUntil(handleMessage(update.message));
    return new Response('ok');
  } catch (e) {
    console.error(e);
    return new Response('ok'); // always 200 to Telegram so it doesn't retry forever
  }
});
