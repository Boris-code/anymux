import { validateTarget } from './model.js';

/** An independent plain-text reader. It never writes into or resets the xterm. */
export function openHistory(global, input, { title = '终端', returnFocus = global.document.activeElement, onClose = () => {} } = {}) {
  const target = validateTarget(input);
  if (!target) throw new Error('缺少有效的远端窗格');
  const doc = global.document;
  const dialog = doc.createElement('dialog'); dialog.className = 'wb-history';
  dialog.setAttribute('aria-label', title + '的更多历史');
  const shell = doc.createElement('div'); shell.className = 'wb-history-shell';
  const header = doc.createElement('header'); header.className = 'wb-history-header';
  const heading = doc.createElement('strong'); heading.textContent = title + ' · 更多历史';
  const closeButton = doc.createElement('button'); closeButton.type = 'button'; closeButton.className = 'wb-history-close';
  closeButton.textContent = '×'; closeButton.setAttribute('aria-label', '关闭历史'); closeButton.title = '关闭 (Esc)';
  header.append(heading, closeButton);
  const meta = doc.createElement('div'); meta.className = 'wb-history-meta';
  const status = doc.createElement('p'); status.className = 'wb-history-status'; status.setAttribute('role', 'status');
  const tools = doc.createElement('div'); tools.className = 'wb-history-tools';
  tools.style.display = 'inline-flex';
  tools.style.alignItems = 'center';
  tools.style.gap = '6px';
  const searchInput = doc.createElement('input');
  searchInput.type = 'search';
  searchInput.className = 'wb-pane-search-input wb-history-search';
  searchInput.placeholder = '筛选当前页…';
  searchInput.setAttribute('aria-label', '筛选当前历史页');
  const copyBtn = doc.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'wb-button wb-history-btn wb-history-copy';
  copyBtn.textContent = '复制';
  copyBtn.setAttribute('aria-label', '复制历史内容');
  copyBtn.disabled = true;
  tools.append(searchInput, copyBtn);
  meta.append(status, tools);
  const content = doc.createElement('pre'); content.className = 'wb-history-content'; content.tabIndex = 0; content.setAttribute('aria-label', '当前历史页');
  const footer = doc.createElement('footer'); footer.className = 'wb-history-footer';
  const footerActions = doc.createElement('div'); footerActions.className = 'wb-history-footer-actions';
  const earlier = doc.createElement('button'); earlier.type = 'button'; earlier.className = 'wb-button wb-history-btn'; earlier.textContent = '更早 500 行';
  const refresh = doc.createElement('button'); refresh.type = 'button'; refresh.className = 'wb-button wb-history-btn'; refresh.textContent = '刷新最新';
  footerActions.append(earlier, refresh); footer.append(footerActions);
  shell.append(header, meta, content, footer); dialog.append(shell); doc.body.append(dialog);
  let disposed = false, controller, request, nextBefore = null, copyResetTimer = null;
  let currentLines = [], baseStatusText = '';
  function renderFilteredContent() {
    const query = searchInput.value.trim().toLowerCase();
    if (!query) {
      content.textContent = currentLines.join('\n');
      status.textContent = baseStatusText;
      copyBtn.disabled = currentLines.length === 0;
      return;
    }
    const matched = currentLines.filter((line) => line.toLowerCase().includes(query));
    content.textContent = matched.join('\n');
    status.textContent = matched.length
      ? `匹配 ${matched.length} / ${currentLines.length} 行`
      : `无匹配（共 ${currentLines.length} 行）`;
    copyBtn.disabled = matched.length === 0;
  }
  function getCopyPayload() {
    const sel = global.getSelection?.();
    if (sel && !sel.isCollapsed && sel.anchorNode && sel.focusNode
      && content.contains(sel.anchorNode) && content.contains(sel.focusNode)) {
      const selected = String(sel.toString() || '');
      if (selected) return { text: selected, partial: true };
    }
    return { text: content.textContent || '', partial: false };
  }
  function copyHistory() {
    const payload = getCopyPayload();
    if (!payload.text) return;
    const done = () => {
      if (disposed) return;
      if (copyResetTimer != null) global.clearTimeout(copyResetTimer);
      copyBtn.textContent = '已复制';
      copyResetTimer = global.setTimeout(() => {
        copyResetTimer = null;
        if (!disposed) copyBtn.textContent = '复制';
      }, 1600);
      global._showToast?.(payload.partial ? '已复制选中历史' : '已复制历史内容', 2000);
    };
    if (typeof global._copyToClipboard === 'function') {
      global._copyToClipboard(payload.text);
      done();
      return;
    }
    if (global.navigator?.clipboard?.writeText) {
      Promise.resolve(global.navigator.clipboard.writeText(payload.text)).then(done, () => {
        if (!disposed) global._showToast?.('复制失败', 2000);
      });
    }
  }
  function close() {
    if (disposed) return;
    disposed = true; controller?.abort();
    if (copyResetTimer != null) { global.clearTimeout(copyResetTimer); copyResetTimer = null; }
    if (dialog.open) dialog.close();
    dialog.remove();
    if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
    onClose();
  }
  function load(before) {
    if (disposed) return Promise.resolve();
    if (request) return request;
    const query = new URLSearchParams({ instanceId: target.instanceId, sessionId: target.sessionId, windowId: target.windowId, limit: '500' });
    if (before != null) query.set('before', String(before));
    const url = global.Api.nodeUrl(target.serverId, '/api/workbench/panes/' + encodeURIComponent(target.paneId) + '/history') + '?' + query;
    controller = new global.AbortController();
    dialog.setAttribute('aria-busy', 'true'); earlier.disabled = refresh.disabled = true; status.textContent = '正在读取历史…';
    request = global.Api.get(url, { signal: controller.signal }).then((result) => {
      if (disposed) return;
      if (['instanceId', 'sessionId', 'windowId', 'paneId'].some((key) => result[key] !== target[key])
        || !Array.isArray(result.lines) || result.lines.length > 500 || result.lines.some((line) => typeof line !== 'string')
        || !Number.isSafeInteger(result.total) || !Number.isSafeInteger(result.before) || result.before < 0 || result.total < result.before
        || !(result.nextBefore === null || Number.isSafeInteger(result.nextBefore) && result.nextBefore >= 0 && result.nextBefore < result.before)) throw new Error('历史记录的来源或分页信息无效');
      nextBefore = result.nextBefore;
      currentLines = result.lines.slice();
      baseStatusText = result.lines.length ? (result.before - result.lines.length + 1) + '–' + result.before + ' / ' + result.total + ' 行' : '暂无更多历史';
      renderFilteredContent();
      content.scrollTop = 0;
    }).catch((error) => { if (!disposed) status.textContent = '读取失败：' + error.message; }).finally(() => {
      request = null;
      if (!disposed) { dialog.setAttribute('aria-busy', 'false'); earlier.disabled = nextBefore == null; refresh.disabled = false; }
    });
    return request;
  }
  const api = { dialog, target, close, copy: copyHistory, refresh: () => load(), loadEarlier: () => nextBefore == null ? Promise.resolve() : load(nextBefore) };
  closeButton.addEventListener('click', close);
  copyBtn.addEventListener('click', copyHistory);
  searchInput.addEventListener('input', renderFilteredContent);
  searchInput.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && searchInput.value) {
      event.preventDefault();
      event.stopPropagation();
      searchInput.value = '';
      renderFilteredContent();
    }
  });
  earlier.addEventListener('click', api.loadEarlier); refresh.addEventListener('click', api.refresh);
  dialog.addEventListener('click', (event) => { if (event.target === dialog) close(); });
  dialog.addEventListener('keydown', (event) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); } });
  dialog.addEventListener('cancel', (event) => { event.preventDefault(); close(); }); dialog.addEventListener('close', close);
  dialog.showModal();
  api.ready = load();
  return api;
}
