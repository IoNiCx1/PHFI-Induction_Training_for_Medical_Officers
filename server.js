// Survey system server: serves both apps, stores data in Postgres (Render) or a JSON file (local),
// and pushes every change live to all open apps.
const express = require('express');
const fs = require('fs');
const path = require('path');

const COLS = ['sessions', 'participants', 'responses', 'log', 'config'];
const ID = /^[\w-]{1,64}$/;
const cache = {};
COLS.forEach(c => (cache[c] = {}));
let persist = { set: async () => {}, del: async () => {} };
const clients = new Set();

const snapshot = () => {
  const o = {};
  COLS.forEach(c => (o[c] = Object.entries(cache[c]).map(([id, d]) => ({ id, ...d }))));
  return o;
};
const broadcast = () => {
  const m = `data: ${JSON.stringify(snapshot())}\n\n`;
  clients.forEach(r => r.write(m));
};

async function init() {
  if (process.env.DATABASE_URL) {
    const { Pool } = require('pg');
    // Works with Neon, Supabase, Render, or any Postgres URL.
    let cs = process.env.DATABASE_URL;
    try {
      const u = new URL(cs);
      ['sslmode', 'channel_binding'].forEach(k => u.searchParams.delete(k));
      cs = u.toString();
    } catch (e) {}
    const pool = new Pool({
      connectionString: cs,
      ssl: process.env.PGSSL === 'false' ? false : { rejectUnauthorized: /neon\.tech/.test(cs) },
      max: 5,
      idleTimeoutMillis: 10000,       // drop idle connections before a serverless database suspends
      connectionTimeoutMillis: 20000  // allow time for a suspended database to wake up
    });
    pool.on('error', e => console.error('Idle DB connection closed:', e.message));
    // one automatic retry covers the first request after the database wakes up
    const run = async (sql, params) => {
      try { return await pool.query(sql, params); }
      catch (e) { await new Promise(r => setTimeout(r, 1000)); return pool.query(sql, params); }
    };
    await run('create table if not exists docs (col text not null, id text not null, data jsonb not null, primary key (col, id))');
    const r = await run('select col, id, data from docs');
    r.rows.forEach(x => { if (cache[x.col]) cache[x.col][x.id] = x.data; });
    persist = {
      set: (c, i, d) => run('insert into docs (col, id, data) values ($1, $2, $3::jsonb) on conflict (col, id) do update set data = excluded.data', [c, i, JSON.stringify(d)]),
      del: (c, i) => run('delete from docs where col = $1 and id = $2', [c, i])
    };
    console.log('Storage: Postgres');
  } else {
    const file = process.env.DATA_FILE || path.join(__dirname, 'data.json');
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      COLS.forEach(c => Object.assign(cache[c], j[c] || {}));
    } catch (e) {}
    let t = null;
    const save = () => {
      clearTimeout(t);
      t = setTimeout(() => {
        fs.writeFile(file + '.tmp', JSON.stringify(cache), err => { if (!err) fs.rename(file + '.tmp', file, () => {}); });
      }, 300);
    };
    persist = { set: async () => save(), del: async () => save() };
    console.log('Storage: JSON file (' + file + ')');
  }
}

async function apply(op) {
  if (!op || !COLS.includes(op.col) || !ID.test(op.id || '')) return false;
  if (op.op === 'del') {
    delete cache[op.col][op.id];
    await persist.del(op.col, op.id);
    return true;
  }
  if (op.op === 'set' && op.data && typeof op.data === 'object' && !Array.isArray(op.data)) {
    const d = { ...(cache[op.col][op.id] || {}), ...op.data };
    delete d.id;
    cache[op.col][op.id] = d;
    await persist.set(op.col, op.id, d);
    return true;
  }
  return false;
}

async function trimLog() {
  const ids = Object.keys(cache.log);
  if (ids.length <= 300) return;
  ids.sort((a, b) => (cache.log[a].ts || 0) - (cache.log[b].ts || 0));
  for (const id of ids.slice(0, ids.length - 200)) await apply({ op: 'del', col: 'log', id });
}

const app = express();
app.use(express.json({ limit: '5mb' }));
app.get('/healthz', (req, res) => res.send('ok'));
app.get('/api/all', (req, res) => res.json(snapshot()));

app.get('/api/stream', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  res.write(`data: ${JSON.stringify(snapshot())}\n\n`);
  clients.add(res);
  const beat = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => { clearInterval(beat); clients.delete(res); });
});

app.post('/api/batch', async (req, res) => {
  const ops = Array.isArray(req.body && req.body.ops) ? req.body.ops.slice(0, 300) : [];
  try {
    let n = 0;
    for (const op of ops) if (await apply(op)) n++;
    await trimLog();
    broadcast();
    res.json({ ok: true, applied: n });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false });
  }
});

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

init().then(() => {
  const port = process.env.PORT || 3000;
  app.listen(port, () => console.log('Listening on ' + port));
}).catch(e => { console.error('Startup failed', e); process.exit(1); });