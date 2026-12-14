/* global */

// SQLite databases in the file preview, read through /api/sqlite. The preview
// calls Blocks.renderSqlite for them, set here.

(function () {
  'use strict';
  if (typeof window === 'undefined' || !window.Blocks) return;

  var ui = Blocks.ui, icon = Blocks.icon;
  var CDN = ui.CDN, loadScript = ui.loadScript, loadCss = ui.loadCss, esc = ui.esc, el = ui.el, button = ui.button,
    iconButton = ui.iconButton, kbd = ui.kbd, keysText = ui.keysText, busy = ui.busy, spinnerLine = ui.spinnerLine,
    toast = ui.toast, errorText = ui.errorText, errorBox = ui.errorBox, confirmAction = ui.confirmAction,
    promptText = ui.promptText, emptyState = ui.emptyState, isDark = ui.isDark, client = ui.client,
    currentContext = ui.currentContext, parseUnifiedDiff = ui.parseUnifiedDiff, renderDiffInto = ui.renderDiffInto,
    downloadText = ui.downloadText;


  // --- SQLite -----------------------------------------------------------------

  function formatBytes(n) {
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1024 / 1024).toFixed(1) + ' MB';
  }

  function toCsv(columns, rows) {
    function cell(value) {
      if (value === null || value === undefined) return '';
      if (typeof value === 'object') value = value.$blob != null ? '<BLOB ' + value.$blob + ' B>' : JSON.stringify(value);
      var text = String(value);
      return /[",\n\r]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
    }
    return [columns.map(cell).join(',')].concat(rows.map(function (row) {
      return columns.map(function (c) { return cell(row[c]); }).join(',');
    })).join('\r\n') + '\r\n';
  }


  function renderSqlite(body, info) {
    var api = client();
    var source = { path: info.absPath };
    var wrap = el('div', 'blk-db');
    // The preview's auto-refresh would rebuild this view after every edit.
    wrap.setAttribute('data-fp-hold-refresh', '');
    var bar = el('div', 'blk-toolbar');
    var title = el('div', 'blk-toolbar-title');
    title.innerHTML = icon('database');
    var name = el('strong', '', info.absPath.split('/').pop());
    var meta = el('span', 'blk-muted', '');
    title.append(name, meta);
    var tabs = el('div', 'blk-segmented');
    tabs.setAttribute('role', 'tablist');
    var views = {
      structure: { label: '结构', icon: 'structure' },
      browse: { label: '浏览', icon: 'table' },
      execute: { label: '执行', icon: 'code' },
    };
    var tabKeys = Object.keys(views);
    tabKeys.forEach(function (key) {
      var tab = button(views[key].label, function () { show(key); }, { icon: views[key].icon });
      tab.setAttribute('role', 'tab');
      tab.tabIndex = -1;
      views[key].tab = tab;
      tabs.appendChild(tab);
    });
    tabs.addEventListener('keydown', function (e) {
      var idx = tabKeys.indexOf(active);
      var nextIdx = -1;
      if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabKeys.length;
      else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabKeys.length) % tabKeys.length;
      else if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = tabKeys.length - 1;
      if (nextIdx === -1) return;
      e.preventDefault();
      var nextKey = tabKeys[nextIdx];
      show(nextKey);
      views[nextKey].tab.focus();
    });
    bar.append(title, tabs);
    var stage = el('div', 'blk-db-stage');
    wrap.append(bar, stage);
    body.appendChild(wrap);

    var schema = null;
    var current = null; // browse state: { table, offset, order, dir }
    var lastQuery = { sql: '', write: false, result: null };
    var active = 'browse';
    var browseSeq = 0;
    var browseShell = null;

    function show(key) {
      active = key;
      tabKeys.forEach(function (k) {
        var isSelected = k === key;
        views[k].tab.classList.toggle('is-active', isSelected);
        views[k].tab.setAttribute('aria-selected', String(isSelected));
        views[k].tab.tabIndex = isSelected ? 0 : -1;
      });
      if (!schema) {
        browseSeq += 1;
        stage.replaceChildren(spinnerLine('读取数据库'));
        return;
      }
      if (key === 'browse') {
        showBrowse();
        return;
      }
      browseSeq += 1;
      stage.replaceChildren();
      if (key === 'structure') showStructure();
      else showExecute();
    }

    function loadSchema(opts) {
      return api.get('/api/sqlite/schema', source).then(function (data) {
        schema = data;
        var p = data.pragmas || {};
        // Only a non-default journal mode (WAL…) is worth a word in the title.
        var journal = String(p.journalMode || '').toLowerCase();
        meta.textContent = data.tables.length + ' 张表' + (p.pageCount && p.pageSize ? ' · ' + formatBytes(p.pageCount * p.pageSize) : '')
          + (journal && journal !== 'delete' ? ' · ' + journal.toUpperCase() : '');
        if (!current && data.tables.length) current = { table: data.tables[0], offset: 0, order: null, dir: 'asc' };
        if (current) {
          var fresh = data.tables.find(function (t) { return t.name === current.table.name; });
          if (fresh) current.table = fresh;
          else current = data.tables.length ? { table: data.tables[0], offset: 0, order: null, dir: 'asc' } : null;
        }
        if (opts && opts.keepExecute && active === 'execute') return;
        show(data.tables.length ? active : 'execute');
      }).catch(function (err) {
        if (opts && opts.keepExecute && active === 'execute') return;
        stage.replaceChildren(errorBox(err));
      });
    }

    function showStructure() {
      var box = el('div', 'blk-db-structure');
      if (!schema.tables.length) box.appendChild(emptyState('database', '空数据库', ''));
      schema.tables.forEach(function (table) {
        var card = el('section', 'blk-db-card');
        var head = el('header', 'blk-db-card-head');
        head.innerHTML = icon(table.type === 'view' ? 'search' : 'table');
        head.appendChild(el('strong', '', table.name));
        head.appendChild(el('span', 'blk-pill', table.type === 'view' ? '视图' : (table.rows == null ? '—' : table.rows + ' 行')));
        var browse = button('浏览', function () {
          current = { table: table, offset: 0, order: null, dir: 'asc' };
          show('browse');
        }, { className: 'blk-btn-ghost blk-btn-small' });
        head.appendChild(browse);
        card.appendChild(head);
        var cols = el('div', 'blk-db-cols');
        table.columns.forEach(function (col) {
          var row = el('div', 'blk-db-col');
          row.appendChild(el('span', 'blk-db-col-name', col.name));
          row.appendChild(el('span', 'blk-db-col-type', col.type || 'ANY'));
          if (col.pk) row.appendChild(el('span', 'blk-tag is-key', 'PK'));
          if (col.notnull) row.appendChild(el('span', 'blk-tag', 'NOT NULL'));
          cols.appendChild(row);
        });
        card.appendChild(cols);
        if (table.sql) card.appendChild(sqlBlock(table.sql));
        (table.indexes || []).forEach(function (index) {
          if (index.sql) card.appendChild(sqlBlock(index.sql));
        });
        box.appendChild(card);
      });
      var p = schema.pragmas || {};
      var pragmas = el('details', 'blk-db-pragmas');
      var ph = el('summary');
      var chev = el('span', 'blk-pragmas-chev');
      chev.innerHTML = icon('chevronRight');
      ph.append(chev, el('span', '', '配置项'));
      pragmas.appendChild(ph);
      var list = el('div', 'blk-db-cols');
      [['journal_mode', p.journalMode], ['encoding', p.encoding], ['page_size', p.pageSize], ['page_count', p.pageCount],
        ['user_version', p.userVersion], ['foreign_keys', p.foreignKeys ? 'ON' : 'OFF']].forEach(function (pair) {
        var row = el('div', 'blk-db-col');
        row.append(el('span', 'blk-db-col-name', pair[0]), el('span', 'blk-db-col-type', String(pair[1])));
        list.appendChild(row);
      });
      pragmas.appendChild(list);
      box.appendChild(pragmas);
      stage.appendChild(box);
      highlightSql(box);
    }

    function sqlBlock(sql) {
      var pre = el('pre', 'blk-sql-block');
      pre.appendChild(el('code', 'language-sql', sql));
      return pre;
    }

    function highlightSql(root) {
      loadScript(CDN.hljs).then(function () {
        root.querySelectorAll('code.language-sql').forEach(function (code) {
          try { code.innerHTML = window.hljs.highlight(code.textContent, { language: 'sql', ignoreIllegals: true }).value; } catch (_) { /* plain */ }
        });
      }).catch(function () {});
    }

    function syncBrowseSideSelection(side) {
      var activeName = current && current.table ? current.table.name : '';
      var rows = side.querySelectorAll('.blk-list-row');
      for (var i = 0; i < rows.length; i++) {
        var btn = rows[i];
        var isActive = btn.dataset.tableName === activeName;
        btn.classList.toggle('is-active', isActive);
        if (isActive) btn.setAttribute('aria-current', 'true');
        else btn.removeAttribute('aria-current');
      }
    }

    function ensureBrowseShell() {
      if (browseShell && browseShell.box.parentNode === stage && browseShell.schemaRef === schema) {
        syncBrowseSideSelection(browseShell.side);
        return browseShell;
      }
      var prevScrollTop = browseShell && browseShell.side ? browseShell.side.scrollTop : 0;
      var layoutBox = el('div', 'blk-db-browse');
      var side = el('nav', 'blk-db-side');
      side.setAttribute('aria-label', '表');
      schema.tables.forEach(function (table) {
        var isActive = Boolean(current && current.table.name === table.name);
        var row = el('button', 'blk-list-row' + (isActive ? ' is-active' : ''));
        row.type = 'button';
        row.dataset.tableName = table.name;
        if (isActive) row.setAttribute('aria-current', 'true');
        row.innerHTML = icon(table.type === 'view' ? 'search' : 'table');
        row.appendChild(el('span', 'blk-list-name', table.name));
        row.appendChild(el('span', 'blk-list-count', table.rows == null ? '' : String(table.rows)));
        row.addEventListener('click', function () {
          current = { table: table, offset: 0, order: null, dir: 'asc' };
          showBrowse();
        });
        side.appendChild(row);
      });
      var main = el('div', 'blk-db-main');
      layoutBox.append(side, main);
      stage.replaceChildren(layoutBox);
      if (prevScrollTop) side.scrollTop = prevScrollTop;
      browseShell = { box: layoutBox, side: side, main: main, schemaRef: schema };
      return browseShell;
    }

    function showBrowse() {
      var seq = ++browseSeq;
      var shell = ensureBrowseShell();
      var main = shell.main;
      main.replaceChildren();
      if (!current || !current.table) { main.appendChild(emptyState('table', '没有可浏览的表', '')); return; }
      var table = current.table;
      main.appendChild(spinnerLine('读取 ' + table.name));
      api.get('/api/sqlite/rows', Object.assign({
        table: table.name, offset: current.offset, limit: 100, order: current.order, dir: current.dir,
      }, source)).then(function (data) {
        if (seq !== browseSeq || active !== 'browse' || !current || current.table !== table) return;
        main.replaceChildren();
        var tools = el('div', 'blk-toolbar blk-toolbar-sub');
        var end = Math.min(data.offset + data.rows.length, data.total);
        var label = el('div', 'blk-toolbar-title');
        label.appendChild(el('strong', '', table.name));
        label.appendChild(el('span', 'blk-muted', (data.total ? (data.offset + 1) + '–' + end : '0') + ' / ' + data.total + ' 行'));
        var pager = el('div', 'blk-row');
        var prev = iconButton('chevronLeft', '上一页', function () { current.offset = Math.max(0, current.offset - data.limit); showBrowse(); });
        prev.disabled = data.offset === 0;
        var next = iconButton('chevronRight', '下一页', function () { current.offset += data.limit; showBrowse(); });
        next.disabled = end >= data.total;
        pager.append(prev, next);
        if (table.type === 'table') {
          pager.appendChild(button('新记录', function () {
            api.send('POST', '/api/sqlite/row', Object.assign({ table: table.name }, source))
              .then(function () {
                if (current && current.table === table) {
                  current.offset = Math.max(0, Math.floor(data.total / data.limit) * data.limit);
                }
                return loadSchema();
              })
              .catch(function (err) { toast(errorText(err), { error: true }); });
          }, { icon: 'plus', className: 'blk-btn-small' }));
        }
        tools.append(label, pager);
        main.appendChild(tools);
        var scroller = el('div', 'blk-grid-wrap');
        scroller.appendChild(grid(data.columns, data.rows, data.editable, true, table));
        main.appendChild(scroller);
        if (!data.rows.length) main.appendChild(emptyState(null, '暂无数据', ''));
      }).catch(function (err) {
        if (seq !== browseSeq || active !== 'browse' || !current || current.table !== table) return;
        main.replaceChildren(errorBox(err));
      });
    }

    function grid(columns, rows, editable, sortable, tableMeta) {
      var targetTable = tableMeta || (current && current.table) || null;
      var colMetaMap = {};
      if (targetTable && Array.isArray(targetTable.columns)) {
        targetTable.columns.forEach(function (c) { colMetaMap[c.name] = c; });
      }
      var table = el('table', 'blk-grid');
      var thead = el('thead');
      var hr = el('tr');
      columns.forEach(function (colName) {
        var th = el('th', '', colName);
        if (sortable && current) {
          th.classList.add('is-sortable');
          th.tabIndex = 0;
          if (current.order === colName) {
            th.classList.add('is-sorted');
            th.setAttribute('aria-sort', current.dir === 'asc' ? 'ascending' : 'descending');
            var sortIcon = el('span', 'blk-sort');
            sortIcon.innerHTML = icon(current.dir === 'asc' ? 'up' : 'down');
            th.appendChild(sortIcon);
          }
          var sort = function () {
            current.dir = current.order === colName && current.dir === 'asc' ? 'desc' : 'asc';
            current.order = colName;
            current.offset = 0;
            showBrowse();
          };
          th.addEventListener('click', sort);
          th.addEventListener('keydown', function (e) {
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); sort(); }
          });
        }
        hr.appendChild(th);
      });
      if (editable) hr.appendChild(el('th', 'blk-grid-tools', ''));
      thead.appendChild(hr);
      var tbody = el('tbody');
      var editableGrid = [];
      var activeCell = null;
      function setRovingCell(cell) {
        if (!cell || cell === activeCell) return;
        if (activeCell) activeCell.tabIndex = -1;
        activeCell = cell;
        cell.tabIndex = 0;
      }
      function moveFocusTo(rIdx, cIdx) {
        if (rIdx < 0 || rIdx >= editableGrid.length) return;
        var rowCells = editableGrid[rIdx];
        if (!rowCells || cIdx < 0 || cIdx >= rowCells.length) return;
        var target = rowCells[cIdx];
        if (!target) return;
        setRovingCell(target);
        target.focus();
      }
      rows.forEach(function (row, rIdx) {
        var tr = el('tr');
        var rowCells = editable ? [] : null;
        if (editable) editableGrid.push(rowCells);
        columns.forEach(function (colName, cIdx) {
          var td = el('td');
          setCell(td, row[colName]);
          if (editable) {
            rowCells.push(td);
            if (!activeCell) {
              activeCell = td;
              td.tabIndex = 0;
            } else {
              td.tabIndex = -1;
            }
            td.title = '双击或按回车编辑';
            td.addEventListener('mousedown', function () { setRovingCell(td); });
            td.addEventListener('focus', function () { setRovingCell(td); });
            td.addEventListener('dblclick', function () {
              setRovingCell(td);
              editCell(td, row, colName, targetTable, colMetaMap[colName]);
            });
            td.addEventListener('keydown', function (e) {
              if (td.querySelector('input')) return;
              if (e.key === 'Enter' || e.key === ' ' || e.key === 'F2') {
                e.preventDefault();
                editCell(td, row, colName, targetTable, colMetaMap[colName]);
                return;
              }
              if (e.key === 'ArrowRight') { e.preventDefault(); moveFocusTo(rIdx, cIdx + 1); }
              else if (e.key === 'ArrowLeft') { e.preventDefault(); moveFocusTo(rIdx, cIdx - 1); }
              else if (e.key === 'ArrowDown') { e.preventDefault(); moveFocusTo(rIdx + 1, cIdx); }
              else if (e.key === 'ArrowUp') { e.preventDefault(); moveFocusTo(rIdx - 1, cIdx); }
              else if (e.key === 'Home') { e.preventDefault(); moveFocusTo(rIdx, 0); }
              else if (e.key === 'End') { e.preventDefault(); moveFocusTo(rIdx, columns.length - 1); }
            });
          }
          tr.appendChild(td);
        });
        if (editable) {
          var tools = el('td', 'blk-grid-tools');
          tools.appendChild(iconButton('trash', '删除这一行', function () {
            confirmAction({ title: '删除这一行？', message: '会立即写入数据库，无法撤销。', confirmLabel: '删除', danger: true }).then(function (ok) {
              if (!ok || !targetTable) return;
              api.send('DELETE', '/api/sqlite/row', Object.assign({ table: targetTable.name, rowid: row.__rowid__ }, source))
                .then(function () { return loadSchema(); })
                .catch(function (err) { toast(errorText(err), { error: true }); });
            });
          }, 'blk-btn-danger'));
          tr.appendChild(tools);
        }
        tbody.appendChild(tr);
      });
      table.append(thead, tbody);
      return table;
    }

    function setCell(td, value) {
      td.classList.toggle('is-null', value === null);
      td.classList.toggle('is-num', typeof value === 'number');
      if (value === null) td.textContent = 'NULL';
      else if (value && typeof value === 'object' && value.$blob != null) td.textContent = 'BLOB · ' + formatBytes(value.$blob);
      else td.textContent = String(value);
    }

    function editCell(td, row, colName, tableMeta, colMeta) {
      if (td.querySelector('input')) return;
      var targetTable = tableMeta || (current && current.table);
      if (!targetTable) return;
      var original = row[colName];
      if (original && typeof original === 'object') { toast('BLOB 不能在这里编辑', { error: true }); return; }
      var isNullable = !colMeta || !colMeta.notnull;
      var editorWrap = el('div', 'blk-cell-edit');
      var input = el('input', 'blk-input blk-cell-input');
      input.value = original === null ? '' : String(original);
      input.placeholder = 'NULL';
      input.setAttribute('aria-label', '编辑 ' + colName);
      editorWrap.appendChild(input);

      var nullBtn = null;
      if (isNullable) {
        nullBtn = el('button', 'blk-btn blk-btn-ghost blk-cell-null-btn', 'NULL');
        nullBtn.type = 'button';
        nullBtn.title = '设为 NULL (Ctrl+Delete)';
        nullBtn.setAttribute('aria-label', '将 ' + colName + ' 设为 NULL');
        nullBtn.addEventListener('mousedown', function (e) { e.preventDefault(); });
        nullBtn.addEventListener('click', function () { finish(true, { setNull: true, restoreFocus: true }); });
        nullBtn.addEventListener('keydown', function (e) {
          if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false, { restoreFocus: true }); }
        });
        nullBtn.addEventListener('blur', function (e) {
          if (e.relatedTarget && editorWrap.contains(e.relatedTarget)) return;
          finish(true, { restoreFocus: false });
        });
        editorWrap.appendChild(nullBtn);
      }

      td.replaceChildren(editorWrap);
      input.focus();
      input.select();
      var done = false;
      function finish(save, opts) {
        if (done) return;
        done = true;
        var restoreFocus = Boolean(opts && opts.restoreFocus);
        var setNull = Boolean(opts && opts.setNull);
        if (!save) {
          setCell(td, original);
          if (restoreFocus && td.isConnected) td.focus();
          return;
        }
        var value;
        if (setNull) {
          value = null;
        } else if (input.value === '' && original === null) {
          value = null;
        } else if (typeof original === 'number' && input.value.trim() !== '' && !isNaN(Number(input.value))) {
          value = Number(input.value);
        } else {
          value = input.value;
        }
        if (value === original) {
          setCell(td, original);
          if (restoreFocus && td.isConnected) td.focus();
          return;
        }
        setCell(td, value);
        if (restoreFocus && td.isConnected) td.focus();
        api.send('PATCH', '/api/sqlite/cell', Object.assign({ table: targetTable.name, rowid: row.__rowid__, column: colName, value: value }, source))
          .then(function () {
            row[colName] = value;
            if (td.isConnected && !td.querySelector('input')) {
              setCell(td, value);
              td.classList.add('is-saved');
              setTimeout(function () { td.classList.remove('is-saved'); }, 1200);
            }
          })
          .catch(function (err) {
            if (td.isConnected && !td.querySelector('input')) setCell(td, original);
            toast(errorText(err), { error: true });
          });
      }
      input.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); finish(true, { restoreFocus: true }); }
        else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false, { restoreFocus: true }); }
        else if (isNullable && (e.ctrlKey || e.metaKey) && (e.key === 'Delete' || e.key === 'Backspace')) {
          e.preventDefault();
          e.stopPropagation();
          finish(true, { setNull: true, restoreFocus: true });
        }
      });
      input.addEventListener('blur', function (e) {
        if (e.relatedTarget && editorWrap.contains(e.relatedTarget)) return;
        finish(true, { restoreFocus: false });
      });
    }

    function showExecute() {
      var box = el('div', 'blk-db-exec');
      var area = el('textarea', 'blk-input blk-sql');
      area.value = lastQuery.sql || (current ? 'SELECT * FROM "' + current.table.name.replace(/"/g, '""') + '" LIMIT 100;' : '');
      area.spellcheck = false;
      area.setAttribute('aria-label', 'SQL');
      var tools = el('div', 'blk-toolbar blk-toolbar-sub');
      var run = button('执行', runQuery, { icon: 'play', className: 'blk-btn-primary blk-btn-small', kbd: 'Mod+Enter' });
      var writeLabel = el('label', 'blk-switch');
      var write = el('input');
      write.type = 'checkbox';
      write.checked = lastQuery.write;
      writeLabel.append(write, el('span', 'blk-switch-track'), el('span', '', '允许修改数据'));
      var save = button('保存结果', function () {
        var r = lastQuery.result;
        if (!r || !r.columns.length) return;
        downloadText((current ? current.table.name : 'query') + '.csv', toCsv(r.columns, r.rows));
      }, { icon: 'download', className: 'blk-btn-ghost blk-btn-small' });
      save.disabled = !(lastQuery.result && lastQuery.result.columns.length);
      var left = el('div', 'blk-row');
      left.append(run, writeLabel);
      tools.append(left, save);
      var out = el('div', 'blk-db-result');
      box.append(area, tools, out);
      stage.replaceChildren(box);
      renderResult(lastQuery.result, lastQuery.error);
      area.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); runQuery(); }
      });
      var isMobile = (window.MobileUI && typeof window.MobileUI.isMobile === 'function' && window.MobileUI.isMobile()) || window.innerWidth < 768;
      if (!isMobile) area.focus({ preventScroll: true });

      function renderResult(result, error) {
        out.replaceChildren();
        if (error) { out.appendChild(errorBox(error, /readonly|read-only/i.test(error.message || '') ? '这是只读执行。勾选“允许修改数据”后再运行。' : null)); return; }
        if (!result) {
          out.appendChild(emptyState('code', '暂无结果', ''));
          return;
        }
        var status = el('div', 'blk-db-status');
        status.innerHTML = icon('check');
        status.appendChild(el('span', '', result.columns.length
          ? '返回 ' + result.rows.length + (result.truncated ? '+（只显示前 1000 行）' : '') + ' 行'
          : '执行完成，没有错误 · 影响 ' + (result.changes || 0) + ' 行'));
        if (result.ms != null) status.appendChild(el('span', 'blk-muted', result.ms < 1 ? '<1 ms' : result.ms.toFixed(1) + ' ms'));
        out.appendChild(status);
        if (result.columns.length) {
          var scroller = el('div', 'blk-grid-wrap');
          scroller.appendChild(grid(result.columns, result.rows, false, false));
          out.appendChild(scroller);
        }
      }

      function runQuery() {
        if (!area.value.trim()) { area.focus(); return; }
        lastQuery.sql = area.value;
        lastQuery.write = write.checked;
        var done = busy(run, '执行中');
        api.send('POST', '/api/sqlite/query', Object.assign({ sql: area.value, write: write.checked }, source)).then(function (data) {
          lastQuery.result = data;
          lastQuery.error = null;
          save.disabled = !data.columns.length;
          renderResult(data);
          if (!data.columns.length) loadSchema({ keepExecute: true });
        }).catch(function (err) {
          lastQuery.result = null;
          lastQuery.error = err;
          save.disabled = true;
          renderResult(null, err);
        }).finally(done);
      }
    }

    show('browse');
    return loadSchema().then(function () { return true; });
  }


  Blocks.renderSqlite = renderSqlite;
  Object.assign(Blocks._test, { toCsv: toCsv });
})();
