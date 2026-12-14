/**
 * Zero-dependency parser for tmux `#{window_layout}` strings.
 *
 * Format: `<4hex_checksum>,<width>x<height>,<x>,<y>(,<paneNum>|{...}|[...])`
 * Can run identically in Node.js and browser clients.
 */

/** Computes tmux's 16-bit rotating checksum as a 4-char lowercase hex string. */
export function tmuxLayoutChecksum(body) {
  let csum = 0;
  for (let i = 0; i < body.length; i++) {
    csum = ((csum >> 1) + ((csum & 1) << 15) + body.charCodeAt(i)) & 0xffff;
  }
  return csum.toString(16).padStart(4, '0');
}

function readInt(text, pos, delim) {
  let end = pos;
  while (end < text.length && text.charCodeAt(end) >= 48 && text.charCodeAt(end) <= 57) end++;
  if (end === pos) return null;
  if (delim !== null && text[end] !== delim) return null;
  const value = Number(text.slice(pos, end));
  if (!Number.isSafeInteger(value)) return null;
  return { value, next: delim === null ? end : end + 1 };
}

function parseNode(text, pos) {
  const w = readInt(text, pos, 'x');
  if (!w || w.value <= 0) return null;
  const h = readInt(text, w.next, ',');
  if (!h || h.value <= 0) return null;
  const x = readInt(text, h.next, ',');
  if (!x || x.value < 0) return null;
  const y = readInt(text, x.next, null);
  if (!y || y.value < 0 || y.next >= text.length) return null;

  const marker = text[y.next];
  if (marker === ',') {
    const id = readInt(text, y.next + 1, null);
    if (!id) return null;
    return {
      node: { type: 'pane', paneId: `%${id.value}`, width: w.value, height: h.value, x: x.value, y: y.value },
      next: id.next,
    };
  }

  if (marker !== '{' && marker !== '[') return null;
  const close = marker === '{' ? '}' : ']';
  const dir = marker === '{' ? 'row' : 'col';
  const children = [];
  let cursor = y.next + 1;
  while (cursor < text.length) {
    const child = parseNode(text, cursor);
    if (!child) return null;
    children.push(child.node);
    cursor = child.next;
    if (text[cursor] === ',') { cursor++; continue; }
    if (text[cursor] === close) {
      if (children.length < 1) return null;
      return {
        node: { type: 'split', dir, width: w.value, height: h.value, x: x.value, y: y.value, children },
        next: cursor + 1,
      };
    }
    return null;
  }
  return null;
}

/**
 * Parses a tmux layout string into a typed layout tree.
 * Returns `null` if the string is malformed or fails checksum verification.
 */
export function parseTmuxLayout(layoutString) {
  if (typeof layoutString !== 'string') return null;
  const match = /^([0-9a-fA-F]{4}),(.+)$/.exec(layoutString.trim());
  if (!match) return null;
  const [, checksum, body] = match;
  if (checksum.toLowerCase() !== tmuxLayoutChecksum(body)) return null;
  const parsed = parseNode(body, 0);
  if (!parsed || parsed.next !== body.length) return null;
  return parsed.node;
}

function serializeNode(node) {
  if (!node || !Number.isInteger(node.width) || node.width <= 0 || !Number.isInteger(node.height) || node.height <= 0
    || !Number.isInteger(node.x) || node.x < 0 || !Number.isInteger(node.y) || node.y < 0) {
    return null;
  }
  const header = `${node.width}x${node.height},${node.x},${node.y}`;
  if (node.type === 'pane') {
    const rawId = String(node.paneId || '');
    const numMatch = /^%?(\d+)$/.exec(rawId);
    if (!numMatch) return null;
    return `${header},${numMatch[1]}`;
  }
  if (node.type !== 'split' || (node.dir !== 'row' && node.dir !== 'col') || !Array.isArray(node.children) || !node.children.length) {
    return null;
  }
  const open = node.dir === 'row' ? '{' : '[';
  const close = node.dir === 'row' ? '}' : ']';
  const childParts = [];
  for (const child of node.children) {
    const serialized = serializeNode(child);
    if (!serialized) return null;
    childParts.push(serialized);
  }
  return `${header}${open}${childParts.join(',')}${close}`;
}

/** Serializes a layout tree back into `<4hex_checksum>,<body>`. */
export function serializeTmuxLayout(tree) {
  const body = serializeNode(tree);
  if (!body) return null;
  return `${tmuxLayoutChecksum(body)},${body}`;
}

/** Topology signature ignoring dimensions, e.g. `row(pane(%0),col(pane(%1),pane(%2)))`. */
export function layoutTopologySignature(node) {
  if (!node) return '';
  if (node.type === 'pane') return `pane(${node.paneId || ''})`;
  if (node.type !== 'split' || !Array.isArray(node.children)) return '';
  return `${node.dir}(${node.children.map(layoutTopologySignature).join(',')})`;
}

function extractRatioNode(node) {
  if (!node || node.type === 'pane') return null;
  const children = node.children || [];
  if (!children.length) return null;
  const sizes = children.map((c) => Math.max(1, node.dir === 'row' ? c.width : c.height));
  const total = sizes.reduce((sum, n) => sum + n, 0) || 1;
  return {
    dir: node.dir,
    weights: sizes.map((n) => Math.round((n / total) * 1_000_000) / 1_000_000),
    children: children.map(extractRatioNode),
  };
}

/** Captures normalized floating-point split ratios for lossless proportional scaling. */
export function extractLayoutRatios(tree) {
  if (!tree || tree.type !== 'split') return null;
  const sig = layoutTopologySignature(tree);
  const node = extractRatioNode(tree);
  if (!sig || !node) return null;
  return { sig, node };
}

export function parseLayoutRatios(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw.trim());
    if (!parsed || typeof parsed.sig !== 'string' || !parsed.node || typeof parsed.node !== 'object') return null;
    return { sig: parsed.sig, node: parsed.node };
  } catch {
    return null;
  }
}

export function parseSavedTileLayout(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw.trim());
    if (!parsed || typeof parsed !== 'object') return null;
    if (typeof parsed.layoutString !== 'string' || !parseTmuxLayout(parsed.layoutString)) return null;
    if (!Number.isInteger(parsed.windowCols) || parsed.windowCols < 2
      || !Number.isInteger(parsed.windowRows) || parsed.windowRows < 2) return null;
    if (!Array.isArray(parsed.paneIds) || parsed.paneIds.length < 2
      || !parsed.paneIds.every((id) => typeof id === 'string' && /^%\d+$/.test(id))) return null;
    return {
      layoutString: parsed.layoutString,
      windowCols: parsed.windowCols,
      windowRows: parsed.windowRows,
      paneIds: [...parsed.paneIds],
    };
  } catch {
    return null;
  }
}

function computeMinTree(node, paneMinById) {
  if (!node) return { w: 1, h: 1, children: [] };
  if (node.type === 'pane') {
    const custom = paneMinById?.get(node.paneId);
    return {
      w: Math.max(1, Number.isInteger(custom?.w) ? custom.w : 1),
      h: Math.max(1, Number.isInteger(custom?.h) ? custom.h : 1),
      children: [],
    };
  }
  const kids = (node.children || []).map((c) => computeMinTree(c, paneMinById));
  const sep = Math.max(0, kids.length - 1);
  if (node.dir === 'row') {
    return {
      w: kids.reduce((s, c) => s + c.w, 0) + sep,
      h: Math.max(1, ...kids.map((c) => c.h)),
      children: kids,
    };
  }
  return {
    w: Math.max(1, ...kids.map((c) => c.w)),
    h: kids.reduce((s, c) => s + c.h, 0) + sep,
    children: kids,
  };
}

function apportionAxis(available, weights, mins) {
  const n = weights.length;
  const alloc = new Array(n).fill(0);
  const fixed = new Array(n).fill(false);
  let remaining = available;

  while (true) {
    let activeWeight = 0;
    for (let i = 0; i < n; i++) {
      if (!fixed[i]) activeWeight += Math.max(0, Number(weights[i]) || 0);
    }
    const unfixed = fixed.filter((f) => !f).length;
    if (unfixed === 0) break;

    let clampedAny = false;
    for (let i = 0; i < n; i++) {
      if (fixed[i]) continue;
      const w = activeWeight > 0 ? Math.max(0, Number(weights[i]) || 0) / activeWeight : 1 / unfixed;
      const exact = remaining * w;
      if (exact < mins[i]) {
        alloc[i] = mins[i];
        fixed[i] = true;
        remaining -= mins[i];
        clampedAny = true;
      }
    }
    if (!clampedAny) {
      const remainders = [];
      let used = 0;
      for (let i = 0; i < n; i++) {
        if (fixed[i]) continue;
        const w = activeWeight > 0 ? Math.max(0, Number(weights[i]) || 0) / activeWeight : 1 / unfixed;
        const exact = remaining * w;
        const base = Math.max(mins[i], Math.floor(exact));
        alloc[i] = base;
        used += base;
        remainders.push({ i, rem: exact - base });
      }
      let extra = remaining - used;
      remainders.sort((a, b) => (b.rem - a.rem) || (a.i - b.i));
      let idx = 0;
      while (extra > 0 && remainders.length > 0) {
        alloc[remainders[idx % remainders.length].i] += 1;
        extra -= 1;
        idx += 1;
      }
      break;
    }
  }
  return alloc;
}

function buildScaledNode(node, ratioNode, minTree, width, height, x, y) {
  if (node.type === 'pane') {
    return { type: 'pane', paneId: node.paneId, width, height, x, y };
  }
  const children = node.children || [];
  const k = children.length;
  const sep = Math.max(0, k - 1);
  const ratioValid = ratioNode && ratioNode.dir === node.dir && Array.isArray(ratioNode.weights) && ratioNode.weights.length === k;
  const weights = ratioValid
    ? ratioNode.weights
    : children.map((c) => Math.max(1, node.dir === 'row' ? c.width : c.height));
  const mins = minTree.children.map((m) => (node.dir === 'row' ? m.w : m.h));
  const targetMain = Math.max(1, (node.dir === 'row' ? width : height) - sep);
  const sizes = apportionAxis(targetMain, weights, mins);

  const scaledChildren = [];
  let cursorX = x;
  let cursorY = y;
  for (let i = 0; i < k; i++) {
    const cw = node.dir === 'row' ? sizes[i] : width;
    const ch = node.dir === 'col' ? sizes[i] : height;
    const childRatio = ratioValid && Array.isArray(ratioNode.children) ? ratioNode.children[i] : null;
    scaledChildren.push(buildScaledNode(children[i], childRatio, minTree.children[i], cw, ch, cursorX, cursorY));
    if (node.dir === 'row') cursorX += cw + 1;
    else cursorY += ch + 1;
  }

  return {
    type: 'split',
    dir: node.dir,
    width,
    height,
    x,
    y,
    children: scaledChildren,
  };
}

/**
 * Computes a proportionally scaled tmux layout string for `(targetCols, targetRows)`
 * while honoring per-pane minimums and preserving caller-supplied floating ratios.
 */
export function scaleTmuxLayout(tree, targetCols, targetRows, savedRatios = null, { paneMinById = null } = {}) {
  if (!tree || tree.type !== 'split') return null;
  if (!Number.isInteger(targetCols) || !Number.isInteger(targetRows) || targetCols < 2 || targetRows < 2) return null;
  const minTree = computeMinTree(tree, paneMinById);
  if (targetCols < minTree.w || targetRows < minTree.h) return null;
  const sig = layoutTopologySignature(tree);
  const ratioRoot = (savedRatios && savedRatios.sig === sig && savedRatios.node)
    ? savedRatios.node
    : extractRatioNode(tree);
  const scaled = buildScaledNode(tree, ratioRoot, minTree, targetCols, targetRows, 0, 0);
  return serializeTmuxLayout(scaled);
}

/** Collects leaf pane IDs in left-to-right DFS order (matching tmux `layout_assign` pane order). */
export function collectTreeLeafPaneIds(node, out = []) {
  if (!node) return out;
  if (node.type === 'pane') {
    if (node.paneId) out.push(node.paneId);
    return out;
  }
  for (const child of node.children || []) collectTreeLeafPaneIds(child, out);
  return out;
}

function normalizeWeights(values) {
  const clean = values.map((v) => Math.max(0, Number(v) || 0));
  const total = clean.reduce((sum, n) => sum + n, 0) || 1;
  return clean.map((n) => Math.round((n / total) * 1_000_000) / 1_000_000);
}

/**
 * Applies one or more divider adjustments at exact split-tree paths and recomputes
 * the full tmux layout string and updated split-ratio intent tree.
 */
export function applySplitResizes(tree, adjustments, { paneMinById = null, savedRatios = null } = {}) {
  if (!tree || tree.type !== 'split') return null;
  if (!Array.isArray(adjustments) || adjustments.length < 1 || adjustments.length > 8) return null;

  const adjByPath = new Map();
  const seen = new Set();
  for (const item of adjustments) {
    if (!item || typeof item !== 'object') return null;
    const { path, index, dir, delta } = item;
    if (!Array.isArray(path) || path.length > 16) return null;
    if (!Number.isInteger(index) || index < 0) return null;
    if (dir !== 'row' && dir !== 'col') return null;
    if (!Number.isInteger(delta) || delta === 0 || !Number.isSafeInteger(delta)) return null;

    let cursor = tree;
    for (const seg of path) {
      if (!Number.isInteger(seg) || seg < 0 || cursor?.type !== 'split' || !Array.isArray(cursor.children) || seg >= cursor.children.length) {
        return null;
      }
      cursor = cursor.children[seg];
    }
    if (!cursor || cursor.type !== 'split' || cursor.dir !== dir || !Array.isArray(cursor.children) || index >= cursor.children.length - 1) {
      return null;
    }

    const pathKey = path.join('.');
    const dedupeKey = `${pathKey}:${index}`;
    if (seen.has(dedupeKey)) return null;
    seen.add(dedupeKey);

    let list = adjByPath.get(pathKey);
    if (!list) {
      list = [];
      adjByPath.set(pathKey, list);
    }
    list.push({ index, delta });
  }

  const origLayout = serializeTmuxLayout(tree);
  if (!origLayout) return null;

  const minTree = computeMinTree(tree, paneMinById);
  const sig = layoutTopologySignature(tree);
  const ratioRoot = (savedRatios && savedRatios.sig === sig && savedRatios.node)
    ? savedRatios.node
    : extractRatioNode(tree);

  const rebuild = (node, ratioNode, mTree, width, height, x, y, pathKey) => {
    if (node.type === 'pane') {
      return {
        node: { type: 'pane', paneId: node.paneId, width, height, x, y },
        ratio: null,
      };
    }
    const children = node.children || [];
    const k = children.length;
    const isRow = node.dir === 'row';
    const sep = Math.max(0, k - 1);
    const origMain = Math.max(1, (isRow ? node.width : node.height) - sep);
    const targetMain = Math.max(1, (isRow ? width : height) - sep);
    const mins = mTree.children.map((m) => (isRow ? m.w : m.h));
    const ratioValid = Boolean(
      ratioNode
      && ratioNode.dir === node.dir
      && Array.isArray(ratioNode.weights)
      && ratioNode.weights.length === k,
    );
    const currentSizes = children.map((c) => Math.max(1, isRow ? c.width : c.height));
    const directAdjustments = adjByPath.get(pathKey);

    let sizes;
    let nextWeights;
    if (directAdjustments?.length) {
      sizes = [...currentSizes];
      for (const { index, delta } of directAdjustments) {
        const minD = Math.min(0, mins[index] - sizes[index]);
        const maxD = Math.max(0, sizes[index + 1] - mins[index + 1]);
        const clamped = Math.max(minD, Math.min(maxD, delta));
        sizes[index] += clamped;
        sizes[index + 1] -= clamped;
      }
      if (targetMain !== origMain) {
        sizes = apportionAxis(targetMain, sizes, mins);
      }
      nextWeights = normalizeWeights(sizes);
    } else if (targetMain === origMain) {
      sizes = [...currentSizes];
      nextWeights = ratioValid ? [...ratioNode.weights] : normalizeWeights(sizes);
    } else {
      sizes = apportionAxis(targetMain, ratioValid ? ratioNode.weights : currentSizes, mins);
      nextWeights = ratioValid ? [...ratioNode.weights] : normalizeWeights(currentSizes);
    }

    const scaledChildren = [];
    const ratioChildren = [];
    let cursorX = x;
    let cursorY = y;
    for (let i = 0; i < k; i++) {
      const cw = isRow ? sizes[i] : width;
      const ch = isRow ? height : sizes[i];
      const childRatio = ratioValid && Array.isArray(ratioNode.children) ? ratioNode.children[i] : null;
      const childPathKey = pathKey ? `${pathKey}.${i}` : String(i);
      const built = rebuild(children[i], childRatio, mTree.children[i], cw, ch, cursorX, cursorY, childPathKey);
      scaledChildren.push(built.node);
      ratioChildren.push(built.ratio);
      if (isRow) cursorX += cw + 1;
      else cursorY += ch + 1;
    }

    return {
      node: {
        type: 'split',
        dir: node.dir,
        width,
        height,
        x,
        y,
        children: scaledChildren,
      },
      ratio: {
        dir: node.dir,
        weights: nextWeights,
        children: ratioChildren,
      },
    };
  };

  const result = rebuild(tree, ratioRoot, minTree, tree.width, tree.height, tree.x ?? 0, tree.y ?? 0, '');
  const nextLayout = serializeTmuxLayout(result.node);
  if (!nextLayout) return null;
  return {
    layoutString: nextLayout,
    tree: result.node,
    layoutIntent: { sig, node: result.ratio },
    changed: nextLayout !== origLayout,
  };
}

/**
 * Builds a valid tmux layout string sizing every staged pane to its exact CSS
 * `(cols, rows)` while keeping all window panes in tmux's sequential index order.
 */
export function buildStageTmuxLayout(panes, targets, { borderTop = 0, borderBottom = 0, maxDimension = 2000, allowSingle = false } = {}) {
  const minTargets = allowSingle ? 1 : 2;
  if (!Array.isArray(panes) || panes.length < 2 || !Array.isArray(targets) || targets.length < minTargets) return null;
  const maxDim = Math.max(20, Math.min(2000, Math.floor(maxDimension || 2000)));
  const topInset = Number.isInteger(borderTop) && borderTop > 0 ? borderTop : 0;
  const botInset = Number.isInteger(borderBottom) && borderBottom > 0 ? borderBottom : 0;

  const targetById = new Map();
  for (const item of targets) {
    if (!item || typeof item.paneId !== 'string') continue;
    if (!panes.some((p) => p.id === item.paneId)) continue;
    const cols = Math.max(2, Math.min(maxDim, Math.round(Number(item.cols) || 2)));
    const rows = Math.max(2, Math.min(maxDim, Math.round(Number(item.rows) || 2)));
    targetById.set(item.paneId, { paneId: item.paneId, cols, rows });
  }
  if (targetById.size < minTargets) return null;

  const orderedTargets = [];
  for (const pane of panes) {
    const t = targetById.get(pane.id);
    if (t) orderedTargets.push(t);
  }
  const stagedCount = orderedTargets.length;
  const bgCount = panes.length - stagedCount;
  const cellHeight = (rows, atTop, atBottom) => rows + (atTop ? topInset : 0) + (atBottom ? botInset : 0);

  const uniformRows = orderedTargets.every((t) => t.rows === orderedTargets[0].rows);
  const uniformCols = orderedTargets.every((t) => t.cols === orderedTargets[0].cols);

  const finalizeTree = (rootNode) => {
    const leafIds = collectTreeLeafPaneIds(rootNode);
    if (leafIds.length !== panes.length || leafIds.some((id, idx) => id !== panes[idx].id)) return null;
    if (rootNode.width > maxDim || rootNode.height > maxDim || rootNode.width < 2 || rootNode.height < 2) return null;
    const layoutString = serializeTmuxLayout(rootNode);
    if (!layoutString) return null;
    return {
      layoutString,
      tree: rootNode,
      windowCols: rootNode.width,
      windowRows: rootNode.height,
    };
  };

  // Case 1: Uniform height -> single horizontal row across all window panes.
  if (uniformRows) {
    const stagedColsSum = orderedTargets.reduce((sum, t) => sum + t.cols, 0);
    const maxColsNeeded = stagedColsSum + (panes.length - 1);
    const availBg = maxDim - maxColsNeeded;
    const minBgW = 2;
    if (bgCount === 0 || availBg >= bgCount * minBgW) {
      const bgW = bgCount > 0 ? Math.max(minBgW, Math.min(80, Math.floor(availBg / bgCount))) : 0;
      const maxStagedRows = Math.max(...orderedTargets.map((t) => t.rows));
      const winH = Math.min(maxDim, cellHeight(maxStagedRows, true, true));
      let x = 0;
      const children = panes.map((pane) => {
        const t = targetById.get(pane.id);
        const w = t ? t.cols : bgW;
        const leaf = { type: 'pane', paneId: pane.id, width: w, height: winH, x, y: 0 };
        x += w + 1;
        return leaf;
      });
      const winW = Math.max(2, x - 1);
      const result = finalizeTree({ type: 'split', dir: 'row', width: winW, height: winH, x: 0, y: 0, children });
      if (result) return result;
    }
  }

  // Case 2: Uniform width -> single vertical column across all window panes.
  if (uniformCols) {
    const winW = Math.max(...orderedTargets.map((t) => t.cols));
    const minBgH = 2;
    const heights = panes.map((pane, idx) => {
      const atTop = idx === 0;
      const atBottom = idx === panes.length - 1;
      const t = targetById.get(pane.id);
      if (t) return cellHeight(t.rows, atTop, atBottom);
      return cellHeight(minBgH, atTop, atBottom);
    });
    const totalNeeded = heights.reduce((a, b) => a + b, 0) + (panes.length - 1);
    if (totalNeeded <= maxDim) {
      const extraBg = bgCount > 0 ? Math.min(20, Math.floor((maxDim - totalNeeded) / bgCount)) : 0;
      let y = 0;
      const children = panes.map((pane, idx) => {
        const t = targetById.get(pane.id);
        const h = heights[idx] + (t ? 0 : extraBg);
        const leaf = { type: 'pane', paneId: pane.id, width: winW, height: h, x: 0, y };
        y += h + 1;
        return leaf;
      });
      const winH = Math.max(2, y - 1);
      const result = finalizeTree({ type: 'split', dir: 'col', width: winW, height: winH, x: 0, y: 0, children });
      if (result) return result;
    }
  }

  // Case 3: Mixed 2D split -> row of columns, greedily packing adjacent shorter panes or adjacent bg fillers.
  const winH = Math.min(maxDim, Math.max(...orderedTargets.map((t) => cellHeight(t.rows, true, true))));
  const minBgCellH = 2 + topInset;
  const colsSpec = [];
  let idx = 0;
  while (idx < panes.length) {
    const curPane = panes[idx];
    const curTarget = targetById.get(curPane.id);
    if (!curTarget) {
      // If a standalone bg pane sits immediately before a short staged pane, check pairing it as top filler!
      const nextTarget = idx + 1 < panes.length ? targetById.get(panes[idx + 1].id) : null;
      const nextShort = nextTarget && cellHeight(nextTarget.rows, false, true) + 1 + minBgCellH <= winH;
      if (nextShort) {
        const nextPane = panes[idx + 1];
        const nextH = cellHeight(nextTarget.rows, false, true);
        const fillerH = winH - nextH - 1;
        colsSpec.push({
          width: nextTarget.cols,
          stack: [
            { paneId: curPane.id, height: fillerH },
            { paneId: nextPane.id, height: nextH },
          ],
        });
        idx += 2;
        continue;
      }
      // Otherwise pack consecutive bg panes into one vertical column (bounded so >= 2 lines per bg pane).
      const bgIds = [];
      const maxPerCol = Math.max(1, Math.floor((winH + 1) / (minBgCellH + 1)));
      while (idx < panes.length && !targetById.has(panes[idx].id) && bgIds.length < maxPerCol) {
        const upcoming = idx + 1 < panes.length ? targetById.get(panes[idx + 1].id) : null;
        if (bgIds.length > 0 && upcoming && cellHeight(upcoming.rows, false, true) + 1 + minBgCellH <= winH) {
          break;
        }
        bgIds.push(panes[idx].id);
        idx += 1;
      }
      colsSpec.push({ isBg: true, bgIds });
      continue;
    }

    const fullH = cellHeight(curTarget.rows, true, true);
    if (fullH >= winH - 2) {
      colsSpec.push({ width: curTarget.cols, stack: [{ paneId: curPane.id, height: winH }] });
      idx += 1;
      continue;
    }

    // Short staged pane: greedily collect consecutive compatible short staged panes or trailing bg filler.
    const group = [{ paneId: curPane.id, target: curTarget }];
    let look = idx + 1;
    while (look < panes.length) {
      const candPane = panes[look];
      const candTarget = targetById.get(candPane.id);
      if (candTarget) {
        if (Math.abs(candTarget.cols - curTarget.cols) > 2) break;
        const candidateStack = [...group, { paneId: candPane.id, target: candTarget }];
        const reqH = candidateStack.reduce((sum, item, sIdx) => {
          const h = cellHeight(item.target.rows, sIdx === 0, sIdx === candidateStack.length - 1);
          return sum + h + (sIdx > 0 ? 1 : 0);
        }, 0);
        if (reqH > winH) break;
        group.push({ paneId: candPane.id, target: candTarget });
        look += 1;
      } else {
        break;
      }
    }
    const baseStackH = group.reduce((sum, item, sIdx) => {
      const h = cellHeight(item.target.rows, sIdx === 0, sIdx === group.length - 1);
      return sum + h + (sIdx > 0 ? 1 : 0);
    }, 0);
    let slack = winH - baseStackH;
    const stack = group.map((item, sIdx) => ({
      paneId: item.paneId,
      height: cellHeight(item.target.rows, sIdx === 0, sIdx === group.length - 1 && slack < 3),
    }));
    // Absorb trailing bg pane(s) if stack doesn't reach winH
    if (slack >= 3 && look < panes.length && !targetById.has(panes[look].id)) {
      stack[stack.length - 1].height = cellHeight(group[group.length - 1].target.rows, group.length === 1, false);
      const afterLast = winH - stack.reduce((s, x, xi) => s + x.height + (xi > 0 ? 1 : 0), 0) - 1;
      if (afterLast >= 2) {
        stack.push({ paneId: panes[look].id, height: afterLast });
        look += 1;
        slack = 0;
      }
    }
    // If any positive slack remains without filler, distribute onto stack items so column sums to winH
    let curSum = stack.reduce((s, x, xi) => s + x.height + (xi > 0 ? 1 : 0), 0);
    if (curSum !== winH) {
      stack[stack.length - 1].height = Math.max(2, stack[stack.length - 1].height + (winH - curSum));
    }
    const colW = Math.max(...group.map((g) => g.target.cols));
    colsSpec.push({ width: colW, stack });
    idx = look;
  }

  const fixedW = colsSpec.reduce((s, c) => s + (c.isBg ? 0 : c.width), 0) + Math.max(0, colsSpec.length - 1);
  const bgColsCount = colsSpec.filter((c) => c.isBg).length;
  const bgColW = bgColsCount > 0 ? Math.max(2, Math.min(80, Math.floor((maxDim - fixedW) / bgColsCount))) : 0;
  let x = 0;
  const rootChildren = colsSpec.map((col) => {
    const w = col.isBg ? bgColW : col.width;
    if (col.isBg) {
      const k = col.bgIds.length;
      if (k === 1) {
        const leaf = { type: 'pane', paneId: col.bgIds[0], width: w, height: winH, x, y: 0 };
        x += w + 1;
        return leaf;
      }
      const each = apportionAxis(winH - (k - 1), col.bgIds.map(() => 1), col.bgIds.map(() => 2));
      let y = 0;
      const children = col.bgIds.map((paneId, bIdx) => {
        const ch = each[bIdx];
        const leaf = { type: 'pane', paneId, width: w, height: ch, x, y };
        y += ch + 1;
        return leaf;
      });
      x += w + 1;
      return { type: 'split', dir: 'col', width: w, height: winH, x: leafX(x, w), y: 0, children };
    }
    if (col.stack.length === 1) {
      const leaf = { type: 'pane', paneId: col.stack[0].paneId, width: w, height: winH, x, y: 0 };
      x += w + 1;
      return leaf;
    }
    let y = 0;
    const colX = x;
    const children = col.stack.map((item) => {
      const leaf = { type: 'pane', paneId: item.paneId, width: w, height: item.height, x: colX, y };
      y += item.height + 1;
      return leaf;
    });
    x += w + 1;
    return { type: 'split', dir: 'col', width: w, height: winH, x: colX, y: 0, children };
  });

  function leafX(nextX, width) {
    return nextX - width - 1;
  }

  const winW = Math.max(2, x - 1);
  if (rootChildren.length === 1) return finalizeTree(rootChildren[0]);
  return finalizeTree({ type: 'split', dir: 'row', width: winW, height: winH, x: 0, y: 0, children: rootChildren });
}
