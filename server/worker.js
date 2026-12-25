/* Облако «Чёрного берсерка»: хранит сохранения игроков в базе D1.
   Игрок входит по секретному коду. В базе лежит только отпечаток (SHA-256) кода, сам код известен лишь игроку. */
import PROMO from './promo.json';
/* Промокоды лежат в server/promo.json, наружу этот файл не отдаётся. Поля: code - сам код, дальше награда как в gifts.json
   (gems, books, souls, gold, arks, seal, shard, heart, wings, text), limit - сколько игроков могут активировать,
   until - последний день по Киеву (ГГГГ-ММ-ДД), stage - с какого рекордного этапа. Последние три не обязательны. */
const REWARD = ['gems', 'books', 'souls', 'gold', 'arks', 'seal', 'shard', 'heart', 'wings', 'text'];
const cleanPromo = x => String(x || '').toUpperCase().replace(/Ё/g, 'Е').replace(/[^0-9A-ZА-Я]/g, '').slice(0, 40);
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Kiev', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

const ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'; // 32 знака без похожих друг на друга
const MAX_SAVE = 200000; // байт
const DAY = 86400e3;
const SCHEMA = [`CREATE TABLE IF NOT EXISTS players(
  code_hash TEXT PRIMARY KEY, pid TEXT NOT NULL UNIQUE, nick TEXT NOT NULL, stage INTEGER NOT NULL, souls REAL NOT NULL,
  data TEXT NOT NULL, rev INTEGER NOT NULL, dev TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  backup TEXT, backup_at INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS promo_uses(promo TEXT NOT NULL, pid TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(promo,pid)) WITHOUT ROWID`];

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

/* подбор промокодов: не больше 10 неверных попыток за 10 минут с одного адреса */
const wrong = new Map();
const wrongs = ip => (wrong.get(ip) || []).filter(t => Date.now() - t < 600e3);

const api = {
  /* промокод: один раз на героя. Повторный запрос того же героя снова вернёт награду (вдруг ответ потерялся в пути),
     а дважды её не выдаст сама игра: она помнит полученное */
  async promo(req, db, body) {
    const ip = req.headers.get('cf-connecting-ip') || '-', bad = wrongs(ip); if (bad.length >= 10) return fail(429, 'too_many');
    const pid = String(body.pid || ''); if (!/^BRS-[0-9A-Z]{4}-[0-9A-Z]{4}$/.test(pid)) return fail(400, 'bad_id');
    const id = cleanPromo(body.promo), p = id && PROMO.find(x => cleanPromo(x.code) === id);
    if (!p) { if (wrong.size > 5000) wrong.clear(); wrong.set(ip, [...bad, Date.now()]); return fail(404, 'no_promo'); }
    const reward = Object.fromEntries(REWARD.filter(k => p[k] != null).map(k => [k, p[k]])), done = again => json({ promo: id, reward, again });
    if (await db.prepare('SELECT 1 FROM promo_uses WHERE promo=? AND pid=?').bind(id, pid).first()) return done(true);
    if (p.until && today() > p.until) return fail(410, 'expired');
    if (p.stage && !(body.stage >= p.stage)) return fail(403, 'stage', { stage: p.stage });
    const now = Date.now(), r = p.limit
      ? await db.prepare('INSERT INTO promo_uses(promo,pid,at) SELECT ?1,?2,?3 WHERE (SELECT COUNT(*) FROM promo_uses WHERE promo=?1)<?4 ON CONFLICT DO NOTHING').bind(id, pid, now, p.limit).run()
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
      if (r.meta.changes) return json({ code, pid, rev: 1, at: now });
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
    if (r) return json({ rev: r.rev, at: now });
    const c = await db.prepare('SELECT rev,dev,updated_at,nick,stage,souls,pid FROM players WHERE code_hash=?').bind(h).first();
    if (!c) return fail(404, 'no_code');
    return c.pid !== p.pid ? fail(409, 'other_hero', info(c, body)) : fail(409, 'newer', info(c, body));
  },
  async delete(req, db, body, h) {
    const r = await db.prepare('DELETE FROM players WHERE code_hash=?').bind(h).run();
    return r.meta.changes ? json({ ok: true }) : fail(404, 'no_code');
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
    if (name !== 'new' && name !== 'promo') { const c = cleanCode(body.code); if (c.length !== 16) return fail(404, 'no_code'); h = await hash(c); }
    const run = () => api[name](req, env.DB, body, h);
    try { return await run(); } catch (e) {
      if (!/no such table/i.test(String(e))) { console.error(e); return fail(500, 'server'); }
      try { for (const q of SCHEMA) await env.DB.prepare(q.replace(/\s+/g, ' ')).run(); return await run(); } catch (e2) { console.error(e2); return fail(500, 'server'); }
    }
  }
};
