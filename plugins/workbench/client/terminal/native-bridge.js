import { newId } from '../model.js';

const receivers = new WeakMap();

export function nativeTerminalAvailable(global) {
  return global.__anymuxNativeTerminal === true
    && typeof global.webkit?.messageHandlers?.anymuxNativeTerminal?.postMessage === 'function';
}

export function nativeTerminalTransitionsAvailable(global) {
  return nativeTerminalAvailable(global) && global.__anymuxNativeTerminalTransitions === true;
}

// Match the small WebSocket API used by Seam. Swift owns binary output and
// sends only completed snapshot metadata and JSON control frames to the page.
export function createNativeTerminalSocket(global, url, onNativeEvent) {
  const bridge = global.webkit.messageHandlers.anymuxNativeTerminal;
  const id = newId('native');
  const post = (action, payload = {}) => bridge.postMessage({ ...payload, id, action });
  let subscriptions = receivers.get(global);
  if (!subscriptions) {
    subscriptions = new Map();
    receivers.set(global, subscriptions);
    global.__anymuxNativeTerminalEvent = (event) => subscriptions.get(event?.id)?.(event);
  }
  const socket = {
    readyState: 0,
    open() { post('open', { url }); },
    send(data) { post('send', { data }); },
    close() {
      subscriptions.delete(id);
      socket.readyState = 3;
      post('close');
    },
    native: post,
  };
  subscriptions.set(id, (event) => {
    switch (event.type) {
      case 'open':
        socket.readyState = 1;
        socket.onopen?.(event);
        break;
      case 'message':
        socket.onmessage?.(event);
        break;
      case 'close':
        socket.readyState = 3;
        socket.onclose?.(event);
        break;
      default:
        onNativeEvent(event);
    }
  });
  return socket;
}

const MODALS = '[aria-modal="true"], dialog[open], .modal-overlay, .fp-overlay:not(.fp-dock), .fp-side-maximized, .blk-dialog-overlay, .blk-picker-overlay, .seam-workplane-viewport';
const MENUS = '.seam-context-menu, .context-menu, .workspace-terminal-menu, .wb-workbench-menu[open] > .wb-command-menu, .workspace-pane-picker[open] > .workspace-pane-menu, .pane-git-popover, .rail-radar-popover:not([hidden]), .fp-menu, .fp-colfilter-pop, .notification-panel, .am-roster-popover:not([hidden]), #ms-server-popover:not([hidden]), .lp-view-popover:not([hidden]), .seam-edge-drawer.is-open, .sd-drawer.is-open:not(.is-pinned), .sd-drawer-backdrop.is-open';
const OBSTRUCTIONS = [
  MENUS, '.sd-drawer.is-open', '.blk-mode-float', '.blk-mode-max', '.blk-window-menu[open] > .blk-menu', '.fp-menu-scrim',
  '.seam-takeover-card', '.seam-takeover-chip', '.seam-chromeless-bar', '.seam-junction', '.wb-window-message', '.pane-rename-input', '.wb-history-pill',
].join(', ');

export function isNativeTerminalTransient(target) {
  return Boolean(target?.closest?.(MODALS + ', ' + MENUS));
}

function intersection(a, b) {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const width = Math.min(a.x + a.width, b.x + b.width) - x;
  const height = Math.min(a.y + a.height, b.y + b.height) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : null;
}

function visibleBox(global, node) {
  if (!node?.isConnected || node.closest('[hidden], [inert]')) return null;
  if (node._flipRestBox) {
    if (node._flipRestBox.until > Date.now()) {
      const { visibility, display } = global.getComputedStyle(node);
      if (visibility === 'hidden' || visibility === 'collapse' || display === 'none') return null;
      return node._flipRestBox.box;
    }
    delete node._flipRestBox;
  }
  const { x, y, width, height } = node.getBoundingClientRect();
  if (!(width > 0 && height > 0)) return null;
  const { visibility, display } = global.getComputedStyle(node);
  return visibility === 'hidden' || visibility === 'collapse' || display === 'none' ? null : { x, y, width, height };
}

export function readNativeTerminalGeometry(global, stage, panes, inputAllowed, { visible, dragging }) {
  const doc = global.document;
  const viewport = { width: doc.documentElement.clientWidth || global.innerWidth, height: doc.documentElement.clientHeight || global.innerHeight };
  const full = { x: 0, y: 0, ...viewport };
  const stageBox = visible && visibleBox(global, stage);
  const stageClip = stageBox && intersection(stageBox, full);
  const obscured = Boolean(stageClip && [...doc.querySelectorAll(MODALS)].some((element) => visibleBox(global, element)));
  const menuOpen = stageClip && [...doc.querySelectorAll(MENUS)].some((element) => visibleBox(global, element));
  const blocked = obscured || dragging || !stageClip || Boolean(menuOpen);
  const obstructions = stageClip && !obscured ? [...doc.querySelectorAll(OBSTRUCTIONS)]
    .map((element) => visibleBox(global, element))
    .filter((rect) => rect && intersection(rect, stageClip)) : [];
  return {
    viewport,
    blocked,
    obscured,
    panes: [...panes.values()].filter((pane) => pane.nativePlaceholder).map((pane) => {
      const box = stageClip && visibleBox(global, pane.nativePlaceholder);
      const clip = box && intersection(box, stageClip);
      const occlusions = clip ? obstructions.map((rect) => intersection(rect, clip)).filter(Boolean) : [];
      return {
        paneId: pane.paneId,
        ...(box || { x: 0, y: 0, width: 0, height: 0 }),
        visible: Boolean(clip),
        inputAllowed: inputAllowed(pane),
        ...(clip ? { clip } : {}),
        occlusions,
      };
    }),
  };
}
