import { describe, it, expect, vi, afterEach } from 'vitest';
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';

const blocksKitSource = readFileSync('plugins/ui/client/js/blocks-kit.js', 'utf8');
const sqliteSource = readFileSync('plugins/sqlite/client/js/sqlite-block.js', 'utf8');

const cleanups = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()();
});

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const SAMPLE_SCHEMA = {
  tables: [
    {
      name: 'users',
      type: 'table',
      rows: 2,
      columns: [
        { name: 'id', type: 'INTEGER', pk: 1, notnull: 1 },
        { name: 'name', type: 'TEXT', pk: 0, notnull: 0 },
        { name: 'bio', type: 'TEXT', pk: 0, notnull: 0 },
      ],
      sql: 'CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, bio TEXT);',
      indexes: [],
    },
    {
      name: 'orders',
      type: 'table',
      rows: 1,
      columns: [
        { name: 'id', type: 'INTEGER', pk: 1, notnull: 1 },
        { name: 'item', type: 'TEXT', pk: 0, notnull: 1 },
      ],
      sql: 'CREATE TABLE orders (id INTEGER PRIMARY KEY, item TEXT NOT NULL);',
      indexes: [],
    },
  ],
  pragmas: {
    journalMode: 'wal',
    encoding: 'UTF-8',
    pageSize: 4096,
    pageCount: 10,
    userVersion: 1,
    foreignKeys: 1,
  },
};

function setupSqlite({ getImpl, sendImpl, confirmResult = true } = {}) {
  const dom = new JSDOM('<!doctype html><html><body><div id="body"></div></body></html>', {
    url: 'https://panel.test/',
    runScripts: 'outside-only',
  });
  cleanups.push(() => dom.window.close());
  const { window } = dom;
  window.Api = { activeServerId: () => 'local', nodeUrl: (_s, p) => p };
  window.eval(blocksKitSource);
  window.Blocks.ui.loadScript = vi.fn(() => Promise.resolve());
  window.Blocks.ui.toast = vi.fn();
  window.Blocks.ui.confirmAction = vi.fn(async () => confirmResult);

  const get = vi.fn(getImpl || (async (path, params) => {
    if (path === '/api/sqlite/schema') return SAMPLE_SCHEMA;
    if (path === '/api/sqlite/rows') {
      if (params.table === 'orders') {
        return {
          columns: ['id', 'item'],
          rows: [{ __rowid__: 1, id: 10, item: 'Keyboard' }],
          total: 1,
          offset: 0,
          limit: 100,
          editable: true,
        };
      }
      return {
        columns: ['id', 'name', 'bio'],
        rows: [
          { __rowid__: 1, id: 1, name: 'Alice', bio: 'Engineer' },
          { __rowid__: 2, id: 2, name: 'Bob', bio: null },
        ],
        total: 2,
        offset: params.offset || 0,
        limit: 100,
        editable: true,
      };
    }
    return {};
  }));
  const send = vi.fn(sendImpl || (async () => ({ ok: true })));
  window.Blocks.ui.client = () => ({ get, send });

  window.eval(sqliteSource);
  const body = window.document.getElementById('body');
  const ready = window.Blocks.renderSqlite(body, { absPath: '/tmp/app.db' });
  return { window, body, get, send, ready };
}

describe('sqlite-block safety, a11y, and UX regressions', () => {
  it('prevents stale slow table response from overwriting newly selected table or corrupting writes', async () => {
    const usersFirst = createDeferred();
    const ordersFast = createDeferred();
    let usersCount = 0;

    const { window, body, send, ready } = setupSqlite({
      getImpl: (path, params) => {
        if (path === '/api/sqlite/schema') return Promise.resolve(SAMPLE_SCHEMA);
        if (path === '/api/sqlite/rows') {
          if (params.table === 'users') {
            usersCount += 1;
            return usersFirst.promise;
          }
          if (params.table === 'orders') {
            return ordersFast.promise;
          }
        }
        return Promise.resolve({});
      },
    });

    await ready;
    expect(usersCount).toBe(1);

    // Rapidly switch to Table B ("orders") while Table A ("users") is still loading.
    const sideRows = [...body.querySelectorAll('.blk-db-side .blk-list-row')];
    const ordersBtn = sideRows.find((b) => b.dataset.tableName === 'orders');
    expect(ordersBtn).toBeTruthy();
    ordersBtn.click();

    // Table B resolves first.
    ordersFast.resolve({
      columns: ['id', 'item'],
      rows: [{ __rowid__: 7, id: 70, item: 'Mouse' }],
      total: 1,
      offset: 0,
      limit: 100,
      editable: true,
    });
    await vi.waitFor(() => {
      expect(body.querySelector('.blk-db-main strong')?.textContent).toBe('orders');
    });
    expect(body.querySelector('.blk-grid tbody')?.textContent).toContain('Mouse');

    // Now stale Table A response resolves late -> MUST be ignored!
    usersFirst.resolve({
      columns: ['id', 'name', 'bio'],
      rows: [{ __rowid__: 1, id: 1, name: 'STALE_ALICE', bio: 'old' }],
      total: 1,
      offset: 0,
      limit: 100,
      editable: true,
    });
    await new Promise((r) => setTimeout(r, 15));

    expect(body.querySelector('.blk-db-main strong')?.textContent).toBe('orders');
    expect(body.querySelector('.blk-grid tbody')?.textContent).toContain('Mouse');
    expect(body.querySelector('.blk-grid tbody')?.textContent).not.toContain('STALE_ALICE');

    // Editing a cell in the currently rendered table MUST write to "orders", never "users".
    const itemCell = body.querySelectorAll('.blk-grid tbody td')[1];
    itemCell.dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true }));
    const input = itemCell.querySelector('input');
    input.value = 'Trackpad';
    input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await vi.waitFor(() => {
      expect(send).toHaveBeenCalledWith(
        'PATCH',
        '/api/sqlite/cell',
        expect.objectContaining({ table: 'orders', rowid: 7, column: 'item', value: 'Trackpad' }),
      );
    });
  });

  it('preserves sidebar DOM node and scrollTop across table sort and pagination clicks', async () => {
    const { body, ready } = setupSqlite({
      getImpl: async (path, params) => {
        if (path === '/api/sqlite/schema') return SAMPLE_SCHEMA;
        if (path === '/api/sqlite/rows') {
          return {
            columns: ['id', 'name'],
            rows: [{ __rowid__: 1, id: 1 + (params.offset || 0), name: 'Row' }],
            total: 250,
            offset: params.offset || 0,
            limit: 100,
            editable: true,
          };
        }
        return {};
      },
    });

    await ready;
    await vi.waitFor(() => expect(body.querySelector('.blk-grid')).not.toBeNull());

    const sideBefore = body.querySelector('.blk-db-side');
    sideBefore.scrollTop = 148;

    // Sort by id
    body.querySelector('.blk-grid th.is-sortable').click();
    await vi.waitFor(() => expect(body.querySelector('.blk-grid th.is-sorted')).not.toBeNull());
    expect(body.querySelector('.blk-db-side')).toBe(sideBefore);
    expect(body.querySelector('.blk-db-side').scrollTop).toBe(148);

    // Click next page
    const nextBtn = body.querySelector('[aria-label="下一页"]');
    nextBtn.click();
    await vi.waitFor(() => expect(body.querySelector('.blk-db-main .blk-muted')?.textContent).toContain('101–101'));
    expect(body.querySelector('.blk-db-side')).toBe(sideBefore);
    expect(body.querySelector('.blk-db-side').scrollTop).toBe(148);
  });

  it('uses roving tabindex in grid, restores focus to td, supports setting nullable cell to NULL, localizes Pragmas, and avoids Execute double-render', async () => {
    const { window, body, send, get, ready } = setupSqlite({
      sendImpl: async (_method, path) => {
        if (path === '/api/sqlite/query') {
          return { columns: [], rows: [], changes: 1, ms: 0.4 };
        }
        return { ok: true };
      },
    });
    await ready;
    await vi.waitFor(() => expect(body.querySelector('.blk-grid')).not.toBeNull());

    // 1. Grid roving tabindex: exactly ONE editable td has tabIndex === 0
    const editableCells = [...body.querySelectorAll('.blk-grid tbody td:not(.blk-grid-tools)')];
    expect(editableCells.length).toBe(6);
    expect(editableCells.filter((c) => c.tabIndex === 0)).toHaveLength(1);
    expect(editableCells[0].tabIndex).toBe(0);
    expect(editableCells[1].tabIndex).toBe(-1);

    // ArrowRight moves roving focus to cell 1 ("Alice")
    editableCells[0].focus();
    editableCells[0].dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    expect(window.document.activeElement).toBe(editableCells[1]);
    expect(editableCells[0].tabIndex).toBe(-1);
    expect(editableCells[1].tabIndex).toBe(0);

    // Enter opens inline edit with aria-label and NULL button (name is nullable)
    editableCells[1].dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    const input = editableCells[1].querySelector('input');
    expect(input).not.toBeNull();
    expect(input.getAttribute('aria-label')).toBe('编辑 name');
    const nullBtn = editableCells[1].querySelector('.blk-cell-null-btn');
    expect(nullBtn).not.toBeNull();

    // Escape cancels edit and restores focus to td
    input.value = 'Unsaved';
    input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(editableCells[1].textContent).toBe('Alice');
    expect(window.document.activeElement).toBe(editableCells[1]);

    // Open again and click NULL button -> sends PATCH value: null and restores focus to td
    editableCells[1].dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    editableCells[1].querySelector('.blk-cell-null-btn').click();
    await vi.waitFor(() => {
      expect(send).toHaveBeenCalledWith(
        'PATCH',
        '/api/sqlite/cell',
        expect.objectContaining({ table: 'users', rowid: 1, column: 'name', value: null }),
      );
    });
    expect(editableCells[1].textContent).toBe('NULL');
    expect(editableCells[1].classList.contains('is-null')).toBe(true);
    expect(window.document.activeElement).toBe(editableCells[1]);

    // Non-nullable column (id, notnull: 1) does NOT show NULL button
    editableCells[0].dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true }));
    expect(editableCells[0].querySelector('.blk-cell-null-btn')).toBeNull();
    editableCells[0].querySelector('input').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));

    // 2. Roving tabindex + ArrowLeft/ArrowRight on role="tablist"
    const tablist = body.querySelector('[role="tablist"]');
    const tabs = [...tablist.querySelectorAll('[role="tab"]')];
    expect(tabs.map((t) => t.tabIndex)).toEqual([-1, 0, -1]);
    tabs[1].focus();
    tabs[1].dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
    expect(tabs[0].getAttribute('aria-selected')).toBe('true');
    expect(tabs[0].tabIndex).toBe(0);
    expect(window.document.activeElement).toBe(tabs[0]);

    // 3. Structure view localizes "Pragmas" -> "配置项"
    expect(body.textContent).toContain('配置项');
    expect(body.textContent).not.toContain('Pragmas');

    // 4. Execute tab write query refreshes schema silently WITHOUT double-rendering / replacing textarea
    tabs[0].dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
    expect(tabs[2].getAttribute('aria-selected')).toBe('true');
    const textareaBefore = body.querySelector('textarea.blk-sql');
    expect(textareaBefore).not.toBeNull();
    textareaBefore.value = 'DELETE FROM users WHERE id = 2;';
    const schemaCallsBefore = get.mock.calls.filter(([p]) => p === '/api/sqlite/schema').length;
    const runBtn = [...body.querySelectorAll('.blk-db-exec button')].find((b) => b.textContent.includes('执行'));
    runBtn.click();
    await vi.waitFor(() => {
      const schemaCallsNow = get.mock.calls.filter(([p]) => p === '/api/sqlite/schema').length;
      expect(schemaCallsNow).toBe(schemaCallsBefore + 1);
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(body.querySelector('textarea.blk-sql')).toBe(textareaBefore);
    expect(body.querySelector('.blk-db-status')?.textContent).toContain('影响 1 行');
  });
});
