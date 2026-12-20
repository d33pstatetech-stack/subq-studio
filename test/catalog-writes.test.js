import test from 'node:test';
import assert from 'node:assert/strict';
import { syncProvider } from '../src/lib/catalog.js';
import { createD1, applyMigrations } from './helpers/bindings.js';

const model = (id, fields = {}) => ({ id, name: id, schema: { seed: { type: 'integer' } }, ...fields });
function fixture(rows) {
  const DB = createD1();
  applyMigrations(DB);
  DB._db.exec(`CREATE TABLE writes (event TEXT, id TEXT);
    CREATE TRIGGER model_insert AFTER INSERT ON models BEGIN INSERT INTO writes VALUES ('model insert', new.id); END;
    CREATE TRIGGER model_update AFTER UPDATE ON models BEGIN INSERT INTO writes VALUES ('model update', new.id); END;
    CREATE TRIGGER model_delete AFTER DELETE ON models BEGIN INSERT INTO writes VALUES ('model delete', old.id); END;
    CREATE TRIGGER schema_insert AFTER INSERT ON model_params BEGIN INSERT INTO writes VALUES ('schema insert', new.model_id); END;
    CREATE TRIGGER schema_update AFTER UPDATE ON model_params BEGIN INSERT INTO writes VALUES ('schema update', new.model_id); END;
    CREATE TRIGGER schema_delete AFTER DELETE ON model_params BEGIN INSERT INTO writes VALUES ('schema delete', old.model_id); END;`);
  const env = { DB };
  let fetches = 0;
  const adapter = {
    id: 'fixture',
    async syncCatalog() { fetches++; return { ok: true, rows }; },
    normalizeCatalog(result) { return result.rows; },
  };
  return {
    env, adapter, sync: (...args) => syncProvider(env, adapter, ...args), fetches: () => fetches,
    events: () => DB._db.prepare('SELECT event, id FROM writes ORDER BY rowid').all().map((r) => [r.event, r.id]),
    expire: () => DB._db.exec("UPDATE catalog_meta SET last_sync = datetime('now', '-3 hours'); DELETE FROM writes;"),
  };
}

test('identical refresh writes no model or schema rows; mixed delta touches only changed IDs', async () => {
  const rows = ['steady', 'count', 'schema', 'retired'].map((id) => model(id));
  const f = fixture(rows);
  assert.equal((await f.sync()).status, 200);
  f.expire();
  const noop = await (await f.sync()).json();
  assert.equal(noop.with_params, 4);
  assert.deepEqual(f.events(), []);
  f.expire();
  rows[1].run_count = 25;
  rows[2].schema.seed.min = 0;
  rows[3] = model('new');
  const delta = await (await f.sync()).json();
  assert.deepEqual(delta.changes, { inserted_models: 1, updated_models: 1, removed_models: 1, changed_schemas: 2, removed_schemas: 1 });
  assert.deepEqual(f.events(), [
    ['model update', 'count'], ['model insert', 'new'], ['schema update', 'schema'],
    ['schema insert', 'new'], ['schema delete', 'retired'], ['model delete', 'retired'],
  ]);
});

test('sync lease and cooldown block repeat requests, including background refreshes', async () => {
  const f = fixture([model('a')]);
  let resume;
  const fetchGate = new Promise((resolve) => { resume = resolve; });
  const upstream = f.adapter.syncCatalog;
  f.adapter.syncCatalog = async () => { await fetchGate; return upstream(); };
  const pending = [];
  const ctx = { waitUntil(promise) { pending.push(promise); } };
  assert.equal((await f.sync({}, ctx)).status, 202);
  const overlap = await f.sync({}, ctx);
  assert.equal(overlap.status, 429);
  assert.match((await overlap.json()).error, /already running/);
  assert.equal(pending.length, 1);
  resume();
  await Promise.all(pending);
  const cooldown = await f.sync();
  assert.equal(cooldown.status, 429);
  assert.ok(Number(cooldown.headers.get('Retry-After')) > 0);
  assert.equal(f.fetches(), 1);
  f.expire();
  assert.equal((await f.sync()).status, 200);
  assert.equal(f.fetches(), 2);
});

test('D1 write outage fails closed before contacting providers', async () => {
  const f = fixture([model('a')]);
  f.env.DB.prepare = () => { throw new Error('D1 row writes are blocked'); };
  assert.equal((await f.sync()).status, 503);
  assert.equal(f.fetches(), 0);
});
