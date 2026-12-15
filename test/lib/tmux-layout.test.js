import { describe, it, expect } from 'vitest';
import {
  applySplitResizes,
  buildStageTmuxLayout,
  collectTreeLeafPaneIds,
  extractLayoutRatios,
  layoutTopologySignature,
  parseLayoutRatios,
  parseSavedTileLayout,
  parseTmuxLayout,
  scaleTmuxLayout,
  serializeTmuxLayout,
  tmuxLayoutChecksum,
} from '../../lib/terminal/tmux-layout.js';

const withChecksum = (body) => `${tmuxLayoutChecksum(body)},${body}`;

describe('tmux layout parser', () => {
  it('parses a single-pane layout with verified checksum', () => {
    const tree = parseTmuxLayout(withChecksum('160x48,0,0,5'));
    expect(tree).toEqual({ type: 'pane', paneId: '%5', width: 160, height: 48, x: 0, y: 0 });
  });

  it('parses binary and N-ary row and column splits', () => {
    const threeCols = withChecksum('160x48,0,0{53x48,0,0,1,53x48,54,0,2,52x48,108,0,3}');
    expect(parseTmuxLayout(threeCols)).toEqual({
      type: 'split',
      dir: 'row',
      width: 160,
      height: 48,
      x: 0,
      y: 0,
      children: [
        { type: 'pane', paneId: '%1', width: 53, height: 48, x: 0, y: 0 },
        { type: 'pane', paneId: '%2', width: 53, height: 48, x: 54, y: 0 },
        { type: 'pane', paneId: '%3', width: 52, height: 48, x: 108, y: 0 },
      ],
    });

    const fourRows = withChecksum('80x40,0,0[80x9,0,0,0,80x9,0,10,1,80x9,0,20,2,80x10,0,30,3]');
    const parsedRows = parseTmuxLayout(fourRows);
    expect(parsedRows?.dir).toBe('col');
    expect(parsedRows?.children.map((c) => c.paneId)).toEqual(['%0', '%1', '%2', '%3']);
  });

  it('parses deeply nested mixed row/col layouts', () => {
    const nested = withChecksum('160x48,0,0{80x48,0,0,5,79x48,81,0[79x28,81,0,6,79x19,81,29{39x19,81,29,7,39x19,121,29,8}]}');
    const tree = parseTmuxLayout(nested);
    expect(tree).toMatchObject({
      type: 'split',
      dir: 'row',
      children: [
        { type: 'pane', paneId: '%5', width: 80, height: 48 },
        {
          type: 'split',
          dir: 'col',
          x: 81,
          children: [
            { type: 'pane', paneId: '%6', width: 79, height: 28 },
            {
              type: 'split',
              dir: 'row',
              y: 29,
              children: [
                { type: 'pane', paneId: '%7', width: 39, height: 19 },
                { type: 'pane', paneId: '%8', width: 39, height: 19 },
              ],
            },
          ],
        },
      ],
    });
  });

  it('matches known real tmux layout checksum and returns null for malformed inputs', () => {
    // Known valid tmux layout: checksum(80x24,0,0,0) computed directly by tmux
    const body = '80x24,0,0,0';
    const valid = withChecksum(body);
    expect(parseTmuxLayout(valid)).toEqual({ type: 'pane', paneId: '%0', width: 80, height: 24, x: 0, y: 0 });
    expect(parseTmuxLayout(null)).toBeNull();
    expect(parseTmuxLayout('')).toBeNull();
    expect(parseTmuxLayout('zzzz,80x24,0,0,0')).toBeNull();
    expect(parseTmuxLayout('0000,80x24,0,0,0')).toBeNull(); // bad checksum (unless body hashes to 0000)
    expect(parseTmuxLayout(withChecksum('0x24,0,0,0'))).toBeNull();
    expect(parseTmuxLayout(withChecksum('80x24,0,0{40x24,0,0,1'))).toBeNull();
    expect(parseTmuxLayout(withChecksum('80x24,0,0{40x24,0,0,1}extra'))).toBeNull();
  });

  it('round-trips serialized layouts and scales asymmetrically split trees proportionally across shrink and expand', () => {
    const src = withChecksum('121x40,0,0{30x40,0,0,1,90x40,31,0,2}');
    const tree = parseTmuxLayout(src);
    expect(serializeTmuxLayout(tree)).toBe(src);
    expect(layoutTopologySignature(tree)).toBe('row(pane(%1),pane(%2))');

    const intent = extractLayoutRatios(tree);
    expect(parseLayoutRatios(JSON.stringify(intent))).toEqual(intent);

    // Shrink 121 -> 81 cols: separator=1, 80 usable cols in 1:3 => 20:60 (NOT 10:70 equal subtraction)
    const shrunkStr = scaleTmuxLayout(tree, 81, 30, intent);
    const shrunk = parseTmuxLayout(shrunkStr);
    expect(shrunk.children.map((c) => [c.paneId, c.width, c.height, c.x])).toEqual([
      ['%1', 20, 30, 0],
      ['%2', 60, 30, 21],
    ]);

    // Extreme shrink where pane %1 (5% weight of 9 => clamped to 1 col), then re-expand to 201 cols:
    // passing original `intent` recovers exact 1:3 (50:150) rather than drifting!
    const extremeTinyStr = withChecksum('100x40,0,0{5x40,0,0,1,94x40,6,0,2}');
    const tinyIntent = extractLayoutRatios(parseTmuxLayout(extremeTinyStr));
    const clampedStr = scaleTmuxLayout(parseTmuxLayout(extremeTinyStr), 11, 20, tinyIntent);
    const clamped = parseTmuxLayout(clampedStr);
    expect(clamped.children[0].width).toBe(1);
    expect(clamped.children[1].width).toBe(9);

    const restoredStr = scaleTmuxLayout(clamped, 100, 40, tinyIntent);
    const restored = parseTmuxLayout(restoredStr);
    expect(restored.children.map((c) => c.width)).toEqual([5, 94]);
  });

  it('scales nested mixed splits proportionally and honors pane-border minimums', () => {
    const nested = parseTmuxLayout(withChecksum('160x48,0,0{40x48,0,0,5,119x48,41,0[119x12,41,0,6,119x35,41,13{59x35,41,13,7,59x35,101,13,8}]}'));
    const intent = extractLayoutRatios(nested);
    const scaled = parseTmuxLayout(scaleTmuxLayout(nested, 80, 24, intent, {
      paneMinById: new Map([['%6', { w: 1, h: 2 }]]),
    }));
    expect(scaled.width).toBe(80);
    expect(scaled.height).toBe(24);
    expect(scaled.children[0].width).toBe(20);
    expect(scaled.children[1].width).toBe(59);
    expect(scaled.children[1].children[0].height).toBeGreaterThanOrEqual(5);
    expect(scaled.children[1].children[1].children.map((c) => c.width)).toEqual([29, 29]);
  });

  it('collects DFS leaf pane IDs and applies exact split resizes across nested 6-pane, 8-pane, and 3-column trees', () => {
    // Exact 6-pane @0 layout: row(col(row(%1,%81),row(%67,%75)),col(%45,%72))
    const sixPaneStr = withChecksum(
      '237x84,0,0{121x84,0,0[121x42,0,0{60x42,0,0,1,60x42,61,0,81},121x41,0,43{50x41,0,43,67,70x41,51,43,75}],115x84,122,0[115x42,122,0,45,115x41,122,43,72]}',
    );
    const sixTree = parseTmuxLayout(sixPaneStr);
    expect(collectTreeLeafPaneIds(sixTree)).toEqual(['%1', '%81', '%67', '%75', '%45', '%72']);

    // 1. Drag outer vertical divider V_OUTER +10 cols: COL_LEFT 121->131, COL_RIGHT 115->105
    const vOuterRes = applySplitResizes(sixTree, [{ path: [], index: 0, dir: 'row', delta: 10 }]);
    expect(vOuterRes?.changed).toBe(true);
    const vOuterTree = vOuterRes.tree;
    expect(vOuterTree.children[0].width).toBe(131);
    expect(vOuterTree.children[1].width).toBe(105);
    expect(vOuterTree.children[1].x).toBe(132);
    expect(vOuterTree.children[0].children[0].children.map((c) => c.width)).toEqual([65, 65]);
    expect(vOuterTree.children[0].children[1].children.map((c) => c.width)).toEqual([54, 76]);

    // 2. Cross-junction 3-adjustment simultaneous resize aligns H_LEFT and H_RIGHT while shifting V_OUTER
    const crossRes = applySplitResizes(sixTree, [
      { path: [], index: 0, dir: 'row', delta: 10 },
      { path: [0], index: 0, dir: 'col', delta: -5 },
      { path: [1], index: 0, dir: 'col', delta: -5 },
    ]);
    expect(crossRes?.changed).toBe(true);
    expect(crossRes.tree.children[0].width).toBe(131);
    expect(crossRes.tree.children[1].width).toBe(105);
    expect(crossRes.tree.children[0].children.map((c) => c.height)).toEqual([37, 46]);
    expect(crossRes.tree.children[1].children.map((c) => c.height)).toEqual([37, 46]);

    // 3. 8-pane nested-both-sides layout: dragging V_OUTER scales both left and right nested splits
    const eightPaneStr = withChecksum(
      '161x41,0,0{80x41,0,0[80x20,0,0{40x20,0,0,1,39x20,41,0,2},80x20,0,21{20x20,0,21,3,59x20,21,21,4}],80x41,81,0[80x20,81,0{40x20,81,0,5,39x20,122,0,6},80x20,81,21{60x20,81,21,7,19x20,142,21,8}]}',
    );
    const eightRes = applySplitResizes(parseTmuxLayout(eightPaneStr), [{ path: [], index: 0, dir: 'row', delta: 20 }]);
    expect(eightRes.tree.children[0].width).toBe(100);
    expect(eightRes.tree.children[1].width).toBe(60);
    expect(eightRes.tree.children[0].children[1].children[0].width).toBe(25);
    expect(eightRes.tree.children[1].children[0].children[0].width).toBe(30);

    // 4. 3-column split dragging middle divider leaves 1st sibling untouched
    const threeCol = parseTmuxLayout(withChecksum('122x30,0,0{40x30,0,0,1,40x30,41,0,2,40x30,82,0,3}'));
    const midRes = applySplitResizes(threeCol, [{ path: [], index: 1, dir: 'row', delta: 5 }]);
    expect(midRes.tree.children.map((c) => c.width)).toEqual([40, 45, 35]);

    // 5. Shrink composite branch to near-min then expand back preserves inner ratios via layoutIntent
    const intentBefore = extractLayoutRatios(sixTree);
    const shrunk = applySplitResizes(sixTree, [{ path: [], index: 0, dir: 'row', delta: -116 }], { savedRatios: intentBefore });
    expect(shrunk.tree.children[0].width).toBe(5); // 2+1+2
    const restored = applySplitResizes(shrunk.tree, [{ path: [], index: 0, dir: 'row', delta: 116 }], { savedRatios: shrunk.layoutIntent });
    expect(restored.tree.children[0].width).toBe(121);
    expect(restored.tree.children[0].children[1].children.map((c) => c.width)).toEqual([50, 70]);

    // 6. Honors paneMinById (pane-border-status top) and rejects invalid adjustments
    const paneMinById = new Map(['%1', '%81', '%67', '%75', '%45', '%72'].map((id) => [id, { w: 2, h: 3 }]));
    const clampedTop = applySplitResizes(sixTree, [{ path: [0], index: 0, dir: 'col', delta: -999 }], { paneMinById });
    expect(clampedTop.tree.children[0].children[0].height).toBe(3);

    expect(applySplitResizes(sixTree, [])).toBeNull();
    expect(applySplitResizes(sixTree, [{ path: [9], index: 0, dir: 'row', delta: 5 }])).toBeNull();
    expect(applySplitResizes(sixTree, [{ path: [], index: 0, dir: 'col', delta: 5 }])).toBeNull();
    expect(applySplitResizes(sixTree, [
      { path: [], index: 0, dir: 'row', delta: 5 },
      { path: [], index: 0, dir: 'row', delta: -5 },
    ])).toBeNull();
  });

  it('builds exact-size stage tmux layouts across horizontal, vertical, and mixed 2D topologies with border insets', () => {
    const panes = ['%1', '%81', '%67', '%75', '%45', '%72'].map((id, index) => ({ id, index }));

    // 1. Horizontal side-by-side split on non-contiguous panes %1 and %72 with pane-border-status top
    const horiz = buildStageTmuxLayout(panes, [
      { paneId: '%1', cols: 68, rows: 58 },
      { paneId: '%72', cols: 70, rows: 58 },
    ], { borderTop: 1, borderBottom: 0, maxDimension: 2000 });
    expect(horiz).not.toBeNull();
    expect(horiz.windowRows).toBe(59);
    expect(collectTreeLeafPaneIds(horiz.tree)).toEqual(panes.map(p => p.id));
    expect(parseTmuxLayout(horiz.layoutString)).not.toBeNull();
    const hLeaves = Object.fromEntries(horiz.tree.children.map(c => [c.paneId, c]));
    expect(hLeaves['%1']).toMatchObject({ width: 68, height: 59 });
    expect(hLeaves['%72']).toMatchObject({ width: 70, height: 59 });
    expect(hLeaves['%81'].width).toBeGreaterThanOrEqual(20);

    // 2. Vertical stacked split on non-contiguous %81 and %45 with borderTop=1
    const vert = buildStageTmuxLayout(panes, [
      { paneId: '%81', cols: 136, rows: 28 },
      { paneId: '%45', cols: 136, rows: 29 },
    ], { borderTop: 1, borderBottom: 0, maxDimension: 2000 });
    expect(vert).not.toBeNull();
    expect(vert.windowCols).toBe(136);
    expect(collectTreeLeafPaneIds(vert.tree)).toEqual(panes.map(p => p.id));
    const vLeaves = Object.fromEntries(vert.tree.children.map(c => [c.paneId, c]));
    expect(vLeaves['%81']).toMatchObject({ width: 136, height: 28 }); // non-top interior row shares separator above it
    expect(vLeaves['%45']).toMatchObject({ width: 136, height: 29 });

    // 3. Mixed 2D split: full-height %1 + adjacent stacked %67/%75
    const mixed = buildStageTmuxLayout(panes, [
      { paneId: '%1', cols: 72, rows: 58 },
      { paneId: '%67', cols: 64, rows: 28 },
      { paneId: '%75', cols: 64, rows: 29 },
    ], { borderTop: 1, borderBottom: 0, maxDimension: 2000 });
    expect(mixed).not.toBeNull();
    expect(mixed.windowRows).toBe(59);
    expect(mixed.windowCols).toBeLessThanOrEqual(2000);
    expect(collectTreeLeafPaneIds(mixed.tree)).toEqual(panes.map(p => p.id));
    expect(parseTmuxLayout(mixed.layoutString)).not.toBeNull();

    // 4. Rejects single pane by default, accepts single pane with allowSingle: true, and rejects overflow
    expect(buildStageTmuxLayout(panes, [{ paneId: '%1', cols: 68, rows: 58 }])).toBeNull();
    const single = buildStageTmuxLayout(panes, [{ paneId: '%1', cols: 68, rows: 58 }], { allowSingle: true, maxDimension: 2000 });
    expect(single).not.toBeNull();
    expect(collectTreeLeafPaneIds(single.tree)).toEqual(panes.map(p => p.id));
    expect(buildStageTmuxLayout(panes.slice(0, 2), [
      { paneId: '%1', cols: 1200, rows: 1200 },
      { paneId: '%81', cols: 1201, rows: 1201 },
    ], { maxDimension: 2000 })).toBeNull();

    // 5. Multi-client synthesis on 9-pane window: Desktop Cockpit (%1: 180x70) + Mobile (%81: 46x32)
    const ninePanes = Array.from({ length: 9 }, (_, i) => ({
      id: `%${100 + i}`,
      width: i === 0 ? 74 : 5,
      height: 18,
    }));
    const multi = buildStageTmuxLayout(ninePanes, [
      { paneId: '%100', cols: 180, rows: 70 },
      { paneId: '%105', cols: 46, rows: 32 },
    ], { maxDimension: 2000 });
    expect(multi).not.toBeNull();
    expect(collectTreeLeafPaneIds(multi.tree)).toEqual(ninePanes.map(p => p.id));
    const multiLeaves = {};
    const walkLeaves = (node) => {
      if (node.type === 'pane') multiLeaves[node.paneId] = node;
      else node.children?.forEach(walkLeaves);
    };
    walkLeaves(multi.tree);
    expect(multiLeaves['%100'].width).toBe(180);
    expect(multiLeaves['%105'].width).toBe(46);
    expect(parseTmuxLayout(multi.layoutString)).not.toBeNull();
  });

  it('parses and validates persisted @anymux_saved_tile_layout JSON', () => {
    const layoutString = withChecksum('120x40,0,0{60x40,0,0,1,59x40,61,0,2}');
    const valid = JSON.stringify({
      layoutString,
      windowCols: 120,
      windowRows: 40,
      paneIds: ['%1', '%2'],
    });
    expect(parseSavedTileLayout(valid)).toEqual({
      layoutString,
      windowCols: 120,
      windowRows: 40,
      paneIds: ['%1', '%2'],
    });
    expect(parseSavedTileLayout(JSON.stringify({
      layoutString: 'abcd,120x40,0,0{60x40,0,0,1,59x40,61,0,2}',
      windowCols: 120,
      windowRows: 40,
      paneIds: ['%1', '%2'],
    }))).toBeNull();
    expect(parseSavedTileLayout('')).toBeNull();
    expect(parseSavedTileLayout('not-json')).toBeNull();
    expect(parseSavedTileLayout(JSON.stringify({ layoutString: 'bad', windowCols: 0, windowRows: 40, paneIds: ['%1'] }))).toBeNull();
    expect(parseSavedTileLayout(JSON.stringify({ layoutString: 'ok', windowCols: 120, windowRows: 40, paneIds: ['bad'] }))).toBeNull();
  });
});
