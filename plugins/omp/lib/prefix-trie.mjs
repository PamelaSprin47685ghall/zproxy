// Compact in-RAM Prefix Trie Cache for stateless-to-stateful multi-turn routing.
//
// First-principles invariants:
// - Edges are fixed-size per-message fingerprints (never raw message bodies):
//   each node costs ~O(1) bytes regardless of conversation length.
// - Alias edges (`bindAliasPath` / `bindAliasEdge`) point directly to an
//   existing trie node so distinct client re-packings (join("") vs join("\n"),
//   thinking-stripped vs full, canonical XML variants) share one payload with
//   zero duplication.
// - Single O(N) root-to-leaf walk answers `query(scope, keys)`:
//     * "continue" — matched node's upstream conversation cursor is the clean HEAD
//     * "fork"     — matched an ancestor / sibling branch or dirty HEAD
//     * "fresh"    — no live prefix matched
// - O(1) doubly-linked LRU + lazy TTL expiry + bottom-up empty-branch pruning
//   keep RAM strictly bounded under high churn.

const DEFAULT_MAX_NODES = 2048;
const DEFAULT_TTL_MS = 30 * 60_000;

function createNode(parent, edgeKey, depth) {
  return {
    parent,
    edgeKey,
    depth,
    children: null, // lazy Map<string, Node>
    aliases: null, // lazy Array<{ parent, edgeKey }> pointing to this node
    payload: null,
    conversationId: "",
    cursorId: "",
    expiresAt: 0,
    prev: null,
    next: null,
    inLru: false,
  };
}

/**
 * Create a bounded Prefix Trie Cache tracking conversation trees, clean/dirty
 * upstream HEAD cursors, and zero-copy alias edges.
 */
export function createPrefixTrieCache({
  maxNodes = DEFAULT_MAX_NODES,
  defaultTtlMs = DEFAULT_TTL_MS,
  now = Date.now,
} = {}) {
  const capacity = Math.max(1, Number.isFinite(maxNodes) ? Math.floor(maxNodes) : DEFAULT_MAX_NODES);
  const fallbackTtl = Math.max(1, Number.isFinite(defaultTtlMs) ? Math.floor(defaultTtlMs) : DEFAULT_TTL_MS);

  // One root per logical scope (e.g. account + systemHash + workspace).
  const roots = new Map();
  // Upstream conversation HEAD state: conversationId -> { cursorId, dirty, refCount }
  const conversations = new Map();
  // O(1) reverse index: conversationId -> Set<Node> for instant invalidation/GC.
  const nodesByConv = new Map();

  // Doubly-linked LRU over payload-bearing nodes (head = MRU, tail = LRU).
  let lruHead = null;
  let lruTail = null;
  let payloadCount = 0;

  function lruRemove(node) {
    if (!node.inLru) return;
    if (node.prev) node.prev.next = node.next;
    else lruHead = node.next;
    if (node.next) node.next.prev = node.prev;
    else lruTail = node.prev;
    node.prev = null;
    node.next = null;
    node.inLru = false;
    payloadCount -= 1;
  }

  function lruPromote(node) {
    if (node.inLru) {
      if (lruHead === node) return;
      lruRemove(node);
    }
    node.prev = null;
    node.next = lruHead;
    if (lruHead) lruHead.prev = node;
    else lruTail = node;
    lruHead = node;
    node.inLru = true;
    payloadCount += 1;
  }

  function ensureRoot(scope) {
    let root = roots.get(scope);
    if (!root) {
      root = createNode(null, scope, 0);
      roots.set(scope, root);
    }
    return root;
  }

  function ensureChild(parent, key) {
    if (!parent.children) parent.children = new Map();
    let child = parent.children.get(key);
    if (!child) {
      child = createNode(parent, key, parent.depth + 1);
      parent.children.set(key, child);
    }
    return child;
  }

  function untrackConvNode(node) {
    const cid = node.conversationId;
    if (!cid) return;
    const set = nodesByConv.get(cid);
    if (set) {
      set.delete(node);
      if (set.size === 0) {
        nodesByConv.delete(cid);
        conversations.delete(cid);
      }
    }
    node.conversationId = "";
    node.cursorId = "";
  }

  function trackConvNode(node, cid, cursorId) {
    if (!cid) return;
    node.conversationId = cid;
    node.cursorId = cursorId ?? "";
    let set = nodesByConv.get(cid);
    if (!set) {
      set = new Set();
      nodesByConv.set(cid, set);
    }
    set.add(node);
  }

  function unlinkAliases(node) {
    if (!node.aliases) return;
    const aliases = node.aliases;
    node.aliases = null;
    for (const ref of aliases) {
      if (ref.parent?.children?.get(ref.edgeKey) === node) {
        ref.parent.children.delete(ref.edgeKey);
        if (ref.parent.children.size === 0) ref.parent.children = null;
        pruneEmptyUpward(ref.parent);
      }
    }
  }

  function pruneEmptyUpward(start) {
    let cur = start;
    while (cur) {
      if (cur.payload !== null || (cur.children && cur.children.size > 0)) return;
      if (cur.parent === null) {
        // Scope root with zero payload and zero children.
        if (roots.get(cur.edgeKey) === cur) roots.delete(cur.edgeKey);
        return;
      }
      const parent = cur.parent;
      if (parent.children?.get(cur.edgeKey) === cur) {
        parent.children.delete(cur.edgeKey);
        if (parent.children.size === 0) parent.children = null;
      }
      cur.parent = null;
      cur = parent;
    }
  }

  function clearNodePayload(node) {
    if (!node) return;
    lruRemove(node);
    untrackConvNode(node);
    node.payload = null;
    node.expiresAt = 0;
    if (!node.children || node.children.size === 0) {
      unlinkAliases(node);
      pruneEmptyUpward(node);
    }
  }

  function evictIfNeeded(ts) {
    // First shed expired tail entries in O(expired), then enforce capacity in O(1).
    while (lruTail && (payloadCount > capacity || lruTail.expiresAt <= ts)) {
      clearNodePayload(lruTail);
    }
  }

  function walkOrCreate(root, keys) {
    let cur = root;
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      if (typeof k !== "string" || k.length === 0) return null;
      cur = ensureChild(cur, k);
    }
    return cur;
  }

  /**
   * Insert or update a node along `scope` + `keys[]`.
   * When `advanceHead` is true (default), marks `(conversationId, cursorId)` as
   * the clean upstream HEAD of `conversationId`.
   */
  function insert(
    scope,
    keys,
    payload,
    {
      conversationId = "",
      cursorId = "",
      ttlMs = fallbackTtl,
      advanceHead = true,
      aliasPaths = null,
    } = {},
  ) {
    if (typeof scope !== "string" || !scope || !Array.isArray(keys) || keys.length === 0 || payload == null) {
      return null;
    }
    const ts = now();
    const ttl = Math.max(1, Number.isFinite(ttlMs) ? Math.floor(ttlMs) : fallbackTtl);
    const root = ensureRoot(scope);
    const node = walkOrCreate(root, keys);
    if (!node) return null;

    if (node.conversationId && node.conversationId !== conversationId) {
      untrackConvNode(node);
    }
    node.payload = payload;
    node.expiresAt = ts + ttl;
    if (conversationId) {
      trackConvNode(node, conversationId, cursorId);
      if (advanceHead && cursorId) {
        conversations.set(conversationId, { cursorId, dirty: false });
      }
    }
    lruPromote(node);

    if (Array.isArray(aliasPaths)) {
      for (const altKeys of aliasPaths) {
        bindAliasPath(scope, altKeys, node);
      }
    }

    evictIfNeeded(ts);
    return node;
  }

  /**
   * Attach an alternative message-fingerprint path (`altKeys[]`) to an existing
   * target node so variant encodings share one payload and one LRU slot.
   * Safe against overwriting a distinct active node or introducing cycles.
   */
  function bindAliasPath(scope, altKeys, targetNode) {
    if (!targetNode || targetNode.payload === null || !Array.isArray(altKeys) || altKeys.length === 0) {
      return false;
    }
    const root = ensureRoot(scope);
    let parent = root;
    for (let i = 0; i < altKeys.length - 1; i += 1) {
      const k = altKeys[i];
      if (typeof k !== "string" || k.length === 0) return false;
      const next = ensureChild(parent, k);
      if (next === targetNode) return false; // Never create a cycle.
      parent = next;
    }
    const lastKey = altKeys[altKeys.length - 1];
    if (typeof lastKey !== "string" || lastKey.length === 0) return false;
    if (!parent.children) parent.children = new Map();
    const existing = parent.children.get(lastKey);
    if (existing === targetNode) return true;
    // Never clobber a node that owns children or a distinct live payload.
    if (existing && (existing.payload !== null || (existing.children && existing.children.size > 0))) {
      return false;
    }
    parent.children.set(lastKey, targetNode);
    if (!targetNode.aliases) targetNode.aliases = [];
    targetNode.aliases.push({ parent, edgeKey: lastKey });
    return true;
  }

  /**
   * Walk the trie along `keys[]` once in O(N) and return the deepest live
   * payload-bearing ancestor (strictly matching `predicate` if provided)
   * together with the first-principles routing decision:
   *   - "continue": matched cursor is the clean upstream HEAD
   *   - "fork":     matched an earlier / sibling node or a dirty HEAD
   *   - "fresh":    no live ancestor matched
   */
  function query(scope, keys, { maxDepth = Infinity, predicate = null, touch = true, ttlMs = null } = {}) {
    const empty = {
      action: "fresh",
      matchedDepth: 0,
      anchorIndex: -1,
      payload: null,
      node: null,
      conversationId: "",
      cursorId: "",
    };
    if (typeof scope !== "string" || !scope || !Array.isArray(keys) || keys.length === 0) {
      return empty;
    }
    const root = roots.get(scope);
    if (!root || !root.children) return empty;

    const ts = now();
    const limit = Math.min(keys.length, maxDepth);
    let cur = root;
    let bestNode = null;
    let bestDepth = 0;

    for (let i = 0; i < limit; i += 1) {
      const k = keys[i];
      if (typeof k !== "string" || !cur.children) break;
      const next = cur.children.get(k);
      if (!next) break;
      cur = next;
      if (cur.payload !== null) {
        if (cur.expiresAt <= ts) {
          clearNodePayload(cur);
          continue;
        }
        if (!predicate || predicate(cur.payload, i, cur)) {
          bestNode = cur;
          bestDepth = i + 1;
        }
      }
    }

    if (!bestNode) return empty;

    if (touch) {
      if (Number.isFinite(ttlMs) && ttlMs > 0) {
        bestNode.expiresAt = ts + Math.floor(ttlMs);
      }
      lruPromote(bestNode);
    }

    const head = bestNode.conversationId ? conversations.get(bestNode.conversationId) : null;
    const isCleanHead = Boolean(
      head && !head.dirty && bestNode.cursorId && head.cursorId === bestNode.cursorId,
    );

    return {
      action: isCleanHead ? "continue" : "fork",
      matchedDepth: bestDepth,
      anchorIndex: bestDepth - 1,
      payload: bestNode.payload,
      node: bestNode,
      conversationId: bestNode.conversationId,
      cursorId: bestNode.cursorId,
    };
  }

  /** Mark an upstream conversation HEAD dirty before dispatching a turn. */
  function markHeadDirty(conversationId) {
    if (!conversationId) return;
    const head = conversations.get(conversationId);
    if (head) head.dirty = true;
    else conversations.set(conversationId, { cursorId: "", dirty: true });
  }

  /** Advance a conversation HEAD cursor cleanly after a successful turn. */
  function markHeadClean(conversationId, cursorId) {
    if (!conversationId || !cursorId) return;
    conversations.set(conversationId, { cursorId, dirty: false });
  }

  /** True when `(conversationId, cursorId)` is currently the clean upstream HEAD. */
  function isCleanHead(conversationId, cursorId) {
    if (!conversationId || !cursorId) return false;
    const head = conversations.get(conversationId);
    return Boolean(head && !head.dirty && head.cursorId === cursorId);
  }

  /** Remove one specific node's payload and prune empty branches. */
  function deleteNode(node) {
    if (node) clearNodePayload(node);
  }

  /** Remove every node belonging to `conversationId` and prune dead branches. */
  function deleteConversation(conversationId) {
    if (!conversationId) return;
    const set = nodesByConv.get(conversationId);
    if (set) {
      for (const node of [...set]) {
        clearNodePayload(node);
      }
    }
    nodesByConv.delete(conversationId);
    conversations.delete(conversationId);
  }

  /** Sweep expired entries. */
  function sweep() {
    const ts = now();
    evictIfNeeded(ts);
    // Also clean any non-tail expired nodes with shorter TTLs.
    let cur = lruTail;
    while (cur) {
      const prev = cur.prev;
      if (cur.expiresAt <= ts) clearNodePayload(cur);
      cur = prev;
    }
  }

  function clear() {
    roots.clear();
    conversations.clear();
    nodesByConv.clear();
    lruHead = null;
    lruTail = null;
    payloadCount = 0;
  }

  return {
    insert,
    bindAliasPath,
    query,
    markHeadDirty,
    markHeadClean,
    isCleanHead,
    deleteNode,
    deleteConversation,
    sweep,
    clear,
    size: () => payloadCount,
    scopeCount: () => roots.size,
  };
}
