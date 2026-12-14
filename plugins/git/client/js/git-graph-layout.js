(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.GitGraphLayout = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  var LANE_PITCH = 14;
  var LANE_PAD = 4;
  var PALETTE_COLORS = 7; // non-HEAD palette 1..7; 0 is reserved for HEAD first-parent spine

  function isHeadRef(ref) {
    return ref === 'HEAD' || String(ref || '').indexOf('HEAD -> ') === 0;
  }

  function isReleaseRef(ref) {
    return /^origin\/releases\//.test(String(ref || '').replace(/^HEAD -> /, ''));
  }

  function buildCommitMaps(commits, headHash) {
    var list = Array.isArray(commits) ? commits : [];
    var byHash = new Map();
    var childrenByHash = new Map();
    list.forEach(function (commit) {
      if (!commit || !commit.hash) return;
      byHash.set(commit.hash, commit);
      childrenByHash.set(commit.hash, []);
    });
    list.forEach(function (commit) {
      if (!commit || !commit.hash || !Array.isArray(commit.parents)) return;
      commit.parents.forEach(function (parent) {
        var bucket = childrenByHash.get(parent);
        if (bucket) bucket.push(commit.hash);
      });
    });
    var main = new Set();
    var head = list.find(function (c) {
      return Array.isArray(c.refs) && c.refs.some(isHeadRef);
    });
    if (!head && headHash) {
      head = list.find(function (c) { return c.hash === headHash; });
    }
    var cursor = head && head.hash;
    while (cursor && !main.has(cursor)) {
      main.add(cursor);
      var ancestor = byHash.get(cursor);
      cursor = ancestor && Array.isArray(ancestor.parents) ? ancestor.parents[0] : null;
    }
    return { list: list, byHash: byHash, childrenByHash: childrenByHash, main: main };
  }

  /**
   * Compact VS Code SCM / gleisbau-inspired lane layout:
   * - Reuses lanes & compacts retired rails left within the same row curve.
   * - Never leaks unloaded boundary parents (`!byHash.has(p)`) into continuing lanes.
   * - Reserves color 0 strictly for HEAD and its first-parent spine.
   * - Guarantees row i bottom X coordinates (`y2=100`) match row i+1 top X (`y1=0`).
   */
  function computeCompactGraph(commits, options) {
    var maps = buildCommitMaps(commits, options && options.headHash);
    var list = maps.list;
    var byHash = maps.byHash;
    var main = maps.main;
    var lanes = [];
    var colorSeq = 0;
    var maxWidth = 1;

    function pickColor(avoidA, avoidB, activeLanes) {
      for (var tries = 0; tries < PALETTE_COLORS; tries++) {
        var candidate = 1 + ((colorSeq + tries) % PALETTE_COLORS);
        var leftColor = avoidA > 0 && activeLanes[avoidA - 1] ? activeLanes[avoidA - 1].color : -1;
        var rightColor = avoidB + 1 < activeLanes.length && activeLanes[avoidB + 1] ? activeLanes[avoidB + 1].color : -1;
        if (candidate !== leftColor && candidate !== rightColor) {
          colorSeq = (colorSeq + tries + 1) % PALETTE_COLORS;
          return candidate;
        }
      }
      var fallback = 1 + (colorSeq % PALETTE_COLORS);
      colorSeq = (colorSeq + 1) % PALETTE_COLORS;
      return fallback;
    }

    var rows = list.map(function (commit, index) {
      var isLast = index === list.length - 1;
      var parents = Array.isArray(commit.parents) ? commit.parents : [];
      var column = lanes.findIndex(function (lane) { return lane && lane.to === commit.hash; });
      var incoming = column !== -1;
      if (!incoming) {
        if (main.has(commit.hash) && !lanes[0]) column = 0;
        else {
          column = lanes.findIndex(function (lane) { return !lane; });
          if (column === -1) column = lanes.length;
        }
      }
      var color = main.has(commit.hash) ? 0 : incoming ? lanes[column].color : pickColor(column, column, lanes);

      var edges = [];
      var passThroughs = [];
      lanes.forEach(function (lane, at) {
        if (!lane) return;
        if (at === column) {
          edges.push({
            from: lane.from.slice(),
            to: lane.to,
            color: lane.color,
            x1: at,
            x2: at,
            y1: 0,
            y2: 50,
            boundary: false,
          });
        } else {
          passThroughs.push({ at: at, lane: lane });
        }
      });

      // Build nextLanes with pass-throughs preserving order and parents filling empty slots.
      var rawNext = new Array(Math.max(lanes.length, column + 1)).fill(null);
      passThroughs.forEach(function (pt) {
        rawNext[pt.at] = {
          kind: 'pass',
          oldCol: pt.at,
          lane: pt.lane,
        };
      });

      var outgoingSpecs = [];
      parents.forEach(function (parent, parentIndex) {
        if (!byHash.has(parent)) {
          outgoingSpecs.push({
            parent: parent,
            color: main.has(parent) ? 0 : (parentIndex === 0 ? color : pickColor(column, column, lanes)),
            boundaryOnly: true,
          });
          return;
        }
        var existingSlot = rawNext.findIndex(function (slot) { return slot && slot.lane.to === parent; });
        if (existingSlot !== -1) {
          rawNext[existingSlot].lane = {
            from: rawNext[existingSlot].lane.from.concat(commit.hash),
            to: parent,
            color: rawNext[existingSlot].lane.color,
          };
          outgoingSpecs.push({
            parent: parent,
            slotRef: rawNext[existingSlot],
            color: rawNext[existingSlot].lane.color,
            boundaryOnly: false,
          });
          return;
        }
        var targetSlot = -1;
        if (main.has(parent) && !rawNext[0]) targetSlot = 0;
        else if (parentIndex === 0 && !rawNext[column]) targetSlot = column;
        else {
          targetSlot = rawNext.findIndex(function (slot) { return !slot; });
          if (targetSlot === -1) targetSlot = rawNext.length;
        }
        var pColor = main.has(parent) ? 0 : (parentIndex === 0 ? color : pickColor(targetSlot, targetSlot, lanes));
        var created = {
          kind: 'new',
          lane: { from: [commit.hash], to: parent, color: pColor },
        };
        rawNext[targetSlot] = created;
        outgoingSpecs.push({
          parent: parent,
          slotRef: created,
          color: pColor,
          boundaryOnly: false,
        });
      });

      // Compact empty interior gaps left-to-right so rails never float detached over empty lanes.
      var nextLanes = [];
      var slotToNewCol = new Map();
      rawNext.forEach(function (slot) {
        if (!slot) return;
        var newCol = nextLanes.length;
        nextLanes.push(slot.lane);
        slotToNewCol.set(slot, newCol);
      });

      passThroughs.forEach(function (pt) {
        var slotObj = rawNext[pt.at];
        var newCol = slotToNewCol.get(slotObj);
        edges.push({
          from: pt.lane.from.slice(),
          to: pt.lane.to,
          color: pt.lane.color,
          x1: pt.at,
          x2: newCol,
          y1: 0,
          y2: 100,
          boundary: isLast,
        });
      });

      outgoingSpecs.forEach(function (spec) {
        if (spec.boundaryOnly) {
          edges.push({
            from: [commit.hash],
            to: spec.parent,
            color: spec.color,
            x1: column,
            x2: column,
            y1: 50,
            y2: isLast ? 100 : 88,
            boundary: true,
          });
          return;
        }
        var newCol = slotToNewCol.get(spec.slotRef);
        edges.push({
          from: [commit.hash],
          to: spec.parent,
          color: spec.color,
          x1: column,
          x2: newCol,
          y1: 50,
          y2: 100,
          boundary: isLast,
        });
      });

      lanes = nextLanes;
      maxWidth = Math.max(maxWidth, column + 1, lanes.length);
      var rightmost = edges.reduce(function (acc, edge) { return Math.max(acc, edge.x1, edge.x2); }, column);
      return {
        column: column,
        color: color,
        merge: parents.length > 1,
        edges: edges,
        width: (rightmost + 1) * LANE_PITCH + LANE_PAD,
      };
    });

    return {
      mode: 'compact',
      width: maxWidth * LANE_PITCH + LANE_PAD,
      items: list.map(function (c) { return { kind: 'commit', commit: c }; }),
      rows: rows,
    };
  }

  /**
   * Sapling Smartlog-inspired skeleton view:
   * Preserves all ref tips, merges, fork/join points, and selected/kept commits,
   * while collapsing linear stretches (>= 2 intermediate commits) into expandable nodes.
   */
  function computeSmartlog(commits, options) {
    options = options || {};
    var expandedIds = options.expandedIds || new Set();
    var keepHashes = options.keepHashes || new Set();
    var headHash = options.headHash || null;
    var maps = buildCommitMaps(commits, headHash);
    var list = maps.list;
    var byHash = maps.byHash;
    var childrenByHash = maps.childrenByHash;

    function isSkeleton(c) {
      var parents = Array.isArray(c.parents) ? c.parents : [];
      var children = childrenByHash.get(c.hash) || [];
      if (Array.isArray(c.refs) && c.refs.length > 0) return true;
      if (headHash && c.hash === headHash) return true;
      if (parents.length !== 1 || children.length !== 1) return true;
      if (!byHash.has(parents[0])) return true;
      if (keepHashes.has(c.hash)) return true;
      return false;
    }

    var skeletonSet = new Set();
    list.forEach(function (c) {
      if (isSkeleton(c)) skeletonSet.add(c.hash);
    });

    // Follow unambiguous single-child/single-parent chains in topological order.
    var visitedFolded = new Set();
    var foldStartMap = new Map(); // headCommitHash -> foldDescriptor
    var hiddenInFold = new Set();

    list.forEach(function (c) {
      if (skeletonSet.has(c.hash) || visitedFolded.has(c.hash)) return;
      // Walk backward while strictly a 1-child/1-parent chain of non-skeleton commits.
      var run = [c];
      visitedFolded.add(c.hash);
      var cur = c;
      while (cur) {
        var pHash = cur.parents && cur.parents[0];
        if (!pHash || skeletonSet.has(pHash) || visitedFolded.has(pHash)) break;
        var pCommit = byHash.get(pHash);
        if (!pCommit) break;
        var pChildren = childrenByHash.get(pHash) || [];
        if (pChildren.length !== 1 || pChildren[0] !== cur.hash) break;
        run.push(pCommit);
        visitedFolded.add(pHash);
        cur = pCommit;
      }
      if (run.length < 2) return;
      var id = run[0].hash + '..' + run[run.length - 1].hash;
      if (expandedIds.has(id)) return;
      var last = run[run.length - 1];
      foldStartMap.set(run[0].hash, {
        id: id,
        commits: run,
        tailHash: last.hash,
        tailParents: Array.isArray(last.parents) ? last.parents.slice() : [],
      });
      for (var k = 1; k < run.length; k++) hiddenInFold.add(run[k].hash);
    });

    var collapsedToHead = new Map();
    foldStartMap.forEach(function (fold) {
      fold.commits.forEach(function (c) {
        collapsedToHead.set(c.hash, '__fold_' + fold.id);
      });
    });

    var items = [];
    var syntheticCommits = [];
    list.forEach(function (c) {
      if (hiddenInFold.has(c.hash)) return;
      var fold = foldStartMap.get(c.hash);
      if (fold) {
        var synHash = '__fold_' + fold.id;
        var remappedParents = fold.tailParents.map(function (p) { return collapsedToHead.get(p) || p; });
        items.push({
          kind: 'collapsed',
          id: fold.id,
          count: fold.commits.length,
          commits: fold.commits,
          hash: synHash,
        });
        syntheticCommits.push({
          hash: synHash,
          short: fold.id.slice(0, 7),
          refs: [],
          subject: fold.commits.length + ' commits',
          parents: remappedParents,
        });
      } else {
        var remapped = (c.parents || []).map(function (p) { return collapsedToHead.get(p) || p; });
        items.push({ kind: 'commit', commit: c });
        syntheticCommits.push(Object.assign({}, c, { parents: remapped }));
      }
    });

    var baseLayout = computeCompactGraph(syntheticCommits, options);
    baseLayout.rows.forEach(function (row, idx) {
      if (items[idx] && items[idx].kind === 'collapsed') {
        row.collapsed = true;
        row.edges.forEach(function (edge) { edge.boundary = true; });
      }
    });

    return {
      mode: 'smartlog',
      width: baseLayout.width,
      items: items,
      rows: baseLayout.rows,
    };
  }

  /**
   * First-parent milestone view: follows one spine (`baseRef` or HEAD), summarizes merged
   * side commits on each merge node, and expands side commits inline on click.
   */
  function computeFirstParent(commits, options) {
    options = options || {};
    var expandedMerges = options.expandedMerges || new Set();
    var baseRef = options.baseRef || null;
    var headHash = options.headHash || null;
    var maps = buildCommitMaps(commits, headHash);
    var list = maps.list;
    var byHash = maps.byHash;

    var start = null;
    if (baseRef) {
      start = list.find(function (c) {
        return c.hash === baseRef || (Array.isArray(c.refs) && c.refs.some(function (r) {
          return r.replace(/^HEAD -> /, '') === baseRef;
        }));
      });
    }
    if (!start) start = list.find(function (c) { return Array.isArray(c.refs) && c.refs.some(isHeadRef); });
    if (!start && headHash) start = list.find(function (c) { return c.hash === headHash; });
    if (!start) start = list[0];

    var mainline = [];
    var mainlineSet = new Set();
    var cursor = start && start.hash;
    while (cursor && !mainlineSet.has(cursor)) {
      var node = byHash.get(cursor);
      if (!node) break;
      mainline.push(node);
      mainlineSet.add(cursor);
      cursor = Array.isArray(node.parents) ? node.parents[0] : null;
    }

    function collectSideCommits(mergeCommit) {
      var side = [];
      var seen = new Set();
      var queue = (mergeCommit.parents || []).slice(1);
      while (queue.length && side.length < 40) {
        var h = queue.shift();
        if (!h || seen.has(h) || mainlineSet.has(h)) continue;
        seen.add(h);
        var c = byHash.get(h);
        if (!c) continue;
        side.push(c);
        (c.parents || []).forEach(function (p) { queue.push(p); });
      }
      return side;
    }

    var items = [];
    var rows = [];
    var hasExpanded = false;

    mainline.forEach(function (c, idx) {
      var isLastMain = idx === mainline.length - 1;
      var parents = Array.isArray(c.parents) ? c.parents : [];
      var mergedCommits = parents.length > 1 ? collectSideCommits(c) : [];
      var expanded = mergedCommits.length > 0 && expandedMerges.has(c.hash);
      if (expanded) hasExpanded = true;

      var edges = [];
      if (idx > 0) {
        edges.push({ from: [mainline[idx - 1].hash], to: c.hash, color: 0, x1: 0, x2: 0, y1: 0, y2: 50, boundary: false });
      }
      if (!isLastMain) {
        edges.push({ from: [c.hash], to: parents[0], color: 0, x1: 0, x2: 0, y1: 50, y2: 100, boundary: false });
      } else if (parents[0]) {
        edges.push({ from: [c.hash], to: parents[0], color: 0, x1: 0, x2: 0, y1: 50, y2: 100, boundary: true });
      }
      if (expanded) {
        edges.push({ from: [c.hash], to: mergedCommits[0].hash, color: 2, x1: 0, x2: 1, y1: 50, y2: 100, boundary: false });
      }

      items.push({
        kind: 'commit',
        commit: c,
        mergedCount: mergedCommits.length || Math.max(0, parents.length - 1),
        mergedCommits: mergedCommits,
        expanded: expanded,
      });
      rows.push({
        column: 0,
        color: 0,
        merge: parents.length > 1,
        edges: edges,
        width: (expanded ? 2 : 1) * LANE_PITCH + LANE_PAD,
      });

      if (expanded) {
        mergedCommits.forEach(function (sub, sIdx) {
          var subLast = sIdx === mergedCommits.length - 1;
          var subEdges = [];
          if (!isLastMain) {
            subEdges.push({ from: [c.hash], to: parents[0], color: 0, x1: 0, x2: 0, y1: 0, y2: 100, boundary: false });
          }
          subEdges.push({
            from: [sIdx === 0 ? c.hash : mergedCommits[sIdx - 1].hash],
            to: sub.hash,
            color: 2,
            x1: 1,
            x2: 1,
            y1: 0,
            y2: 50,
            boundary: false,
          });
          if (!subLast) {
            subEdges.push({
              from: [sub.hash],
              to: mergedCommits[sIdx + 1].hash,
              color: 2,
              x1: 1,
              x2: 1,
              y1: 50,
              y2: 100,
              boundary: false,
            });
          }
          items.push({ kind: 'subcommit', commit: sub, mergeHash: c.hash });
          rows.push({
            column: 1,
            color: 2,
            merge: (sub.parents || []).length > 1,
            edges: subEdges,
            width: 2 * LANE_PITCH + LANE_PAD,
          });
        });
      }
    });

    return {
      mode: 'first-parent',
      width: (hasExpanded ? 2 : 1) * LANE_PITCH + LANE_PAD,
      items: items,
      rows: rows,
    };
  }

  /**
   * Semantic fixed-column swimlanes (git-log-lanes / GitLG style):
   * Assigns commits to stable columns keyed by core branch names and groups
   * bulk CI branches (`origin/releases/*`) into one shared right-hand lane.
   */
  function computeSemanticLanes(commits, options) {
    var headHash = options && options.headHash || null;
    var maps = buildCommitMaps(commits, headHash);
    var list = maps.list;
    var byHash = maps.byHash;
    var main = maps.main;

    // Discover primary branches to pin as fixed swimlanes (max 6 columns).
    var laneDefs = [];
    var seenNames = new Set();
    var commitOwner = new Map();

    // 1. Pin HEAD branch first at col 0.
    var headCommit = list.find(function (c) { return Array.isArray(c.refs) && c.refs.some(isHeadRef); });
    if (!headCommit && headHash) headCommit = list.find(function (c) { return c.hash === headHash; });
    var headLabel = 'HEAD';
    if (headCommit) {
      var headBranchRef = headCommit.refs.find(function (r) { return r.indexOf('HEAD -> ') === 0; });
      if (headBranchRef) headLabel = headBranchRef.slice(8);
    }
    laneDefs.push({ col: 0, label: headLabel, color: 0 });
    seenNames.add(headLabel);
    main.forEach(function (h) { commitOwner.set(h, 0); });

    // 2. Collect top 4 non-release branch tips in recency order.
    var hasReleaseCommits = false;
    var coreCandidates = [];
    list.forEach(function (c) {
      (c.refs || []).forEach(function (rawRef) {
        if (rawRef.indexOf('tag: ') === 0) return;
        var clean = rawRef.replace(/^HEAD -> /, '');
        if (!clean || clean === 'HEAD' || clean.endsWith('/HEAD')) return;
        if (isReleaseRef(clean)) {
          hasReleaseCommits = true;
          return;
        }
        var shortBase = clean.replace(/^origin\//, '');
        if (seenNames.has(clean) || seenNames.has(shortBase)) return;
        seenNames.add(clean);
        coreCandidates.push({ label: clean, tipHash: c.hash });
      });
    });

    coreCandidates.slice(0, 4).forEach(function (cand, idx) {
      var col = laneDefs.length;
      var color = 1 + (idx % PALETTE_COLORS);
      laneDefs.push({ col: col, label: cand.label, color: color });
      var cur = cand.tipHash;
      var visited = new Set();
      while (cur && !visited.has(cur) && !commitOwner.has(cur)) {
        visited.add(cur);
        commitOwner.set(cur, col);
        var node = byHash.get(cur);
        cur = node && Array.isArray(node.parents) ? node.parents[0] : null;
      }
    });

    // Assign any remaining commits (including release branches or unnamed forks).
    var extraCol = laneDefs.length;
    var usedExtra = false;
    list.forEach(function (c) {
      if (commitOwner.has(c.hash)) return;
      usedExtra = true;
      commitOwner.set(c.hash, extraCol);
      var cur = c.parents && c.parents[0];
      var visited = new Set();
      while (cur && !visited.has(cur) && !commitOwner.has(cur) && byHash.has(cur)) {
        visited.add(cur);
        commitOwner.set(cur, extraCol);
        var node = byHash.get(cur);
        cur = node && node.parents ? node.parents[0] : null;
      }
    });
    if (usedExtra) {
      laneDefs.push({
        col: extraCol,
        label: hasReleaseCommits ? 'releases/*' : '其他分支',
        color: 1 + (laneDefs.length % PALETTE_COLORS),
      });
    }

    var totalCols = Math.max(1, laneDefs.length);
    var fullWidth = totalCols * LANE_PITCH + LANE_PAD;

    // Render SVG rails preserving row-boundary continuity across active fixed lanes.
    var activeCols = new Map(); // col -> { from, to, color }
    var rows = list.map(function (c, idx) {
      var isLast = idx === list.length - 1;
      var col = commitOwner.has(c.hash) ? commitOwner.get(c.hash) : 0;
      var laneColor = laneDefs[col] ? laneDefs[col].color : 0;
      var parents = Array.isArray(c.parents) ? c.parents : [];
      var edges = [];

      // Emit vertical edges for all lanes entering top of this row.
      activeCols.forEach(function (lane, laneCol) {
        if (lane.to === c.hash) {
          edges.push({
            from: lane.from.slice(),
            to: lane.to,
            color: lane.color,
            x1: laneCol,
            x2: col,
            y1: 0,
            y2: 50,
            boundary: false,
          });
        } else {
          edges.push({
            from: lane.from.slice(),
            to: lane.to,
            color: lane.color,
            x1: laneCol,
            x2: laneCol,
            y1: 0,
            y2: 100,
            boundary: isLast,
          });
        }
      });

      // Remove consumed rails pointing to commit.hash.
      Array.from(activeCols.keys()).forEach(function (laneCol) {
        if (activeCols.get(laneCol).to === c.hash) activeCols.delete(laneCol);
      });

      parents.forEach(function (p) {
        if (!byHash.has(p)) {
          edges.push({
            from: [c.hash],
            to: p,
            color: laneColor,
            x1: col,
            x2: col,
            y1: 50,
            y2: isLast ? 100 : 88,
            boundary: true,
          });
          return;
        }
        var targetCol = commitOwner.has(p) ? commitOwner.get(p) : col;
        var targetColor = laneDefs[targetCol] ? laneDefs[targetCol].color : laneColor;
        var existing = activeCols.get(targetCol);
        if (existing && existing.to === p) {
          existing.from.push(c.hash);
        } else if (!existing) {
          activeCols.set(targetCol, { from: [c.hash], to: p, color: targetColor });
        }
        edges.push({
          from: [c.hash],
          to: p,
          color: parentIndexColor(col, targetCol, laneColor, targetColor),
          x1: col,
          x2: targetCol,
          y1: 50,
          y2: 100,
          boundary: isLast,
        });
      });

      var rightmost = edges.reduce(function (acc, edge) { return Math.max(acc, edge.x1, edge.x2); }, col);
      return {
        column: col,
        color: laneColor,
        merge: parents.length > 1,
        edges: edges,
        width: Math.max((rightmost + 1) * LANE_PITCH + LANE_PAD, fullWidth),
      };
    });

    return {
      mode: 'lanes',
      width: fullWidth,
      laneHeaders: laneDefs,
      items: list.map(function (c) { return { kind: 'commit', commit: c }; }),
      rows: rows,
    };
  }

  function parentIndexColor(col, targetCol, laneColor, targetColor) {
    return col === targetCol ? laneColor : (col > targetCol ? laneColor : targetColor);
  }

  /**
   * Computes full-lineage ancestor & descendant hashes around `hash` within loaded commits.
   */
  function computeLineage(commits, hash) {
    var empty = {
      hashes: new Set(),
      ancestors: new Set(),
      descendants: new Set(),
      isTracedEdge: function () { return false; },
      isAncestorEdge: function () { return false; },
    };
    if (!hash) return empty;
    var maps = buildCommitMaps(commits);
    if (!maps.byHash.has(hash)) return empty;

    var ancestors = new Set([hash]);
    var aq = [hash];
    while (aq.length) {
      var curA = aq.shift();
      var nodeA = maps.byHash.get(curA);
      if (!nodeA || !Array.isArray(nodeA.parents)) continue;
      nodeA.parents.forEach(function (p) {
        if (!ancestors.has(p)) {
          ancestors.add(p);
          if (maps.byHash.has(p)) aq.push(p);
        }
      });
    }

    var descendants = new Set([hash]);
    var dq = [hash];
    while (dq.length) {
      var curD = dq.shift();
      var children = maps.childrenByHash.get(curD) || [];
      children.forEach(function (ch) {
        if (!descendants.has(ch)) {
          descendants.add(ch);
          dq.push(ch);
        }
      });
    }

    var all = new Set();
    ancestors.forEach(function (h) { all.add(h); });
    descendants.forEach(function (h) { all.add(h); });

    return {
      hashes: all,
      ancestors: ancestors,
      descendants: descendants,
      isTracedEdge: function (fromList, toHash) {
        if (toHash === hash) return true;
        if (Array.isArray(fromList) && fromList.indexOf(hash) !== -1) return true;
        if (descendants.has(toHash) && Array.isArray(fromList) && fromList.some(function (f) { return descendants.has(f); })) return true;
        if (ancestors.has(toHash) && Array.isArray(fromList) && fromList.some(function (f) { return ancestors.has(f); })) return true;
        return false;
      },
      isAncestorEdge: function (fromList, toHash) {
        return ancestors.has(toHash) && Array.isArray(fromList) && fromList.some(function (f) { return ancestors.has(f); });
      },
    };
  }

  /**
   * Computes which loaded branches/tags contain `hash` (by reverse-BFS along children).
   */
  function computeContainment(commits, hash) {
    var result = { core: [], releasesCount: 0, tags: [] };
    if (!hash) return result;
    var maps = buildCommitMaps(commits);
    if (!maps.byHash.has(hash)) return result;

    var queue = [hash];
    var seen = new Set([hash]);
    var seenCore = new Set();
    var seenTags = new Set();

    while (queue.length) {
      var cur = queue.shift();
      var node = maps.byHash.get(cur);
      if (node && Array.isArray(node.refs)) {
        node.refs.forEach(function (raw) {
          if (raw.indexOf('tag: ') === 0) {
            var tagName = raw.slice(5);
            if (!seenTags.has(tagName)) { seenTags.add(tagName); result.tags.push(tagName); }
            return;
          }
          var clean = raw.replace(/^HEAD -> /, '');
          if (!clean || clean === 'HEAD' || clean.endsWith('/HEAD')) return;
          if (isReleaseRef(clean)) {
            result.releasesCount += 1;
            return;
          }
          if (!seenCore.has(clean)) {
            seenCore.add(clean);
            result.core.push(clean);
          }
        });
      }
      (maps.childrenByHash.get(cur) || []).forEach(function (ch) {
        if (!seen.has(ch)) {
          seen.add(ch);
          queue.push(ch);
        }
      });
    }
    return result;
  }

  /**
   * Summarizes raw `git log %D` ref strings on a single commit:
   * - Recognizes both `HEAD -> <branch>` and detached `HEAD`.
   * - Merges a local branch with matching remote-tracking refs (e.g. `master` + `origin/master`).
   * - Absorbs `<remote>/HEAD` symbolic pointers into the matching ref rather than adding clutter.
   */
  function summarizeRefs(rawRefs, options) {
    var list = Array.isArray(rawRefs) ? rawRefs : [];
    options = options || {};
    var remoteSet = new Set(['origin', 'upstream', 'github', 'gitlab']);
    if (Array.isArray(options.remotes)) {
      options.remotes.forEach(function (r) {
        var name = String(r || '').trim();
        if (name) remoteSet.add(name);
      });
    }
    if (typeof options.upstream === 'string') {
      var upSlash = options.upstream.indexOf('/');
      if (upSlash > 0) remoteSet.add(options.upstream.slice(0, upSlash));
    }
    list.forEach(function (ref) {
      var match = /^([^/]+)\/HEAD$/.exec(String(ref || '').trim());
      if (match) remoteSet.add(match[1]);
    });

    var seenRaw = new Set();
    var detachedEntry = null;
    var localEntries = [];
    var localByName = new Map();
    var remoteRefs = [];
    var remoteHeads = [];
    var tagEntries = [];

    list.forEach(function (raw) {
      var ref = String(raw || '').trim();
      if (!ref || seenRaw.has(ref)) return;
      seenRaw.add(ref);
      if (ref === 'HEAD') {
        detachedEntry = {
          kind: 'detached-head',
          name: 'HEAD',
          isHead: true,
          isDetached: true,
          syncedRemotes: [],
          absorbedRemoteHeads: [],
          rawRefs: [ref],
        };
        return;
      }
      if (ref.indexOf('HEAD -> ') === 0) {
        var headBranch = ref.slice(8);
        if (!headBranch) return;
        var existingHead = localByName.get(headBranch);
        if (existingHead) {
          existingHead.isHead = true;
          existingHead.rawRefs.push(ref);
        } else {
          var headEntry = {
            kind: 'local',
            name: headBranch,
            isHead: true,
            isDetached: false,
            syncedRemotes: [],
            absorbedRemoteHeads: [],
            rawRefs: [ref],
          };
          localEntries.push(headEntry);
          localByName.set(headBranch, headEntry);
        }
        return;
      }
      if (ref.indexOf('tag: ') === 0) {
        var tagName = ref.slice(5);
        if (!tagName) return;
        tagEntries.push({
          kind: 'tag',
          name: tagName,
          isHead: false,
          isDetached: false,
          syncedRemotes: [],
          absorbedRemoteHeads: [],
          rawRefs: [ref],
        });
        return;
      }
      var rhMatch = /^([^/]+)\/HEAD$/.exec(ref);
      if (rhMatch) {
        remoteHeads.push({ remote: rhMatch[1], raw: ref });
        return;
      }
      var slash = ref.indexOf('/');
      if (slash > 0 && remoteSet.has(ref.slice(0, slash))) {
        remoteRefs.push({
          remote: ref.slice(0, slash),
          branch: ref.slice(slash + 1),
          raw: ref,
        });
        return;
      }
      if (localByName.has(ref)) {
        localByName.get(ref).rawRefs.push(ref);
      } else {
        var localEntry = {
          kind: 'local',
          name: ref,
          isHead: false,
          isDetached: false,
          syncedRemotes: [],
          absorbedRemoteHeads: [],
          rawRefs: [ref],
        };
        localEntries.push(localEntry);
        localByName.set(ref, localEntry);
      }
    });

    var remoteEntries = [];
    remoteRefs.forEach(function (r) {
      var localMatch = localByName.get(r.branch);
      if (localMatch) {
        if (localMatch.syncedRemotes.indexOf(r.remote) === -1) {
          localMatch.syncedRemotes.push(r.remote);
        }
        localMatch.rawRefs.push(r.raw);
      } else {
        remoteEntries.push({
          kind: 'remote',
          name: r.raw,
          remote: r.remote,
          branch: r.branch,
          isHead: false,
          isDetached: false,
          syncedRemotes: [],
          absorbedRemoteHeads: [],
          rawRefs: [r.raw],
        });
      }
    });

    var entries = [];
    if (detachedEntry) entries.push(detachedEntry);
    entries = entries.concat(localEntries, remoteEntries, tagEntries);

    if (entries.length > 0) {
      remoteHeads.forEach(function (rh) {
        var target = localEntries.find(function (e) { return e.isHead && e.syncedRemotes.indexOf(rh.remote) !== -1; })
          || localEntries.find(function (e) { return e.syncedRemotes.indexOf(rh.remote) !== -1; })
          || remoteEntries.find(function (e) { return e.remote === rh.remote; })
          || entries[0];
        target.absorbedRemoteHeads.push(rh.raw);
        target.rawRefs.push(rh.raw);
      });
    } else {
      remoteHeads.forEach(function (rh) {
        entries.push({
          kind: 'remote',
          name: rh.raw,
          remote: rh.remote,
          branch: 'HEAD',
          isHead: false,
          isDetached: false,
          syncedRemotes: [],
          absorbedRemoteHeads: [],
          rawRefs: [rh.raw],
        });
      });
    }

    function rank(entry) {
      if (entry.isHead) return 0;
      if (entry.kind === 'local') return 1;
      if (entry.kind === 'remote') return 2;
      return 3;
    }

    return entries.map(function (entry, idx) {
      return { entry: entry, idx: idx };
    }).sort(function (a, b) {
      var diff = rank(a.entry) - rank(b.entry);
      return diff !== 0 ? diff : a.idx - b.idx;
    }).map(function (item) {
      return item.entry;
    });
  }

  function computeGraph(commits, options) {
    var mode = (options && options.mode) || 'compact';
    if (mode === 'smartlog') return computeSmartlog(commits, options);
    if (mode === 'first-parent') return computeFirstParent(commits, options);
    if (mode === 'lanes') return computeSemanticLanes(commits, options);
    return computeCompactGraph(commits, options);
  }

  return {
    isHeadRef: isHeadRef,
    summarizeRefs: summarizeRefs,
    computeGraph: computeGraph,
    computeCompactGraph: computeCompactGraph,
    computeSmartlog: computeSmartlog,
    computeFirstParent: computeFirstParent,
    computeSemanticLanes: computeSemanticLanes,
    computeLineage: computeLineage,
    computeContainment: computeContainment,
  };
});
