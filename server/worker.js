/* Облако «Чёрного берсерка»: хранит сохранения игроков в базе D1.
   Игрок входит по секретному коду. В базе лежит только отпечаток (SHA-256) кода, сам код известен лишь игроку. */
/* Промокоды лежат в базе, таблица promos; создаёт их владелец на странице /admin (файл admin.html).
   Вход туда по паролю из секрета ADMIN_KEY в настройках воркера. */
const REWARD = ['gems', 'books', 'souls', 'gold', 'arks', 'seal', 'shard', 'heart', 'dust', 'keyK', 'keyS', 'wings', 'text'];
const WINGS = ['Обычный', 'Необычный', 'Редкий', 'Эпический', 'Легендарный', 'Мифический', 'Мифический+', 'S', 'SS', 'SSS', 'SR', 'SSR', 'SSSR'];
const cleanPromo = x => String(x || '').toUpperCase().replace(/Ё/g, 'Е').replace(/[^0-9A-ZА-Я]/g, '').slice(0, 40);
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Kiev', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

const ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'; // 32 знака без похожих друг на друга
const MAX_SAVE = 200000; // байт
const DAY = 86400e3;
const SCHEMA = [`CREATE TABLE IF NOT EXISTS players(
  code_hash TEXT PRIMARY KEY, pid TEXT NOT NULL UNIQUE, nick TEXT NOT NULL, stage INTEGER NOT NULL, souls REAL NOT NULL,
  data TEXT NOT NULL, rev INTEGER NOT NULL, dev TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  backup TEXT, backup_at INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS promo_uses(promo TEXT NOT NULL, pid TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(promo,pid)) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS promos(id TEXT PRIMARY KEY, code TEXT NOT NULL, reward TEXT NOT NULL, max INTEGER NOT NULL DEFAULT 0,
  until TEXT NOT NULL DEFAULT '', stage INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL)`,
  // первый код появился раньше таблицы: переносим его один раз, при её создании
  `INSERT INTO promos(id,code,reward,created_at) VALUES('VITALIK','Vitalik','{"gems":10000,"arks":10}',1798232700000) ON CONFLICT DO NOTHING`,
  /* Зал славы: по строке на героя из облака. bud - запас роста рекорда (см. boardPut), flag - чем герой подозрителен,
     hide: 1 - скрыл владелец, 2 - герой удалён из облака; ok: 1 - владелец проверил и вернул */
  `CREATE TABLE IF NOT EXISTS board(pid TEXT PRIMARY KEY, nick TEXT NOT NULL, look TEXT NOT NULL DEFAULT '{}', stage INTEGER NOT NULL, stage_at INTEGER NOT NULL,
  floor INTEGER NOT NULL DEFAULT 0, floor_at INTEGER NOT NULL DEFAULT 0, bud REAL NOT NULL, bud_at INTEGER NOT NULL,
  flag TEXT NOT NULL DEFAULT '', hide INTEGER NOT NULL DEFAULT 0, ok INTEGER NOT NULL DEFAULT 0)`,
  `CREATE INDEX IF NOT EXISTS board_stage ON board(stage DESC, stage_at)`,
  `CREATE INDEX IF NOT EXISTS board_floor ON board(floor DESC, floor_at)`,
  // герои, которые были в облаке до Зала славы
  `INSERT INTO board(pid,nick,look,stage,stage_at,floor,floor_at,bud,bud_at) SELECT pid, nick,
  json_object('i',json_extract(data,'$.me.icon'),'f',json_extract(data,'$.me.frame'),'t',json_extract(data,'$.me.title'),'l',json_extract(data,'$.char.lv'),'r',json_extract(data,'$.stats.rebirths'),'w',ifnull(json_extract(data,'$.eq.wings.r'),-1)),
  stage, updated_at, CASE WHEN json_extract(data,'$.tower.v')=2 THEN CAST(ifnull(json_extract(data,'$.tower.best'),0) AS INTEGER) ELSE 0 END, updated_at, 200, updated_at
  FROM players WHERE true ON CONFLICT DO NOTHING`];
async function schema(db) { for (const q of SCHEMA) await db.prepare(q.replace(/\s+/g, ' ')).run(); }

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const fail = (status, error, extra) => json({ error, ...extra }, status);

function makeCode() {
  // 16 знаков по 5 бит = 80 бит: подобрать перебором нельзя
  const b = crypto.getRandomValues(new Uint8Array(16));
  return [...b].map(x => ALPHABET[x % 32]).join('').replace(/(.{4})(?=.)/g, '$1-');
}
const makeId = () => { const b = crypto.getRandomValues(new Uint8Array(8)); const t = [...b].map(x => ALPHABET[x % 32]).join(''); return 'BRS-' + t.slice(0, 4) + '-' + t.slice(4); };
const cleanCode = x => String(x || '').toUpperCase().replace(/[^0-9A-Z]/g, '');
async function hash(code) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('chyorny-berserk:' + code));
  return [...new Uint8Array(d)].map(x => x.toString(16).padStart(2, '0')).join('');
}
/* сохранение принимаем, только если это похоже на сохранение игры */
function readSave(text) {
  if (typeof text !== 'string' || text.length > MAX_SAVE) return null;
  let s; try { s = JSON.parse(text); } catch { return null; }
  if (!s || s.v !== 1 || typeof s.gold !== 'number' || !s.me || !/^BRS-[0-9A-Z]{4}-[0-9A-Z]{4}$/.test(s.me.id)) return null;
  const n = (x, max) => Number.isFinite(x) ? Math.min(max, Math.max(0, x)) : 0;
  return { s, pid: s.me.id, nick: String(s.me.nick || '').slice(0, 24), stage: Math.floor(n(s.best, 1e6)), souls: n(s.souls, 1e300) };
}
const devOf = b => String(b.dev || '').slice(0, 40); // случайная метка браузера: чтобы узнать собственную прошлую запись
const info = (r, b) => ({ mine: !!r.dev && r.dev === devOf(b), rev: r.rev, at: r.updated_at, nick: r.nick, stage: r.stage, souls: r.souls });

/* простая защита от потока новых аккаунтов: не больше 10 в час с одного адреса (в памяти, адрес нигде не хранится) */
const fresh = new Map();
function tooMany(ip) {
  const now = Date.now(); if (fresh.size > 5000) fresh.clear();
  const a = (fresh.get(ip) || []).filter(t => now - t < 3600e3); a.push(now); fresh.set(ip, a);
  return a.length > 10;
}

/* подбор промокодов и пароля: не больше 10 неверных попыток за 10 минут с одного адреса */
const wrong = new Map();
const wrongs = key => (wrong.get(key) || []).filter(t => Date.now() - t < 600e3);
const addWrong = key => { if (wrong.size > 5000) wrong.clear(); wrong.set(key, [...wrongs(key), Date.now()]); };
const ipOf = req => req.headers.get('cf-connecting-ip') || '-';

/* ===== Зал славы =====
   Игра считает всё в браузере, поэтому полностью закрыться от обмана нельзя. Отсекаем грубое: рекорд растёт быстрее возможного
   или не сходится с остальным сохранением. Подозрительный герой пропадает из таблицы до решения владельца, сохранение не трогаем. */
const GROW = 80, GROW_MAX = 200; // честные игроки поднимают рекорд на 10-60 этапов в час; запас копится, пока игрока нет
const FLOOR = b => Math.floor(0.3 * b + 60); // выше этого этажа с таким рекордом этапа не подняться
const SEEN = "flag='' AND hide=0";
const BOARD_N = 100;
const int = (x, max) => Number.isFinite(x) ? Math.min(max, Math.max(0, Math.floor(x))) : 0;
const lookOf = s => ({ i: int(s.me.icon, 23), f: int(s.me.frame, 11), t: /^[a-z]{1,8}[0-9_]{0,12}$/.test(s.me.title) ? s.me.title : '', l: int(s.char?.lv, 1e6), r: int(s.stats?.rebirths, 1e6), w: s.eq?.wings ? int(s.eq.wings.r, 12) : -1 });
const floorOf = s => s.tower?.v === 2 ? int(s.tower.best, 1e6) : 0;
/* сходится ли рекорд с остальным сохранением; пределы взяты с большим запасом от настоящих сохранений */
function odd(s, best, floor, now) {
  if (Number.isFinite(s.t) && s.t > now + 26 * 3600e3) return 'часы на устройстве спешат на ' + Math.round((s.t - now) / DAY) + ' дн';
  const st = s.stats || {}, reb = int(st.rebirths, 1e9), kills = int(st.kills, 1e15), souls = Number.isFinite(s.souls) ? s.souls : 1e308; // бесконечность в JSON превращается в null
  if (best > 250 + 40 * reb) return 'этап ' + best + ' при перерождениях: ' + reb;
  if (best > 60 && (kills < best * 10 || int(st.bosses, 1e15) < best)) return 'этап ' + best + ', а убито врагов ' + kills;
  if (best > 450 + 20 * Math.max(0, Math.log10(Math.max(1, souls)) - 5.5)) return 'этап ' + best + ' при слишком малом числе душ';
  if (floor > FLOOR(best)) return 'этаж ' + floor + ' при рекорде этапа ' + best;
  return '';
}
const hours = ms => ms < 3600e3 ? Math.max(1, Math.round(ms / 60e3)) + ' мин' : Math.round(ms / 3600e3) + ' ч';
async function boardWrite(db, p, now) {
  const s = p.s, look = JSON.stringify(lookOf(s)), floor = floorOf(s);
  const o = await db.prepare('SELECT * FROM board WHERE pid=?').bind(p.pid).first();
  let flag = o ? o.flag : '', bud = GROW_MAX;
  if (o) {
    bud = Math.min(GROW_MAX, o.bud + (now - o.bud_at) / 3600e3 * GROW) - Math.max(0, p.stage - o.stage);
    if (bud < 0 && !flag) flag = 'этап ' + o.stage + ' → ' + p.stage + ' за ' + hours(now - o.bud_at);
    bud = Math.max(0, bud);
  }
  if (!flag && !(o && o.ok)) flag = odd(s, p.stage, floor, now);
  const hide = o && o.hide === 2 ? 0 : o ? o.hide : 0; // удалённый герой снова включил облако
  if (o && o.nick === p.nick && o.look === look && o.stage === p.stage && o.floor === floor && o.flag === flag && o.hide === hide) return;
  await db.prepare(`INSERT INTO board(pid,nick,look,stage,stage_at,floor,floor_at,bud,bud_at,flag,hide) VALUES(?1,?2,?3,?4,?5,?6,?5,?7,?5,?8,?9)
    ON CONFLICT(pid) DO UPDATE SET nick=?2,look=?3,stage_at=CASE WHEN stage=?4 THEN stage_at ELSE ?5 END,stage=?4,floor_at=CASE WHEN floor=?6 THEN floor_at ELSE ?5 END,floor=?6,bud=?7,bud_at=?5,flag=?8,hide=?9`)
    .bind(p.pid, p.nick, look, p.stage, now, floor, bud, flag, hide).run();
  tops.clear();
}
/* сбой Зала славы не должен мешать сохранению */
async function boardPut(db, p, now) {
  try { await boardWrite(db, p, now); }
  catch (e) { if (!/no such table/i.test(String(e))) return console.error(e); try { await schema(db); await boardWrite(db, p, now); } catch (e2) { console.error(e2); } }
}
const tops = new Map(); // список живёт 20 секунд, чтобы не читать базу на каждое открытие
async function topOf(db, tab) {
  const c = tops.get(tab); if (c && Date.now() - c.at < 20e3) return c;
  const [a, n] = await db.batch([
    db.prepare(`SELECT pid,nick,look,stage,floor FROM board WHERE ${SEEN} AND ${tab}>0 ORDER BY ${tab} DESC, ${tab}_at, pid LIMIT ${BOARD_N}`),
    db.prepare(`SELECT COUNT(*) AS n FROM board WHERE ${SEEN} AND ${tab}>0`)]);
  const t = { at: Date.now(), rows: a.results, total: n.results[0].n }; tops.set(tab, t); return t;
}
/* лучшее из мест героя, если оно в первой тройке: игра рисует за него рамку */
async function podium(db, pid) {
  try { let k = 0; for (const tab of ['stage', 'floor']) { const i = (await topOf(db, tab)).rows.slice(0, 3).findIndex(x => x.pid === pid) + 1; if (i && (!k || i < k)) k = i; } return k; } catch { return 0; }
}

/* ===== страница владельца ===== */
const whole = (x, max) => { const n = Math.floor(Number(x)); return Number.isFinite(n) && n > 0 ? Math.min(n, max) : 0; };
const PAGE = 50;
const SORT = { seen: 'updated_at', created: 'created_at', stage: 'stage', souls: 'souls', gems: 'gems', level: 'level' };
const COLS = `pid,nick,stage,souls,created_at,updated_at,json_extract(data,'$.char.lv') AS level,json_extract(data,'$.gems') AS gems`;
const admin = {
  /* Зал славы глазами владельца: сначала подозрительные, потом скрытые, потом сама таблица */
  async board(db) {
    const q = (w, o) => db.prepare(`SELECT pid,nick,look,stage,floor,flag,hide,bud_at AS at FROM board WHERE ${w} ORDER BY ${o} LIMIT 100`);
    const [f, h, t, n] = await db.batch([q("flag<>'' AND hide=0", 'bud_at DESC'), q('hide=1', 'bud_at DESC'), q(SEEN, 'stage DESC, stage_at'), db.prepare(`SELECT COUNT(*) AS n FROM board WHERE ${SEEN}`)]);
    return json({ now: Date.now(), board: { flagged: f.results, hidden: h.results, top: t.results, total: n.results[0].n } });
  },
  /* вернуть: проверен, рост считаем заново с нынешнего рекорда */
  async boardset(db, b) {
    const id = String(b.id || '');
    await (b.on ? db.prepare(`UPDATE board SET flag='',hide=0,ok=1,bud=${GROW_MAX},bud_at=? WHERE pid=? AND hide<>2`).bind(Date.now(), id) : db.prepare('UPDATE board SET hide=1 WHERE pid=? AND hide<>2').bind(id)).run();
    tops.clear(); return admin.board(db);
  },
  /* игроки с включённым облаком. Отпечаток секретного кода наружу не отдаём */
  async players(db, b) {
    const q = String(b.q || '').trim().slice(0, 40), sort = Object.hasOwn(SORT, b.sort) ? SORT[b.sort] : 'updated_at', page = whole(b.page, 1e6), now = Date.now();
    // SQLite не умеет сравнивать русские буквы без учёта регистра, поэтому ищем несколько написаний
    const low = q.toLowerCase(), v = q ? [...new Set([q, low, q.toUpperCase(), low.charAt(0).toUpperCase() + low.slice(1)])] : [];
    const where = q ? 'WHERE ' + v.map(() => 'instr(nick,?)>0 OR instr(pid,?)>0').join(' OR ') : '', args = v.flatMap(x => [x, x]);
    const [rows, sum] = await db.batch([
      db.prepare(`SELECT ${COLS} FROM players ${where} ORDER BY ${sort} DESC, pid LIMIT ${PAGE} OFFSET ?`).bind(...args, page * PAGE),
      db.prepare(`SELECT COUNT(*) AS total, SUM(updated_at>?) AS day, SUM(updated_at>?) AS week, (SELECT COUNT(*) FROM players ${where}) AS found FROM players`).bind(now - DAY, now - 7 * DAY, ...args)
    ]);
    return json({ now, page, size: PAGE, ...sum.results[0], players: rows.results });
  },
  async player(db, b) {
    const p = await db.prepare('SELECT pid,nick,stage,souls,created_at,updated_at,rev,data FROM players WHERE pid=?').bind(String(b.id || '')).first();
    if (!p) return fail(404, 'no_player');
    const { results } = await db.prepare('SELECT u.promo, u.at, p.code FROM promo_uses u LEFT JOIN promos p ON p.id=u.promo WHERE u.pid=? ORDER BY u.at DESC').bind(p.pid).all();
    const { data, ...rest } = p; return json({ now: Date.now(), player: { ...rest, save: JSON.parse(data) }, promos: results });
  },
  async list(db) {
    const { results } = await db.prepare('SELECT p.*, (SELECT COUNT(*) FROM promo_uses u WHERE u.promo=p.id) AS used FROM promos p ORDER BY created_at DESC').all();
    return json({ now: Date.now(), today: today(), promos: results.map(p => ({ ...p, reward: JSON.parse(p.reward) })) });
  },
  /* новый код или правка существующего (edit) */
  async put(db, b) {
    const id = cleanPromo(b.code), code = String(b.code || '').trim().slice(0, 40); if (id.length < 3) return fail(400, 'short_code');
    const src = b.reward && typeof b.reward === 'object' ? b.reward : {}, reward = {};
    for (const k of REWARD) {
      if (k === 'wings') { if (src.wings) { if (!WINGS.includes(src.wings)) return fail(400, 'bad_wings'); reward.wings = src.wings; } }
      else if (k === 'text') { const t = String(src.text || '').trim().slice(0, 300); if (t) reward.text = t; }
      else { const n = whole(src[k], k === 'gold' ? 1e300 : 1e9); if (n) reward[k] = n; }
    }
    if (!Object.keys(reward).some(k => k !== 'text')) return fail(400, 'no_reward');
    const until = String(b.until || ''); if (until && (!/^\d{4}-\d\d-\d\d$/.test(until) || Number.isNaN(Date.parse(until)))) return fail(400, 'bad_until');
    const v = [code, JSON.stringify(reward), whole(b.max, 1e9), until, whole(b.stage, 1e6)];
    const r = b.edit
      ? await db.prepare('UPDATE promos SET code=?,reward=?,max=?,until=?,stage=? WHERE id=?').bind(...v, id).run()
      : await db.prepare('INSERT INTO promos(code,reward,max,until,stage,id,created_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT DO NOTHING').bind(...v, id, Date.now()).run();
    return r.meta.changes ? admin.list(db) : fail(409, b.edit ? 'gone' : 'exists');
  },
  async active(db, b) { await db.prepare('UPDATE promos SET active=? WHERE id=?').bind(b.on ? 1 : 0, String(b.id || '')).run(); return admin.list(db); },
  async del(db, b) { await db.prepare('DELETE FROM promos WHERE id=?').bind(String(b.id || '')).run(); return admin.list(db); }
};
async function sameKey(a, b) {
  const [x, y] = await Promise.all([hash(a), hash(b)]); let d = 0;
  for (let i = 0; i < x.length; i++) d |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return d === 0;
}

const api = {
  async admin(req, db, body, h, env) {
    const want = String(env.ADMIN_KEY || ''), ip = 'admin ' + ipOf(req);
    if (want.length < 12) return fail(503, 'no_key');
    if (wrongs(ip).length >= 10) return fail(429, 'too_many');
    if (!await sameKey(String(body.key || ''), want)) { addWrong(ip); return fail(401, 'bad_key'); }
    return Object.hasOwn(admin, body.do) ? admin[body.do](db, body) : fail(404, 'no_method');
  },
  /* промокод: один раз на героя. Повторный запрос того же героя снова вернёт награду (вдруг ответ потерялся в пути),
     а дважды её не выдаст сама игра: она помнит полученное */
  async promo(req, db, body) {
    const ip = 'promo ' + ipOf(req); if (wrongs(ip).length >= 10) return fail(429, 'too_many');
    const pid = String(body.pid || ''); if (!/^BRS-[0-9A-Z]{4}-[0-9A-Z]{4}$/.test(pid)) return fail(400, 'bad_id');
    const id = cleanPromo(body.promo), p = await db.prepare('SELECT reward,max,until,stage,active FROM promos WHERE id=?').bind(id).first();
    if (!p) { addWrong(ip); return fail(404, 'no_promo'); }
    const reward = JSON.parse(p.reward), done = again => json({ promo: id, reward, again });
    if (await db.prepare('SELECT 1 FROM promo_uses WHERE promo=? AND pid=?').bind(id, pid).first()) return done(true);
    if (!p.active) return fail(410, 'expired');
    if (p.until && today() > p.until) return fail(410, 'expired');
    if (p.stage && !(body.stage >= p.stage)) return fail(403, 'stage', { stage: p.stage });
    const now = Date.now(), r = p.max
      ? await db.prepare('INSERT INTO promo_uses(promo,pid,at) SELECT ?1,?2,?3 WHERE (SELECT COUNT(*) FROM promo_uses WHERE promo=?1)<?4 ON CONFLICT DO NOTHING').bind(id, pid, now, p.max).run()
      : await db.prepare('INSERT INTO promo_uses(promo,pid,at) VALUES(?,?,?) ON CONFLICT DO NOTHING').bind(id, pid, now).run();
    return r.meta.changes ? done(false) : fail(410, 'used_up');
  },
  /* включить облако: создаём запись и отдаём код, больше он нигде не появится */
  async new(req, db, body) {
    if (tooMany(req.headers.get('cf-connecting-ip') || '-')) return fail(429, 'too_many');
    const p = readSave(body.save); if (!p) return fail(400, 'bad_save');
    const now = Date.now();
    for (let i = 0; i < 4; i++) {
      // такой ID уже занят другим облачным героем (например, копией сохранения): выдаём новый
      const pid = i ? makeId() : p.pid, code = makeCode(), save = i ? JSON.stringify({ ...p.s, me: { ...p.s.me, id: pid } }) : body.save;
      const r = await db.prepare('INSERT INTO players(code_hash,pid,nick,stage,souls,data,rev,dev,created_at,updated_at) VALUES(?,?,?,?,?,?,1,?,?,?) ON CONFLICT DO NOTHING')
        .bind(await hash(cleanCode(code)), pid, p.nick, p.stage, p.souls, save, devOf(body), now, now).run();
      if (r.meta.changes) { await boardPut(db, { ...p, pid }, now); return json({ code, pid, rev: 1, at: now, podium: await podium(db, pid) }); }
    }
    return fail(500, 'try_again');
  },
  /* сведения без самого сохранения: дёшево проверить, не играли ли на другом устройстве */
  async info(req, db, body, h) {
    const r = await db.prepare('SELECT rev,dev,updated_at,nick,stage,souls FROM players WHERE code_hash=?').bind(h).first();
    return r ? json(info(r, body)) : fail(404, 'no_code');
  },
  async load(req, db, body, h) {
    const r = await db.prepare('SELECT rev,dev,updated_at,nick,stage,souls,data FROM players WHERE code_hash=?').bind(h).first();
    return r ? json({ ...info(r, body), save: r.data }) : fail(404, 'no_code');
  },
  /* rev - номер версии, поверх которой пишет игрок. Если в облаке новее, не затираем, а сообщаем */
  async save(req, db, body, h) {
    const p = readSave(body.save); if (!p) return fail(400, 'bad_save');
    const rev = body.rev | 0, now = Date.now();
    const r = await db.prepare(`UPDATE players SET backup=CASE WHEN backup_at<?1 THEN data ELSE backup END, backup_at=CASE WHEN backup_at<?1 THEN ?2 ELSE backup_at END,
      data=?3, nick=?4, stage=?5, souls=?6, rev=rev+1, dev=?10, updated_at=?2
      WHERE code_hash=?7 AND pid=?9 AND (rev=?8 OR (dev<>'' AND dev=?10)) RETURNING rev`)
      .bind(now - DAY, now, body.save, p.nick, p.stage, p.souls, h, rev, p.pid, devOf(body)).first();
    if (r) { await boardPut(db, p, now); return json({ rev: r.rev, at: now, podium: await podium(db, p.pid) }); }
    const c = await db.prepare('SELECT rev,dev,updated_at,nick,stage,souls,pid FROM players WHERE code_hash=?').bind(h).first();
    if (!c) return fail(404, 'no_code');
    return c.pid !== p.pid ? fail(409, 'other_hero', info(c, body)) : fail(409, 'newer', info(c, body));
  },
  async delete(req, db, body, h) {
    const r = await db.prepare('DELETE FROM players WHERE code_hash=? RETURNING pid').bind(h).first();
    if (!r) return fail(404, 'no_code');
    // из Зала славы герой уходит, но строка без имени остаётся: иначе проверку роста можно было бы обнулить
    try { await db.prepare("UPDATE board SET nick='',look='{}',hide=CASE WHEN hide=1 THEN 1 ELSE 2 END WHERE pid=?").bind(r.pid).run(); tops.clear(); } catch (e) { console.error(e); }
    return json({ ok: true });
  },
  /* Зал славы. ID игроков наружу не отдаём, своё место узнают по своему ID */
  async board(req, db, body) {
    const tab = body.tab === 'floor' ? 'floor' : 'stage', pid = String(body.pid || ''), t = await topOf(db, tab);
    const row = (p, k) => { let l = {}; try { l = JSON.parse(p.look); } catch {} return { k, n: p.nick, s: p.stage, f: p.floor, ...{ i: l.i | 0, fr: l.f | 0, t: l.t || '', l: l.l | 0, r: l.r | 0, w: l.w ?? -1 }, me: p.pid === pid || undefined }; };
    const rows = t.rows.map((p, i) => row(p, i + 1)); let me = rows.find(x => x.me) || null, state = me ? 'in' : 'none';
    if (!me && pid) {
      const p = await db.prepare('SELECT * FROM board WHERE pid=?').bind(pid).first();
      if (p && p.hide !== 2) {
        if (p.flag || p.hide) state = 'check';
        else if (!p[tab]) state = 'zero';
        else {
          const c = await db.prepare(`SELECT COUNT(*) AS n FROM board WHERE ${SEEN} AND (${tab}>?1 OR (${tab}=?1 AND (${tab}_at<?2 OR (${tab}_at=?2 AND pid<?3))))`).bind(p[tab], p[tab + '_at'], pid).first();
          me = row(p, c.n + 1); state = 'in';
        }
      }
    }
    return json({ tab, rows, total: t.total, me, state, podium: await podium(db, pid) });
  }
};

export default {
  async fetch(req, env) {
    const path = new URL(req.url).pathname;
    if (!path.startsWith('/api/')) return env.ASSETS ? env.ASSETS.fetch(req) : new Response('Not found', { status: 404 });
    const name = path.slice(5);
    if (name === 'ping') return json({ ok: !!env.DB });
    if (!Object.hasOwn(api, name)) return fail(404, 'no_method');
    if (req.method !== 'POST') return fail(405, 'post_only');
    if (!env.DB) return fail(503, 'no_db');
    if (+(req.headers.get('content-length') || 0) > MAX_SAVE * 2) return fail(413, 'too_big');
    let body; try { body = await req.json(); } catch { return fail(400, 'bad_json'); }
    if (!body || typeof body !== 'object') return fail(400, 'bad_json');
    let h = null;
    if (!['new', 'promo', 'admin', 'board'].includes(name)) { const c = cleanCode(body.code); if (c.length !== 16) return fail(404, 'no_code'); h = await hash(c); }
    const run = () => api[name](req, env.DB, body, h, env);
    try { return await run(); } catch (e) {
      if (!/no such table/i.test(String(e))) { console.error(e); return fail(500, 'server'); }
      try { await schema(env.DB); return await run(); } catch (e2) { console.error(e2); return fail(500, 'server'); }
    }
  }
};
