/**
 * Read-only local telemetry parser for Google Antigravity conversation DBs.
 *
 * Reads:
 *   <appData>/conversations/*.db  (tables: gen_metadata, steps)
 *   <appData>/conversation_summaries.db  (table: conversation_summaries)
 *
 * Zero external dependencies — uses Node 22 built-in `node:sqlite`.
 * Strictly read-only: opens SQLite with `{ readOnly: true }` and
 * `PRAGMA query_only = ON`, immediately closing handles after each read.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve as resolvePath } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  PRICING_UPDATED_AT,
  calculateTurnCost,
  getPricingCatalog,
  matchModelPricing,
} from './pricing.mjs';

const MIN_STREAM_SEC_FOR_TPS = 0.25;
const MAX_VALID_TTFT_SEC = 600;
const DIR_SCAN_TTL_MS = 2500;

function sanitizeAbsPath(raw) {
  if (!raw || typeof raw !== 'string') return '';
  if (raw.trim() !== raw || /[\0,;]/.test(raw) || !isAbsolute(raw)) return '';
  const rest = /^[A-Za-z]:[\\/]/.test(raw) ? raw.slice(2) : raw;
  return rest.includes(':') ? '' : resolvePath(raw);
}

export function resolveAppDataDir() {
  const candidates = [];
  const sidecarEnv = sanitizeAbsPath(process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR);
  if (sidecarEnv) candidates.push(sidecarEnv);

  const appEnv = sanitizeAbsPath(process.env.ANTIGRAVITY_APP_DATA_DIR);
  if (appEnv) candidates.push(appEnv);

  const execDataDir = sanitizeAbsPath(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR);
  if (execDataDir) {
    for (let d = execDataDir; d !== dirname(d); d = dirname(d)) {
      if (basename(d) === 'sidecar_data') {
        candidates.push(dirname(d));
        break;
      }
    }
  }

  candidates.push(join(homedir(), '.gemini', 'antigravity'));

  for (const dir of candidates) {
    if (existsSync(join(dir, 'conversations'))) return dir;
  }

  const geminiRoot = join(homedir(), '.gemini');
  try {
    for (const name of readdirSync(geminiRoot).sort()) {
      const full = join(geminiRoot, name);
      if (existsSync(join(full, 'conversations'))) return full;
    }
  } catch {}

  return candidates[0] || join(homedir(), '.gemini', 'antigravity');
}

export function decodeWire(buf) {
  const fields = [];
  if (!buf || buf.length === 0) return fields;
  const view = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const len = view.length;
  let pos = 0;

  const readVarint = () => {
    let val = 0n;
    let shift = 0n;
    while (pos < len) {
      const b = view[pos++];
      val |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) return val;
      shift += 7n;
      if (shift > 70n) throw new Error('varint overflow');
    }
    throw new Error('eof');
  };

  try {
    while (pos < len) {
      const tag = Number(readVarint());
      const field = tag >>> 3;
      const wire = tag & 7;
      if (field === 0) break;

      if (wire === 0) {
        fields.push({ f: field, w: 0, v: readVarint() });
      } else if (wire === 1) {
        if (pos + 8 > len) break;
        pos += 8;
      } else if (wire === 2) {
        const subLen = Number(readVarint());
        if (subLen < 0 || pos + subLen > len) break;
        const raw = view.subarray(pos, pos + subLen);
        pos += subLen;
        fields.push({ f: field, w: 2, raw });
      } else if (wire === 5) {
        if (pos + 4 > len) break;
        pos += 4;
      } else {
        break;
      }
    }
  } catch {}
  return fields;
}

function findField(fields, num) {
  for (let i = 0; i < fields.length; i++) {
    if (fields[i].f === num) return fields[i];
  }
  return null;
}

function getVarintNum(fields, num, fallback = 0) {
  const f = findField(fields, num);
  if (!f || f.w !== 0) return fallback;
  const n = Number(f.v);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function getUtf8(fields, num) {
  const f = findField(fields, num);
  if (!f || f.w !== 2 || !f.raw || f.raw.length === 0) return '';
  return Buffer.from(f.raw.buffer, f.raw.byteOffset, f.raw.byteLength).toString('utf8');
}

function decodeSignedInt64(big) {
  if (big > 0x7fffffffffffffffn) {
    return Number(big - 0x10000000000000000n);
  }
  return Number(big);
}

function decodeDurationSec(raw) {
  if (!raw || raw.length === 0) return null;
  const sub = decodeWire(raw);
  const secF = findField(sub, 1);
  const nanoF = findField(sub, 2);
  if (!secF && !nanoF) return null;
  const sec = secF && secF.w === 0 ? decodeSignedInt64(secF.v) : 0;
  const nanos = nanoF && nanoF.w === 0 ? decodeSignedInt64(nanoF.v) : 0;
  const total = sec + nanos / 1e9;
  if (!Number.isFinite(total) || total < 0) return null;
  return total;
}

function decodeTimestampMs(raw) {
  if (!raw || raw.length === 0) return null;
  const sub = decodeWire(raw);
  const secF = findField(sub, 1);
  if (!secF || secF.w !== 0) return null;
  const sec = decodeSignedInt64(secF.v);
  const nanoF = findField(sub, 2);
  const nanos = nanoF && nanoF.w === 0 ? decodeSignedInt64(nanoF.v) : 0;
  if (!Number.isFinite(sec) || sec <= 0) return null;
  return sec * 1000 + Math.round(nanos / 1e6);
}

function decodePackedVarints(raw) {
  const out = [];
  if (!raw || raw.length === 0) return out;
  let pos = 0;
  const len = raw.length;
  while (pos < len) {
    let val = 0n;
    let shift = 0n;
    let ok = false;
    while (pos < len) {
      const b = raw[pos++];
      val |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) {
        ok = true;
        break;
      }
      shift += 7n;
      if (shift > 70n) return out;
    }
    if (!ok) break;
    out.push(Number(val));
  }
  return out;
}

function safeStat(filePath) {
  try {
    const s = statSync(filePath);
    return { exists: true, mtimeMs: Math.trunc(s.mtimeMs), size: s.size };
  } catch {
    return { exists: false, mtimeMs: 0, size: 0 };
  }
}

function dbFingerprint(dbPath) {
  const main = safeStat(dbPath);
  if (!main.exists) return null;
  const wal = safeStat(`${dbPath}-wal`);
  const hasWalFrames = wal.exists && wal.size > 0;
  return {
    key: `${main.mtimeMs}:${main.size}|${hasWalFrames ? `${wal.mtimeMs}:${wal.size}` : '0:0'}`,
    lastModifiedMs: Math.max(main.mtimeMs, hasWalFrames ? wal.mtimeMs : 0),
  };
}

function openReadOnlyDb(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 1000; PRAGMA query_only = ON;');
  } catch {}
  return db;
}

let summariesCache = { appDataDir: '', key: '', map: new Map() };

function getSummariesResult(appDataDir) {
  const dbPath = join(appDataDir, 'conversation_summaries.db');
  const fp = dbFingerprint(dbPath);
  if (!fp) return { key: '', map: new Map() };
  if (summariesCache.appDataDir === appDataDir && summariesCache.key === fp.key) {
    return summariesCache;
  }

  const map = new Map();
  let db;
  try {
    db = openReadOnlyDb(dbPath);
    const cols = new Set(
      db
        .prepare('PRAGMA table_info(conversation_summaries)')
        .all()
        .map((c) => String(c.name)),
    );
    const selectCols = [
      'conversation_id',
      'title',
      'preview',
      'last_modified_time',
      'step_count',
      cols.has('agent_name') ? 'agent_name' : "'' AS agent_name",
      cols.has('parent_conversation_id') ? 'parent_conversation_id' : "'' AS parent_conversation_id",
      cols.has('nesting_depth') ? 'nesting_depth' : '0 AS nesting_depth',
    ];
    const rows = db.prepare(`SELECT ${selectCols.join(', ')} FROM conversation_summaries`).all();
    for (const r of rows) {
      if (!r || !r.conversation_id) continue;
      const title = (r.title && String(r.title).trim()) || (r.preview && String(r.preview).trim()) || '';
      const parsedTime = r.last_modified_time ? Date.parse(String(r.last_modified_time)) : 0;
      map.set(String(r.conversation_id), {
        title,
        agentName: r.agent_name ? String(r.agent_name).trim() : '',
        parentConversationId: r.parent_conversation_id ? String(r.parent_conversation_id).trim() : '',
        nestingDepth: Number(r.nesting_depth) || 0,
        stepCount: Number(r.step_count) || 0,
        lastModifiedMs: Number.isFinite(parsedTime) ? parsedTime : 0,
      });
    }
    summariesCache = { appDataDir, key: fp.key, map };
  } catch {
    return summariesCache;
  } finally {
    if (db) {
      try { db.close(); } catch {}
    }
  }
  return summariesCache;
}

export function readConversationSummaries(appDataDir) {
  return getSummariesResult(appDataDir).map;
}

function findAncestorTitle(summaries, startParentId) {
  let cur = startParentId;
  const visited = new Set();
  for (let depth = 0; depth < 8 && cur && !visited.has(cur); depth++) {
    visited.add(cur);
    const parent = summaries.get(cur);
    if (!parent) break;
    if (parent.title) return parent.title;
    cur = parent.parentConversationId;
  }
  return '';
}

export function resolveConversationDisplay(summaries, convId, fallbackParentId = '') {
  const meta = convId ? summaries.get(convId) : null;
  const ownTitle = meta?.title || '';
  const agentName = meta?.agentName || '';
  const summaryParentId =
    meta?.parentConversationId && meta.parentConversationId !== convId ? meta.parentConversationId : '';
  const hasSummaryIdentity = Boolean(
    ownTitle || agentName || summaryParentId || (meta?.nestingDepth || 0) > 0,
  );
  const safeFallbackParent =
    !hasSummaryIdentity &&
    fallbackParentId &&
    fallbackParentId !== convId &&
    summaries.has(fallbackParentId)
      ? fallbackParentId
      : '';
  const parentId = summaryParentId || safeFallbackParent;
  const isSubagent = Boolean((meta?.nestingDepth || 0) > 0 || agentName || parentId);

  if (ownTitle) {
    return {
      title: ownTitle,
      displayTitle: ownTitle,
      parentTitle: '',
      agentName,
      parentConversationId: parentId,
      isSubagent,
    };
  }

  const parentTitle = parentId ? findAncestorTitle(summaries, parentId) : '';
  if (parentTitle && agentName) {
    return {
      title: `${parentTitle} · ${agentName}`,
      displayTitle: parentTitle,
      parentTitle,
      agentName,
      parentConversationId: parentId,
      isSubagent: true,
    };
  }
  if (agentName) {
    return {
      title: `子代理 · ${agentName}`,
      displayTitle: '子代理',
      parentTitle: '',
      agentName,
      parentConversationId: parentId,
      isSubagent: true,
    };
  }
  if (parentTitle) {
    return {
      title: `${parentTitle} · 子会话`,
      displayTitle: parentTitle,
      parentTitle,
      agentName: '',
      parentConversationId: parentId,
      isSubagent: true,
    };
  }

  const fallback = convId ? `未命名对话 (${convId.slice(0, 8)})` : '当前对话';
  return {
    title: fallback,
    displayTitle: fallback,
    parentTitle: '',
    agentName: '',
    parentConversationId: parentId,
    isSubagent,
  };
}

const convCache = new Map();

export function parseConversationDb(appDataDir, convId) {
  if (!convId || typeof convId !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(convId)) {
    return null;
  }
  const dbPath = join(appDataDir, 'conversations', `${convId}.db`);
  const fp = dbFingerprint(dbPath);
  if (!fp) {
    convCache.delete(convId);
    return null;
  }

  const cached = convCache.get(convId);
  if (cached && cached.key === fp.key) {
    return cached;
  }

  let db;
  try {
    db = openReadOnlyDb(dbPath);
    const hasGen = db
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='gen_metadata'")
      .get();
    if (!hasGen) {
      const empty = { key: fp.key, lastModifiedMs: fp.lastModifiedMs, turns: [] };
      convCache.set(convId, empty);
      return empty;
    }

    const genRows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC').all();
    if (!genRows.length) {
      const empty = { key: fp.key, lastModifiedMs: fp.lastModifiedMs, turns: [] };
      convCache.set(convId, empty);
      return empty;
    }

    const rawTurns = [];
    const neededSteps = new Set();

    for (const row of genRows) {
      if (!row || !row.data) continue;
      const root = decodeWire(row.data);
      const chatMetaField = findField(root, 1);
      if (!chatMetaField || chatMetaField.w !== 2) continue;

      const chatMeta = decodeWire(chatMetaField.raw);
      const usageField = findField(chatMeta, 4);
      const usage = usageField && usageField.w === 2 ? decodeWire(usageField.raw) : [];

      const uncachedInput = getVarintNum(usage, 2, 0);
      const outputTokens = getVarintNum(usage, 3, 0);
      const cacheWrite = getVarintNum(usage, 4, 0);
      const cacheRead = getVarintNum(usage, 5, 0);
      let thinkingTokens = getVarintNum(usage, 9, 0);
      let responseTokens = getVarintNum(usage, 10, 0);

      const ttftField = findField(chatMeta, 11);
      const streamField = findField(chatMeta, 12);
      const ttftSec = ttftField && ttftField.w === 2 ? decodeDurationSec(ttftField.raw) : null;
      const streamSec = streamField && streamField.w === 2 ? decodeDurationSec(streamField.raw) : null;

      if (
        uncachedInput === 0 &&
        cacheRead === 0 &&
        cacheWrite === 0 &&
        outputTokens === 0 &&
        ttftSec === null &&
        streamSec === null
      ) {
        continue;
      }

      if (thinkingTokens + responseTokens === 0 && outputTokens > 0) {
        responseTokens = outputTokens;
      }

      const modelDisplay = getUtf8(chatMeta, 21);
      const modelSlug = getUtf8(chatMeta, 19);
      const modelEnumId = getVarintNum(chatMeta, 3, getVarintNum(usage, 1, 0));
      const model = modelDisplay || modelSlug || (modelEnumId ? `Model #${modelEnumId}` : 'Unknown');

      const stepIdxField = findField(root, 2);
      const stepIndices = stepIdxField && stepIdxField.w === 2 ? decodePackedVarints(stepIdxField.raw) : [];
      const firstStepIdx = stepIndices.length > 0 ? stepIndices[0] : null;
      if (firstStepIdx !== null) neededSteps.add(firstStepIdx);

      rawTurns.push({
        genIdx: Number(row.idx),
        firstStepIdx,
        model,
        modelSlug,
        uncachedInput,
        cacheRead,
        cacheWrite,
        outputTokens,
        thinkingTokens,
        responseTokens,
        ttftSec,
        streamSec,
      });
    }

    const stepTiming = new Map();
    if (neededSteps.size > 0) {
      const ids = [...neededSteps];
      const chunkSize = 200;
      for (let i = 0; i < ids.length; i += chunkSize) {
        const slice = ids.slice(i, i + chunkSize);
        const placeholders = slice.map(() => '?').join(',');
        try {
          const stepRows = db
            .prepare(`SELECT idx, metadata FROM steps WHERE idx IN (${placeholders})`)
            .all(...slice);
          for (const sr of stepRows) {
            if (!sr || !sr.metadata) continue;
            const sm = decodeWire(sr.metadata);
            const createdF = findField(sm, 1);
            const viewableF = findField(sm, 6);
            const finishedF = findField(sm, 7);
            stepTiming.set(Number(sr.idx), {
              createdAtMs: createdF && createdF.w === 2 ? decodeTimestampMs(createdF.raw) : null,
              viewableAtMs: viewableF && viewableF.w === 2 ? decodeTimestampMs(viewableF.raw) : null,
              finishedAtMs: finishedF && finishedF.w === 2 ? decodeTimestampMs(finishedF.raw) : null,
            });
          }
        } catch {}
      }
    }

    const turns = rawTurns.map((t, index) => {
      const st = t.firstStepIdx !== null ? stepTiming.get(t.firstStepIdx) : null;
      let ttftSec = t.ttftSec;
      let streamSec = t.streamSec;

      if (ttftSec === null && st?.createdAtMs && st?.viewableAtMs && st.viewableAtMs >= st.createdAtMs) {
        ttftSec = (st.viewableAtMs - st.createdAtMs) / 1000;
      }
      if (streamSec === null && st?.viewableAtMs && st?.finishedAtMs && st.finishedAtMs >= st.viewableAtMs) {
        streamSec = (st.finishedAtMs - st.viewableAtMs) / 1000;
      }
      if (ttftSec !== null && (ttftSec < 0 || ttftSec > MAX_VALID_TTFT_SEC)) {
        ttftSec = null;
      }

      const totalInput = t.uncachedInput + t.cacheRead + t.cacheWrite;
      const totalTokens = totalInput + t.outputTokens;
      const cacheHitRate = totalInput > 0 ? t.cacheRead / totalInput : null;

      const isShortBurst =
        t.outputTokens > 0 && streamSec !== null && streamSec > 0 && streamSec < MIN_STREAM_SEC_FOR_TPS;
      const streamTps =
        t.outputTokens > 0 && streamSec !== null && streamSec >= MIN_STREAM_SEC_FOR_TPS
          ? t.outputTokens / streamSec
          : null;
      const rawStreamTps =
        t.outputTokens > 0 && streamSec !== null && streamSec > 0
          ? t.outputTokens / streamSec
          : null;

      const totalDurationSec =
        ttftSec !== null || streamSec !== null ? (ttftSec ?? 0) + (streamSec ?? 0) : null;
      const e2eTps =
        t.outputTokens > 0 && totalDurationSec !== null && totalDurationSec > 0
          ? t.outputTokens / totalDurationSec
          : null;

      const pricing = matchModelPricing(t.model, t.modelSlug);
      const cost = calculateTurnCost(t, pricing);

      return {
        turnNo: index + 1,
        genIdx: t.genIdx,
        conversationId: convId,
        timestampMs: st?.createdAtMs || fp.lastModifiedMs,
        model: t.model,
        modelSlug: t.modelSlug,
        uncachedInput: t.uncachedInput,
        cacheRead: t.cacheRead,
        cacheWrite: t.cacheWrite,
        totalInput,
        outputTokens: t.outputTokens,
        thinkingTokens: t.thinkingTokens,
        responseTokens: t.responseTokens,
        totalTokens,
        cacheHitRate,
        ttftSec,
        streamSec,
        totalDurationSec,
        streamTps,
        rawStreamTps,
        e2eTps,
        isShortBurst,
        cost,
      };
    });

    let parentRefConvId = '';
    try {
      const hasParentRefs = db
        .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='parent_references'")
        .get();
      if (hasParentRefs) {
        const prRow = db.prepare('SELECT data FROM parent_references ORDER BY idx ASC LIMIT 1').get();
        if (prRow?.data) {
          const prFields = decodeWire(prRow.data);
          const rootConv = getUtf8(prFields, 6);
          if (rootConv && rootConv !== convId && /^[A-Za-z0-9_-]{8,128}$/.test(rootConv)) {
            parentRefConvId = rootConv;
          }
        }
      }
    } catch {}

    const entry = { key: fp.key, lastModifiedMs: fp.lastModifiedMs, parentRefConvId, turns };
    convCache.set(convId, entry);
    return entry;
  } catch {
    return cached || null;
  } finally {
    if (db) {
      try { db.close(); } catch {}
    }
  }
}

let dirScanCache = { at: 0, appDataDir: '', ids: [] };

export function listConversationIds(appDataDir) {
  const now = Date.now();
  if (dirScanCache.appDataDir === appDataDir && now - dirScanCache.at < DIR_SCAN_TTL_MS) {
    return dirScanCache.ids;
  }
  const convDir = join(appDataDir, 'conversations');
  let ids = [];
  try {
    ids = readdirSync(convDir)
      .filter((name) => name.endsWith('.db'))
      .map((name) => name.slice(0, -3));
  } catch {
    ids = [];
  }
  dirScanCache = { at: now, appDataDir, ids };
  return ids;
}

function percentile(sortedNums, p) {
  if (!sortedNums.length) return null;
  if (sortedNums.length === 1) return sortedNums[0];
  const idx = (sortedNums.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sortedNums[lo];
  return sortedNums[lo] + (sortedNums[hi] - sortedNums[lo]) * (idx - lo);
}

function localDateKey(tsMs) {
  const d = new Date(tsMs);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function rangeCutoffMs(range) {
  const now = new Date();
  if (range === 'today') return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (range === '7d') return Date.now() - 7 * 24 * 60 * 60 * 1000;
  if (range === '30d') return Date.now() - 30 * 24 * 60 * 60 * 1000;
  return 0;
}

export function aggregateTurns(turns) {
  let uncachedInput = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let totalInput = 0;
  let output = 0;
  let thinking = 0;
  let response = 0;

  let hitCalls = 0;
  let warmInput = 0;
  let warmCacheRead = 0;

  let validStreamOut = 0;
  let validStreamSec = 0;
  let allStreamOut = 0;
  let allStreamSec = 0;
  let shortBurstCalls = 0;
  const streamTpsSamples = [];

  let e2eOut = 0;
  let e2eDurSec = 0;

  const ttftSamples = [];
  let ttftSum = 0;

  let inputCost = 0;
  let cacheReadCost = 0;
  let totalInputCost = 0;
  let thinkingCost = 0;
  let responseCost = 0;
  let outputCost = 0;
  let totalCost = 0;
  let cacheSavings = 0;
  let pricedCalls = 0;
  let unpricedCalls = 0;
  const unpricedModelSet = new Set();

  for (const t of turns) {
    uncachedInput += t.uncachedInput;
    cacheRead += t.cacheRead;
    cacheWrite += t.cacheWrite;
    totalInput += t.totalInput;
    output += t.outputTokens;
    thinking += t.thinkingTokens;
    response += t.responseTokens;

    if (t.cacheRead > 0) hitCalls++;
    if (t.turnNo > 1 || t.cacheRead > 0) {
      warmInput += t.totalInput;
      warmCacheRead += t.cacheRead;
    }

    if (t.isShortBurst) shortBurstCalls++;
    if (t.outputTokens > 0 && t.streamSec !== null && t.streamSec > 0) {
      allStreamOut += t.outputTokens;
      allStreamSec += t.streamSec;
      if (t.streamSec >= MIN_STREAM_SEC_FOR_TPS) {
        validStreamOut += t.outputTokens;
        validStreamSec += t.streamSec;
        streamTpsSamples.push(t.outputTokens / t.streamSec);
      }
    }

    if (t.outputTokens > 0 && t.totalDurationSec !== null && t.totalDurationSec > 0) {
      e2eOut += t.outputTokens;
      e2eDurSec += t.totalDurationSec;
    }

    if (t.ttftSec !== null) {
      ttftSamples.push(t.ttftSec);
      ttftSum += t.ttftSec;
    }

    const tc =
      t.cost && typeof t.cost.priced === 'boolean'
        ? t.cost
        : calculateTurnCost(t, matchModelPricing(t.model, t.modelSlug || ''));
    if (tc.priced) {
      pricedCalls++;
      inputCost += tc.inputCost;
      cacheReadCost += tc.cacheReadCost;
      totalInputCost += tc.totalInputCost;
      thinkingCost += tc.thinkingCost;
      responseCost += tc.responseCost;
      outputCost += tc.outputCost;
      totalCost += tc.totalCost;
      cacheSavings += tc.cacheSavings;
    } else {
      unpricedCalls++;
      if (t.model) unpricedModelSet.add(t.model);
    }
  }

  streamTpsSamples.sort((a, b) => a - b);
  ttftSamples.sort((a, b) => a - b);

  const weightedStreamTps =
    validStreamSec > 0
      ? validStreamOut / validStreamSec
      : allStreamSec > 0
        ? allStreamOut / allStreamSec
        : null;

  return {
    callCount: turns.length,
    tokens: {
      total: totalInput + output,
      input: totalInput,
      uncachedInput,
      cacheRead,
      cacheWrite,
      output,
      thinking,
      response,
    },
    cache: {
      hitRate: totalInput > 0 ? cacheRead / totalInput : null,
      warmHitRate: warmInput > 0 ? warmCacheRead / warmInput : null,
      hitCalls,
    },
    speed: {
      weightedStreamTps,
      medianStreamTps: percentile(streamTpsSamples, 0.5),
      peakStreamTps: streamTpsSamples.length ? streamTpsSamples[streamTpsSamples.length - 1] : null,
      weightedE2eTps: e2eDurSec > 0 ? e2eOut / e2eDurSec : null,
      validSpeedCalls: streamTpsSamples.length,
      shortBurstCalls,
    },
    ttft: {
      avgSec: ttftSamples.length ? ttftSum / ttftSamples.length : null,
      medianSec: percentile(ttftSamples, 0.5),
      p95Sec: percentile(ttftSamples, 0.95),
      minSec: ttftSamples.length ? ttftSamples[0] : null,
      maxSec: ttftSamples.length ? ttftSamples[ttftSamples.length - 1] : null,
      sampleCount: ttftSamples.length,
    },
    cost: {
      total: pricedCalls > 0 ? totalCost : null,
      input: pricedCalls > 0 ? inputCost : null,
      cacheRead: pricedCalls > 0 ? cacheReadCost : null,
      totalInput: pricedCalls > 0 ? totalInputCost : null,
      output: pricedCalls > 0 ? outputCost : null,
      thinking: pricedCalls > 0 ? thinkingCost : null,
      response: pricedCalls > 0 ? responseCost : null,
      cacheSavings: pricedCalls > 0 ? cacheSavings : null,
      pricedCalls,
      unpricedCalls,
      unpricedModels: [...unpricedModelSet].sort(),
    },
  };
}

function groupByModel(turns) {
  const buckets = new Map();
  for (const t of turns) {
    let list = buckets.get(t.model);
    if (!list) {
      list = [];
      buckets.set(t.model, list);
    }
    list.push(t);
  }
  const rows = [];
  for (const [model, list] of buckets.entries()) {
    const agg = aggregateTurns(list);
    let pricing = null;
    for (const t of list) {
      pricing = matchModelPricing(t.model, t.modelSlug || '');
      if (pricing) break;
    }
    rows.push({
      model,
      callCount: agg.callCount,
      weightedStreamTps: agg.speed.weightedStreamTps,
      medianStreamTps: agg.speed.medianStreamTps,
      weightedE2eTps: agg.speed.weightedE2eTps,
      avgTtftSec: agg.ttft.avgSec,
      medianTtftSec: agg.ttft.medianSec,
      cacheHitRate: agg.cache.hitRate,
      tokens: agg.tokens,
      cost: agg.cost,
      pricing,
    });
  }
  rows.sort((a, b) => b.tokens.total - a.tokens.total);
  return rows;
}

function groupByDay(turns) {
  const buckets = new Map();
  for (const t of turns) {
    if (!t.timestampMs) continue;
    const key = localDateKey(t.timestampMs);
    let list = buckets.get(key);
    if (!list) {
      list = [];
      buckets.set(key, list);
    }
    list.push(t);
  }
  const rows = [];
  for (const [date, list] of buckets.entries()) {
    const agg = aggregateTurns(list);
    rows.push({
      date,
      callCount: agg.callCount,
      weightedStreamTps: agg.speed.weightedStreamTps,
      medianTtftSec: agg.ttft.medianSec,
      avgTtftSec: agg.ttft.avgSec,
      cacheHitRate: agg.cache.hitRate,
      tokens: agg.tokens,
      cost: agg.cost,
    });
  }
  rows.sort((a, b) => a.date.localeCompare(b.date));
  return rows;
}

export function buildConversationMetrics(appDataDir, convId, { model = 'all' } = {}) {
  const { map: summaries } = getSummariesResult(appDataDir);
  const parsed = parseConversationDb(appDataDir, convId);
  const display = resolveConversationDisplay(summaries, convId, parsed?.parentRefConvId || '');
  const allTurns = parsed ? parsed.turns : [];

  const availableModels = [...new Set(allTurns.map((t) => t.model))].sort();
  const filteredTurns = model && model !== 'all' ? allTurns.filter((t) => t.model === model) : allTurns;

  const summary = aggregateTurns(filteredTurns);
  const byModel = groupByModel(allTurns);

  const etagInput = JSON.stringify([
    'current',
    convId || '',
    model || 'all',
    parsed?.key || 'none',
    display.title,
    PRICING_UPDATED_AT,
  ]);
  const etag = createHash('sha256').update(etagInput).digest('hex').slice(0, 20);

  return {
    scope: 'current',
    conversationId: convId || null,
    conversationTitle: display.title,
    isSubagent: display.isSubagent,
    agentName: display.agentName,
    exists: Boolean(parsed),
    model: model || 'all',
    availableModels,
    summary,
    byModel,
    turns: filteredTurns,
    pricing: {
      updatedAt: PRICING_UPDATED_AT,
      catalog: getPricingCatalog(),
    },
    etag,
    updatedAt: Date.now(),
  };
}

export function buildGlobalMetrics(appDataDir, { range = '7d', model = 'all' } = {}) {
  const { key: summariesKey, map: summaries } = getSummariesResult(appDataDir);
  const ids = listConversationIds(appDataDir);
  const cutoff = rangeCutoffMs(range);

  const allInRange = [];
  const convRecords = [];
  const fpParts = [];

  for (const id of ids) {
    const parsed = parseConversationDb(appDataDir, id);
    if (!parsed) continue;
    fpParts.push(`${id}:${parsed.key}`);

    const rangeTurns = cutoff > 0 ? parsed.turns.filter((t) => t.timestampMs >= cutoff) : parsed.turns;
    if (!rangeTurns.length) continue;

    for (const t of rangeTurns) allInRange.push(t);

    const modelTurns = model && model !== 'all' ? rangeTurns.filter((t) => t.model === model) : rangeTurns;
    if (!modelTurns.length) continue;

    const agg = aggregateTurns(modelTurns);
    const display = resolveConversationDisplay(summaries, id, parsed.parentRefConvId || '');
    const lastTs = modelTurns.reduce((mx, t) => Math.max(mx, t.timestampMs || 0), parsed.lastModifiedMs);
    const modelCounts = new Map();
    for (const t of modelTurns) {
      modelCounts.set(t.model, (modelCounts.get(t.model) || 0) + 1);
    }
    const primaryModel = [...modelCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || 'Unknown';

    convRecords.push({
      conversationId: id,
      title: display.title,
      displayTitle: display.displayTitle,
      agentName: display.agentName,
      isSubagent: display.isSubagent,
      parentConversationId: display.parentConversationId,
      primaryModel,
      lastModifiedMs: lastTs,
      callCount: agg.callCount,
      weightedStreamTps: agg.speed.weightedStreamTps,
      medianTtftSec: agg.ttft.medianSec,
      cacheHitRate: agg.cache.hitRate,
      tokens: agg.tokens,
      cost: agg.cost,
    });
  }

  const availableModels = [...new Set(allInRange.map((t) => t.model))].sort();
  const filteredTurns = model && model !== 'all' ? allInRange.filter((t) => t.model === model) : allInRange;

  const summary = aggregateTurns(filteredTurns);
  const byModel = groupByModel(allInRange);
  const daily = groupByDay(filteredTurns);

  convRecords.sort((a, b) => b.lastModifiedMs - a.lastModifiedMs);

  const etagInput = JSON.stringify([
    'global',
    range,
    model,
    summariesKey,
    PRICING_UPDATED_AT,
    fpParts.sort(),
  ]);
  const etag = createHash('sha256').update(etagInput).digest('hex').slice(0, 20);

  return {
    scope: 'global',
    range,
    model: model || 'all',
    availableModels,
    conversationCount: convRecords.length,
    totalDbCount: ids.length,
    summary,
    byModel,
    daily,
    conversations: convRecords,
    pricing: {
      updatedAt: PRICING_UPDATED_AT,
      catalog: getPricingCatalog(),
    },
    etag,
    updatedAt: Date.now(),
  };
}
