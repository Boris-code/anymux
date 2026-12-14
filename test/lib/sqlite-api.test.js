import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createPathGuard } from '../../lib/api/files.js';
import { createSqliteRouter } from '../../lib/api/sqlite.js';
import { IS_WINDOWS, toPosixPath } from '../../lib/msys.js';

const apiPath = (native) => (IS_WINDOWS ? toPosixPath(native) : native);

describe('SQLite API main-thread protection', () => {
  let dir;
  let server;
  let dbPath;

  beforeAll(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), 'anymux-sqlite-guard-')));
    const nativeDb = join(dir, 'large.db');
    const db = new DatabaseSync(nativeDb);
    db.exec('CREATE TABLE big (id INTEGER PRIMARY KEY); CREATE TABLE small (id INTEGER PRIMARY KEY);');
    db.exec('BEGIN');
    const insBig = db.prepare('INSERT INTO big (id) VALUES (?)');
    for (let i = 1; i <= 10_050; i += 1) insBig.run(i);
    const insSmall = db.prepare('INSERT INTO small (id) VALUES (?)');
    insSmall.run(1);
    insSmall.run(2);
    insSmall.run(3);
    db.exec('COMMIT');
    db.close();
    dbPath = apiPath(nativeDb);

    const pathGuard = createPathGuard([apiPath(dir)]);
    const app = express();
    app.use(express.json());
    app.use('/api/sqlite', createSqliteRouter({ pathGuard, queryTimeoutMs: 250 }));
    server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
  });

  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });

  it('caps /schema row count probing at 10,000 while keeping exact counts for smaller tables', async () => {
    const res = await request(server).get('/api/sqlite/schema').query({ path: dbPath });
    expect(res.status).toBe(200);
    const byName = Object.fromEntries(res.body.data.tables.map((t) => [t.name, t]));
    expect(byName.small).toMatchObject({ rows: 3, rowsApprox: false });
    expect(byName.big).toMatchObject({ rows: 10_000, rowsApprox: true });
  });

  it('aborts runaway recursive queries in worker thread on hard timeout without blocking the event loop', async () => {
    let ticks = 0;
    const ticker = setInterval(() => { ticks += 1; }, 20);
    try {
      const res = await request(server).post('/api/sqlite/query').send({
        path: dbPath,
        sql: 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c',
      });
      expect(res.status).toBe(408);
      expect(res.body).toMatchObject({ success: false, error: 'query_timeout' });
      expect(ticks).toBeGreaterThan(0);
    } finally {
      clearInterval(ticker);
    }
  });

  it('rejects VACUUM INTO and ATTACH statements (even with comments) while allowing quoted keywords', async () => {
    const { access } = await import('node:fs/promises');
    const escapeFile = join(dir, 'escaped-vacuum.db');

    for (const sql of [
      `VACUUM INTO '${escapeFile}'`,
      `/* comment */ VaCuUm /* */ INTO '${escapeFile}'`,
      `-- bypass\nATTACH DATABASE '${escapeFile}' AS pwn`,
      `SELECT 1; ATTACH '${escapeFile}' AS a`,
    ]) {
      const res = await request(server).post('/api/sqlite/query').send({ path: dbPath, sql, write: true });
      expect(res.status, sql).toBe(403);
      expect(res.body).toMatchObject({ success: false, error: 'forbidden_sql' });
    }
    await expect(access(escapeFile)).rejects.toThrow();

    // String literal mentioning vacuum/attach remains valid
    const ok = await request(server).post('/api/sqlite/query').send({
      path: dbPath,
      sql: "SELECT 'VACUUM INTO' AS note, 'ATTACH' AS tag",
    });
    expect(ok.status).toBe(200);
    expect(ok.body.data.rows).toEqual([{ note: 'VACUUM INTO', tag: 'ATTACH' }]);

    // /rows reports totalCapped flag accurately
    const rowsRes = await request(server).get('/api/sqlite/rows').query({ path: dbPath, table: 'small' });
    expect(rowsRes.status).toBe(200);
    expect(rowsRes.body.data).toMatchObject({ total: 3, totalCapped: false });
  });
});
