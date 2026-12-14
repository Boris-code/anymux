/* global */

// Notebooks (.ipynb) in the file preview, with running them through
// /api/notebook (registered with the block kit, plugins/ui/client/js/blocks-kit.js).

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


  // --- notebook -----------------------------------------------------------------

  var ANSI_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
  function joinSource(src) { return Array.isArray(src) ? src.join('') : String(src || ''); }
  function stripAnsi(text) { return String(text || '').replace(ANSI_RE, ''); }

  function sanitizeMarkdownLinks(container) {
    container.querySelectorAll('a[href]').forEach(function (link) {
      var href = String(link.getAttribute('href') || '').trim();
      if (!href || href.charAt(0) === '#') return;
      if (/^(?:javascript|vbscript|data):/i.test(href)) {
        link.removeAttribute('href');
        return;
      }
      link.setAttribute('target', '_blank');
      link.setAttribute('rel', 'noopener noreferrer');
    });
  }

  function notebookFits(cells) {
    if (!Array.isArray(cells) || cells.length > 200) return false;
    var chars = 0, lines = 0, outputCount = 0, richCount = 0;
    function textFits(text) {
      if (!text) return true;
      chars += text.length;
      if (chars > 65536) return false;
      var rows = text.split('\n');
      lines += rows.length;
      return lines <= 1000 && rows.every(function (line) { return line.length <= 4000; });
    }
    for (var i = 0; i < cells.length; i++) {
      var cell = cells[i];
      if (!textFits(joinSource(cell.source))) return false;
      var outputs = cell.outputs || [];
      outputCount += outputs.length;
      if (outputCount > 100) return false;
      for (var j = 0; j < outputs.length; j++) {
        var output = outputs[j], data = output.data || {};
        if (!textFits(stripAnsi(joinSource(output.text)))
          || !textFits(stripAnsi((output.traceback || []).join('\n')))) return false;
        var types = ['text/plain', 'text/html', 'image/svg+xml'];
        for (var k = 0; k < types.length; k++) {
          var rawVal = joinSource(data[types[k]]);
          if (!textFits(types[k] === 'text/plain' ? stripAnsi(rawVal) : rawVal)) return false;
        }
        if (!data['image/png'] && !data['image/jpeg'] && (data['text/html'] || data['image/svg+xml'])) richCount++;
        if (richCount > 20) return false;
      }
    }
    return true;
  }

  function renderNotebook(body, content, info, options) {
    options = options || {};
    var isCurrent = options.isCurrent || function () { return true; };
    if (!isCurrent()) return false;
    var nb;
    try { nb = JSON.parse(content); } catch (err) {
      body.appendChild(errorBox(err, 'Notebook JSON 解析失败'));
      return true;
    }
    var cells = nb.cells || [];
    if (!notebookFits(cells)) {
      if (options.renderText) return options.renderText();
      body.replaceChildren(el('div', 'blk-muted', 'Notebook 内容较多，已暂停富文本渲染。请在文件预览中查看分段原文。'));
      return true;
    }
    var meta = nb.metadata || {};
    var lang = (meta.language_info && meta.language_info.name) || (meta.kernelspec && meta.kernelspec.language) || 'python';
    var wrap = el('div', 'blk-nb fp-md-wrap');
    var bar = el('div', 'blk-toolbar blk-nb-bar');
    var label = el('div', 'blk-toolbar-title');
    label.innerHTML = icon('notebook');
    label.appendChild(el('strong', '', (meta.kernelspec && meta.kernelspec.display_name) || lang));
    label.appendChild(el('span', 'blk-muted', cells.length + ' 个单元 · ' + cells.filter(function (c) { return c.cell_type === 'code'; }).length + ' 段代码'));
    bar.appendChild(label);
    if (!options.readOnly) {
      var run = button('运行全部', function () {
        var done = busy(run, '运行中');
        client().send('POST', '/api/notebook/execute', { path: info.absPath })
          .then(function () { toast('执行完成，输出已写回 Notebook'); })
          .catch(function (err) { toast(errorText(err), { error: true }); })
          .finally(done);
      }, { icon: 'play', className: 'blk-btn-small', title: '执行全部代码单元并写回输出' });
      bar.appendChild(run);
    }
    var loading = spinnerLine('加载 Notebook');
    wrap.append(bar, loading);
    body.appendChild(wrap);

    return Promise.all([loadScript(CDN.markdownIt), loadScript(CDN.hljs)]).catch(function () {}).then(function () {
      loading.remove();
      if (!isCurrent()) return false;
      var md = window.markdownit ? window.markdownit({ html: false, linkify: true }) : null;
      cells.forEach(function (cell) {
        var source = joinSource(cell.source);
        var box = el('div', 'blk-cell blk-cell-' + cell.cell_type);
        if (cell.cell_type === 'markdown') {
          var mdBox = el('div', 'blk-cell-md');
          if (md) {
            mdBox.innerHTML = md.render(source);
            sanitizeMarkdownLinks(mdBox);
          } else {
            mdBox.textContent = source;
          }
          box.appendChild(mdBox);
        } else if (cell.cell_type === 'code') {
          var prompt = el('div', 'blk-cell-prompt', cell.execution_count == null ? '[ ]' : '[' + cell.execution_count + ']');
          var pre = el('pre', 'blk-cell-src');
          var code = el('code', 'hljs', source);
          if (window.hljs && window.hljs.getLanguage(lang)) {
            try { code.innerHTML = window.hljs.highlight(source, { language: lang, ignoreIllegals: true }).value; } catch (_) { /* plain */ }
          }
          pre.appendChild(code);
          box.append(prompt, pre);
          (cell.outputs || []).forEach(function (output) { box.appendChild(renderOutput(output)); });
        } else {
          box.appendChild(el('pre', 'blk-cell-src', source));
        }
        wrap.appendChild(box);
      });
      if (!cells.length) wrap.appendChild(emptyState('notebook', '空白 Notebook', ''));
      return true;
    });
  }

  function renderOutput(output) {
    var box = el('div', 'blk-out');
    if (output.output_type === 'stream') {
      box.appendChild(el('pre', 'blk-out-text' + (output.name === 'stderr' ? ' is-stderr' : ''), stripAnsi(joinSource(output.text))));
      return box;
    }
    if (output.output_type === 'error') {
      box.appendChild(el('pre', 'blk-out-text is-stderr', stripAnsi((output.traceback || []).join('\n'))));
      return box;
    }
    var data = output.data || {};
    if (data['image/png'] || data['image/jpeg']) {
      var img = el('img', 'blk-out-img');
      img.alt = '输出图像';
      img.src = data['image/png'] ? 'data:image/png;base64,' + joinSource(data['image/png']).trim()
        : 'data:image/jpeg;base64,' + joinSource(data['image/jpeg']).trim();
      box.appendChild(img);
    } else if (data['image/svg+xml'] || data['text/html']) {
      // Rich output runs in an opaque sandbox: no access to the panel or its token.
      var frameWrap = el('div', 'blk-out-frame-wrap');
      var frame = el('iframe', 'blk-out-frame');
      frame.setAttribute('sandbox', '');
      frame.title = '富文本输出';
      frame.srcdoc = joinSource(data['text/html'] || data['image/svg+xml']);
      var expandBtn = button('展开', function () {
        var expanded = frameWrap.classList.toggle('is-expanded');
        frame.style.height = '';
        var label = expanded ? '收起' : '展开';
        var labelNode = expandBtn.querySelector('.blk-btn-label');
        if (labelNode) labelNode.textContent = label;
        else expandBtn.textContent = label;
        expandBtn.setAttribute('aria-expanded', String(expanded));
        expandBtn.title = expanded ? '收起输出高度' : '展开输出高度';
      }, { className: 'blk-btn-small blk-out-expand', title: '展开输出高度' });
      expandBtn.setAttribute('aria-expanded', 'false');
      frameWrap.append(frame, expandBtn);
      box.appendChild(frameWrap);
    } else if (data['text/plain']) {
      box.appendChild(el('pre', 'blk-out-text', stripAnsi(joinSource(data['text/plain']))));
    }
    return box;
  }


  Blocks.registerRenderer({ id: 'notebook', order: 10, test: function (path) { return /\.ipynb$/i.test(path); }, render: renderNotebook });
})();
