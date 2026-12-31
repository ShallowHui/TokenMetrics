import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';
import {
  aggregateTurns,
  buildConversationMetrics,
  buildGlobalMetrics,
  decodeWire,
  parseConversationDb,
  resolveConversationDisplay,
} from '../sidecars/token_metrics/parser.mjs';
import {
  PRICING_UPDATED_AT,
  calculateTurnCost,
  getPricingCatalog,
  matchModelPricing,
} from '../sidecars/token_metrics/pricing.mjs';

// ---------------------------------------------------------------------------
// Minimal Protobuf wire encoder helpers for synthetic test fixtures
// ---------------------------------------------------------------------------

function encodeVarint(val) {
  let v = BigInt(val);
  if (v < 0n) v += 0x10000000000000000n;
  const bytes = [];
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    bytes.push(b);
  } while (v > 0n);
  return Buffer.from(bytes);
}

function fieldVarint(fieldNum, val) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(val)]);
}

function fieldBytes(fieldNum, buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf, 'utf8');
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(b.length), b]);
}

function encodeDuration(sec, nanos = 0) {
  return Buffer.concat([fieldVarint(1, sec), fieldVarint(2, nanos)]);
}

function encodeTimestamp(ms) {
  const sec = Math.floor(ms / 1000);
  const nanos = (ms % 1000) * 1_000_000;
  return Buffer.concat([fieldVarint(1, sec), fieldVarint(2, nanos)]);
}

function encodeGenMetadata({
  uncachedInput = 0,
  outputTokens = 0,
  cacheWrite = 0,
  cacheRead = 0,
  thinkingTokens = 0,
  responseTokens = 0,
  ttftSec = null,
  streamSec = null,
  modelDisplay = 'Gemini Neon (XHigh)',
  modelSlug = '',
  stepIndices = [0],
}) {
  const usageParts = [];
  if (uncachedInput) usageParts.push(fieldVarint(2, uncachedInput));
  if (outputTokens) usageParts.push(fieldVarint(3, outputTokens));
  if (cacheWrite) usageParts.push(fieldVarint(4, cacheWrite));
  if (cacheRead) usageParts.push(fieldVarint(5, cacheRead));
  if (thinkingTokens) usageParts.push(fieldVarint(9, thinkingTokens));
  if (responseTokens) usageParts.push(fieldVarint(10, responseTokens));

  const chatMetaParts = [
    fieldBytes(4, Buffer.concat(usageParts)),
    fieldBytes(21, Buffer.from(modelDisplay, 'utf8')),
  ];
  if (modelSlug) {
    chatMetaParts.push(fieldBytes(19, Buffer.from(modelSlug, 'utf8')));
  }
  if (ttftSec !== null) {
    const s = Math.floor(ttftSec);
    const ns = Math.round((ttftSec - s) * 1e9);
    chatMetaParts.push(fieldBytes(11, encodeDuration(s, ns)));
  }
  if (streamSec !== null) {
    const s = Math.floor(streamSec);
    const ns = Math.round((streamSec - s) * 1e9);
    chatMetaParts.push(fieldBytes(12, encodeDuration(s, ns)));
  }

  const packedSteps = Buffer.concat(stepIndices.map((idx) => encodeVarint(idx)));
  return Buffer.concat([
    fieldBytes(1, Buffer.concat(chatMetaParts)),
    fieldBytes(2, packedSteps),
  ]);
}

function encodeStepMeta({ createdAtMs, viewableAtMs = null, finishedAtMs = null }) {
  const parts = [];
  if (createdAtMs) parts.push(fieldBytes(1, encodeTimestamp(createdAtMs)));
  if (viewableAtMs) parts.push(fieldBytes(6, encodeTimestamp(viewableAtMs)));
  if (finishedAtMs) parts.push(fieldBytes(7, encodeTimestamp(finishedAtMs)));
  return Buffer.concat(parts);
}

function createFixtureDir() {
  const root = mkdtempSync(join(tmpdir(), 'token-metrics-test-'));
  mkdirSync(join(root, 'conversations'), { recursive: true });
  return root;
}

describe('Token Metrics parser', () => {
  const tempDirs = [];

  after(() => {
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('decodes Protobuf wire fields cleanly', () => {
    const payload = Buffer.concat([
      fieldVarint(1, 42),
      fieldBytes(2, Buffer.from('hello', 'utf8')),
    ]);
    const fields = decodeWire(payload);
    assert.equal(fields.length, 2);
    assert.equal(fields[0].f, 1);
    assert.equal(fields[0].v, 42n);
    assert.equal(fields[1].f, 2);
    assert.equal(Buffer.from(fields[1].raw).toString('utf8'), 'hello');
  });

  it('aggregates weighted speed, TTFT percentiles, cache hit rates, and filters short bursts', () => {
    const turns = [
      {
        turnNo: 1,
        model: 'Model A',
        uncachedInput: 10000,
        cacheRead: 0,
        cacheWrite: 0,
        totalInput: 10000,
        outputTokens: 1000,
        thinkingTokens: 600,
        responseTokens: 400,
        totalTokens: 11000,
        cacheHitRate: 0,
        ttftSec: 4.0,
        streamSec: 5.0,
        totalDurationSec: 9.0,
        streamTps: 200,
        rawStreamTps: 200,
        e2eTps: 1000 / 9,
        isShortBurst: false,
      },
      {
        turnNo: 2,
        model: 'Model A',
        uncachedInput: 2000,
        cacheRead: 10000,
        cacheWrite: 0,
        totalInput: 12000,
        outputTokens: 500,
        thinkingTokens: 300,
        responseTokens: 200,
        totalTokens: 12500,
        cacheHitRate: 10000 / 12000,
        ttftSec: 2.0,
        streamSec: 5.0,
        totalDurationSec: 7.0,
        streamTps: 100,
        rawStreamTps: 100,
        e2eTps: 500 / 7,
        isShortBurst: false,
      },
      {
        // Short burst (< 0.25s) should be excluded from stream TPS median/peak
        turnNo: 3,
        model: 'Model A',
        uncachedInput: 1000,
        cacheRead: 12000,
        cacheWrite: 0,
        totalInput: 13000,
        outputTokens: 60,
        thinkingTokens: 0,
        responseTokens: 60,
        totalTokens: 13060,
        cacheHitRate: 12000 / 13000,
        ttftSec: 1.0,
        streamSec: 0.05,
        totalDurationSec: 1.05,
        streamTps: null,
        rawStreamTps: 1200,
        e2eTps: 60 / 1.05,
        isShortBurst: true,
      },
    ];

    const agg = aggregateTurns(turns);
    assert.equal(agg.callCount, 3);
    assert.equal(agg.tokens.total, 36560);
    assert.equal(agg.tokens.input, 35000);
    assert.equal(agg.tokens.output, 1560);
    assert.equal(agg.tokens.thinking, 900);
    assert.equal(agg.tokens.response, 660);

    // Weighted stream TPS uses valid turns (1000 + 500) / (5 + 5) = 150
    assert.ok(Math.abs(agg.speed.weightedStreamTps - 150) < 1e-6);
    assert.equal(agg.speed.medianStreamTps, 150);
    assert.equal(agg.speed.peakStreamTps, 200);
    assert.equal(agg.speed.shortBurstCalls, 1);

    // Cache hit rate: 22000 / 35000; warm hit rate (turns 2+3): 22000 / 25000 = 0.88
    assert.ok(Math.abs(agg.cache.hitRate - 22000 / 35000) < 1e-6);
    assert.ok(Math.abs(agg.cache.warmHitRate - 0.88) < 1e-6);

    // TTFT: [1.0, 2.0, 4.0] -> avg 7/3, median 2.0
    assert.ok(Math.abs(agg.ttft.avgSec - 7 / 3) < 1e-6);
    assert.equal(agg.ttft.medianSec, 2.0);
    assert.equal(agg.ttft.minSec, 1.0);
    assert.equal(agg.ttft.maxSec, 4.0);
  });

  it('parses synthetic SQLite conversation DBs, rejects path traversal, and builds global metrics', () => {
    const appDir = createFixtureDir();
    tempDirs.push(appDir);

    const convA = 'conv-alpha-11111111';
    const convB = 'conv-beta-22222222';
    const now = Date.now();
    const tenDaysAgo = now - 10 * 24 * 60 * 60 * 1000;

    // Create conversation_summaries.db
    const sumDb = new DatabaseSync(join(appDir, 'conversation_summaries.db'));
    sumDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        preview TEXT,
        last_modified_time TEXT,
        step_count INTEGER
      );
    `);
    const insSum = sumDb.prepare(
      'INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)',
    );
    insSum.run(convA, 'Recent Session', '', new Date(now).toISOString(), 4);
    insSum.run(convB, 'Older Session', '', new Date(tenDaysAgo).toISOString(), 2);
    sumDb.close();

    // Create convA DB (2 turns: normal + step-timing fallback)
    const dbA = new DatabaseSync(join(appDir, 'conversations', `${convA}.db`));
    dbA.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);
    `);
    dbA
      .prepare('INSERT INTO steps VALUES (?, ?)')
      .run(1, encodeStepMeta({ createdAtMs: now - 60_000 }));
    dbA
      .prepare('INSERT INTO steps VALUES (?, ?)')
      .run(
        2,
        encodeStepMeta({
          createdAtMs: now - 20_000,
          viewableAtMs: now - 17_000, // 3s TTFT fallback
          finishedAtMs: now - 13_000, // 4s stream fallback
        }),
      );
    dbA.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
      0,
      encodeGenMetadata({
        uncachedInput: 5000,
        cacheRead: 15000,
        outputTokens: 600,
        thinkingTokens: 200,
        responseTokens: 400,
        ttftSec: 2.5,
        streamSec: 3.0,
        modelDisplay: 'Gemini Neon (XHigh)',
        stepIndices: [1],
      }),
    );
    dbA.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
      1,
      encodeGenMetadata({
        uncachedInput: 1000,
        cacheRead: 19000,
        outputTokens: 400,
        thinkingTokens: 0,
        responseTokens: 400,
        ttftSec: null,
        streamSec: null,
        modelDisplay: 'Gemini Carbon (High)',
        stepIndices: [2],
      }),
    );
    dbA.close();

    // Create convB DB (older than 7d)
    const dbB = new DatabaseSync(join(appDir, 'conversations', `${convB}.db`));
    dbB.exec(`
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);
    `);
    dbB.prepare('INSERT INTO steps VALUES (?, ?)').run(1, encodeStepMeta({ createdAtMs: tenDaysAgo }));
    dbB.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
      0,
      encodeGenMetadata({
        uncachedInput: 8000,
        cacheRead: 0,
        outputTokens: 500,
        ttftSec: 1.5,
        streamSec: 2.5,
        modelDisplay: 'Gemini Neon (XHigh)',
        stepIndices: [1],
      }),
    );
    dbB.close();

    // Security: path traversal ID must be rejected
    assert.equal(parseConversationDb(appDir, '../conversation_summaries'), null);
    assert.equal(parseConversationDb(appDir, 'short'), null);

    // Current conversation metrics
    const cur = buildConversationMetrics(appDir, convA);
    assert.equal(cur.exists, true);
    assert.equal(cur.conversationTitle, 'Recent Session');
    assert.equal(cur.summary.callCount, 2);
    assert.equal(cur.turns[0].streamTps, 200);
    assert.equal(cur.turns[1].ttftSec, 3);
    assert.equal(cur.turns[1].streamTps, 100);
    assert.equal(cur.byModel.length, 2);

    // Model filter
    const curFiltered = buildConversationMetrics(appDir, convA, { model: 'Gemini Carbon (High)' });
    assert.equal(curFiltered.summary.callCount, 1);
    assert.notEqual(curFiltered.etag, cur.etag);

    // ETag stability
    const curAgain = buildConversationMetrics(appDir, convA);
    assert.equal(curAgain.etag, cur.etag);

    // Global metrics: 7d includes only convA; all includes convA + convB
    const g7d = buildGlobalMetrics(appDir, { range: '7d' });
    assert.equal(g7d.conversationCount, 1);
    assert.equal(g7d.summary.callCount, 2);

    const gAll = buildGlobalMetrics(appDir, { range: 'all' });
    assert.equal(gAll.conversationCount, 2);
    assert.equal(gAll.summary.callCount, 3);
  });

  it('resolves subagent and parent_references conversation titles cleanly', () => {
    const appDir = createFixtureDir();
    tempDirs.push(appDir);

    const parentId = 'parent-conv-11111111';
    const subSummaryId = 'sub-agent-22222222';
    const nestedSubId = 'nested-sub-33333333';
    const parentRefSubId = 'parentref-44444444';
    const orphanId = 'orphan-db-55555555';
    const now = Date.now();

    const sumDb = new DatabaseSync(join(appDir, 'conversation_summaries.db'));
    sumDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        preview TEXT NOT NULL DEFAULT '',
        last_modified_time TEXT NOT NULL DEFAULT '',
        step_count INTEGER NOT NULL DEFAULT 0,
        agent_name TEXT NOT NULL DEFAULT '',
        parent_conversation_id TEXT NOT NULL DEFAULT '',
        nesting_depth INTEGER NOT NULL DEFAULT 0
      );
    `);
    const insSum = sumDb.prepare(
      'INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
    insSum.run(parentId, 'Main Feature Design', '', new Date(now).toISOString(), 10, '', '', 0);
    insSum.run(subSummaryId, '', '', new Date(now).toISOString(), 4, 'browser', parentId, 1);
    insSum.run(nestedSubId, '', '', new Date(now).toISOString(), 2, 'research', subSummaryId, 2);
    sumDb.close();

    const makeConvDb = (convId, { parentRefRootId = '' } = {}) => {
      const db = new DatabaseSync(join(appDir, 'conversations', `${convId}.db`));
      db.exec(`
        CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
        CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);
        CREATE TABLE parent_references (idx INTEGER PRIMARY KEY, data BLOB);
      `);
      db.prepare('INSERT INTO steps VALUES (?, ?)').run(1, encodeStepMeta({ createdAtMs: now }));
      db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
        0,
        encodeGenMetadata({
          uncachedInput: 1000,
          cacheRead: 4000,
          outputTokens: 200,
          ttftSec: 1.0,
          streamSec: 2.0,
          stepIndices: [1],
        }),
      );
      if (parentRefRootId) {
        const prBlob = Buffer.concat([
          fieldBytes(1, Buffer.from('traj-uuid-00000000', 'utf8')),
          fieldBytes(6, Buffer.from(parentRefRootId, 'utf8')),
        ]);
        db.prepare('INSERT INTO parent_references VALUES (?, ?)').run(0, prBlob);
      }
      db.close();
    };

    makeConvDb(parentId, { parentRefRootId: parentId }); // self-referencing parent_references must NOT mark top-level conv as subagent
    makeConvDb(subSummaryId);
    makeConvDb(nestedSubId);
    makeConvDb(parentRefSubId, { parentRefRootId: parentId });
    makeConvDb(orphanId);

    const globalData = buildGlobalMetrics(appDir, { range: 'all' });
    const byId = new Map(globalData.conversations.map((c) => [c.conversationId, c]));

    assert.equal(byId.get(parentId).title, 'Main Feature Design');
    assert.equal(byId.get(parentId).isSubagent, false);
    assert.equal(byId.get(parentId).parentConversationId, '');

    assert.equal(byId.get(subSummaryId).title, 'Main Feature Design · browser');
    assert.equal(byId.get(subSummaryId).displayTitle, 'Main Feature Design');
    assert.equal(byId.get(subSummaryId).agentName, 'browser');
    assert.equal(byId.get(subSummaryId).isSubagent, true);

    assert.equal(byId.get(nestedSubId).title, 'Main Feature Design · research');
    assert.equal(byId.get(nestedSubId).isSubagent, true);

    assert.equal(byId.get(parentRefSubId).title, 'Main Feature Design · 子会话');
    assert.equal(byId.get(parentRefSubId).displayTitle, 'Main Feature Design');
    assert.equal(byId.get(parentRefSubId).isSubagent, true);

    assert.equal(byId.get(orphanId).title, '未命名对话 (orphan-d)');
    assert.equal(byId.get(orphanId).isSubagent, false);

    // Current scope on a subagent also resolves its full composite title
    const curSub = buildConversationMetrics(appDir, subSummaryId);
    assert.equal(curSub.conversationTitle, 'Main Feature Design · browser');
    assert.equal(curSub.isSubagent, true);

    // Subagent whose parent is deleted falls back to agent name
    const deletedParentDisplay = resolveConversationDisplay(
      new Map([[subSummaryId, { title: '', agentName: 'research', parentConversationId: 'gone-11111111', nestingDepth: 1 }]]),
      subSummaryId,
    );
    assert.equal(deletedParentDisplay.title, '子代理 · research');
    assert.equal(deletedParentDisplay.displayTitle, '子代理');
  });

  it('returns all matching conversations without truncating at 60', () => {
    const appDir = createFixtureDir();
    tempDirs.push(appDir);
    const now = Date.now();
    const total = 65;

    for (let i = 0; i < total; i++) {
      const id = `conv-bulk-${String(i).padStart(4, '0')}`;
      const db = new DatabaseSync(join(appDir, 'conversations', `${id}.db`));
      db.exec(`
        CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
        CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);
      `);
      db.prepare('INSERT INTO steps VALUES (?, ?)').run(1, encodeStepMeta({ createdAtMs: now - i * 1000 }));
      db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
        0,
        encodeGenMetadata({
          uncachedInput: 100 + i,
          cacheRead: 200,
          outputTokens: 50,
          ttftSec: 1.0,
          streamSec: 1.0,
          stepIndices: [1],
        }),
      );
      db.close();
    }

    const g = buildGlobalMetrics(appDir, { range: 'all' });
    assert.equal(g.conversationCount, total);
    assert.equal(g.conversations.length, total);
  });

  it('matches all 6 Antigravity models cleanly and rejects unpriced or orchestrator labels', () => {
    const catalog = getPricingCatalog();
    assert.equal(catalog.length, 6);

    assert.equal(matchModelPricing('Gemini Carbon (High)')?.id, 'gemini-4-carbon');
    assert.equal(matchModelPricing('Gemini 4 Carbon')?.id, 'gemini-4-carbon');
    assert.equal(matchModelPricing('Gemini Argon (XHigh)')?.id, 'gemini-4-carbon');
    assert.equal(matchModelPricing('Gemini Neon (XHigh)')?.id, 'gemini-4-neon');
    assert.equal(matchModelPricing('', 'models/gemini-4-neon-preview')?.id, 'gemini-4-neon');
    assert.equal(matchModelPricing('Gemini Hydrogen (Medium)')?.id, 'gemini-4-hydrogen');
    assert.equal(matchModelPricing('Gemini Helium (Minimal)')?.id, 'gemini-4-helium');
    assert.equal(matchModelPricing('', 'gemini-helium')?.id, 'gemini-4-helium');
    assert.equal(matchModelPricing('Claude Opus 5.5 (Thinking)')?.id, 'claude-opus-5.5');
    assert.equal(
      matchModelPricing('', 'publishers/anthropic/models/claude-opus-5-5@20261015')?.id,
      'claude-opus-5.5',
    );
    assert.equal(matchModelPricing('Claude Sonnet 5.5 (Thinking)')?.id, 'claude-sonnet-5.5');
    assert.equal(matchModelPricing('', 'claude-5-5-sonnet-thinking')?.id, 'claude-sonnet-5.5');

    // Canonical modelSlug takes priority over an arbitrary display alias
    assert.equal(matchModelPricing('Custom Display Name', 'gemini-4-neon')?.id, 'gemini-4-neon');

    // Explicitly unpriced / excluded models must return null
    assert.equal(matchModelPricing('Orchestrator'), null);
    assert.equal(matchModelPricing('Orchestrator (Neon)'), null);
    assert.equal(matchModelPricing('Claude Opus 4.6 (Thinking)'), null);
    assert.equal(matchModelPricing('Gemini 3.1 Pro (High)'), null);
    assert.equal(matchModelPricing('Model #999'), null);
    assert.equal(matchModelPricing('Unknown'), null);
    assert.equal(matchModelPricing(''), null);
  });

  it('computes single-turn cost, cache savings, and preserves 4-segment sum invariant', () => {
    const neon = matchModelPricing('Gemini Neon (XHigh)');
    assert.ok(neon);

    const cost = calculateTurnCost(
      {
        uncachedInput: 100_000,
        cacheWrite: 50_000,
        cacheRead: 800_000,
        outputTokens: 20_000,
        thinkingTokens: 12_000,
        responseTokens: 8_000,
      },
      neon,
    );

    assert.equal(cost.priced, true);
    assert.ok(Math.abs(cost.inputCost - 0.45) < 1e-12); // (100k + 50k) * $3 / 1M
    assert.ok(Math.abs(cost.cacheReadCost - 0.12) < 1e-12); // 800k * $0.15 / 1M
    assert.ok(Math.abs(cost.totalInputCost - 0.57) < 1e-12);
    assert.ok(Math.abs(cost.thinkingCost - 0.18) < 1e-12); // 12k * $15 / 1M
    assert.ok(Math.abs(cost.responseCost - 0.12) < 1e-12); // 8k * $15 / 1M
    assert.ok(Math.abs(cost.outputCost - 0.30) < 1e-12);
    assert.ok(Math.abs(cost.totalCost - 0.87) < 1e-12);
    assert.ok(Math.abs(cost.cacheSavings - 2.28) < 1e-12); // 800k * ($3 - $0.15) / 1M
    assert.ok(
      Math.abs(cost.inputCost + cost.cacheReadCost + cost.thinkingCost + cost.responseCost - cost.totalCost) <
        1e-12,
    );

    // Clamping safety when thinkingTokens > outputTokens
    const clamped = calculateTurnCost(
      {
        uncachedInput: 0,
        cacheWrite: 0,
        cacheRead: 0,
        outputTokens: 1000,
        thinkingTokens: 1500,
        responseTokens: 0,
      },
      neon,
    );
    assert.ok(Math.abs(clamped.thinkingCost + clamped.responseCost - clamped.outputCost) < 1e-12);

    // Unpriced turn returns null amounts
    const unpriced = calculateTurnCost({ uncachedInput: 1000, outputTokens: 500 }, null);
    assert.equal(unpriced.priced, false);
    assert.equal(unpriced.totalCost, null);
    assert.equal(unpriced.cacheSavings, null);
  });

  it('aggregates mixed priced/unpriced turns across current and global metrics with pricing metadata', () => {
    const appDir = createFixtureDir();
    tempDirs.push(appDir);

    const convMixed = 'conv-cost-mixed-1111';
    const convUnpriced = 'conv-cost-unpriced-2';
    const now = Date.now();

    const dbMixed = new DatabaseSync(join(appDir, 'conversations', `${convMixed}.db`));
    dbMixed.exec(`
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);
    `);
    dbMixed.prepare('INSERT INTO steps VALUES (?, ?)').run(1, encodeStepMeta({ createdAtMs: now - 30_000 }));
    dbMixed.prepare('INSERT INTO steps VALUES (?, ?)').run(2, encodeStepMeta({ createdAtMs: now - 20_000 }));
    dbMixed.prepare('INSERT INTO steps VALUES (?, ?)').run(3, encodeStepMeta({ createdAtMs: now - 10_000 }));

    // Turn 1: Gemini Neon — 100k uncached + 200k cacheRead + 10k output (6k thinking / 4k response)
    // Cost: 0.1*3 + 0.2*0.15 + 0.01*15 = 0.30 + 0.03 + 0.15 = $0.48; Savings: 0.2*(3 - 0.15) = $0.57
    dbMixed.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
      0,
      encodeGenMetadata({
        uncachedInput: 100_000,
        cacheRead: 200_000,
        outputTokens: 10_000,
        thinkingTokens: 6_000,
        responseTokens: 4_000,
        ttftSec: 1.0,
        streamSec: 2.0,
        modelDisplay: 'Gemini Neon (XHigh)',
        stepIndices: [1],
      }),
    );

    // Turn 2: Claude Sonnet 5.5 via slug — 50k uncached + 50k cacheWrite + 100k cacheRead + 20k output
    // Cost: 0.1*2 + 0.1*0.1 + 0.02*10 = 0.20 + 0.01 + 0.20 = $0.41; Savings: 0.1*(2 - 0.1) = $0.19
    dbMixed.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
      1,
      encodeGenMetadata({
        uncachedInput: 50_000,
        cacheWrite: 50_000,
        cacheRead: 100_000,
        outputTokens: 20_000,
        thinkingTokens: 0,
        responseTokens: 20_000,
        ttftSec: 1.2,
        streamSec: 2.0,
        modelDisplay: 'Partner Sonnet Alias',
        modelSlug: 'claude-sonnet-5-5',
        stepIndices: [2],
      }),
    );

    // Turn 3: Unpriced legacy model
    dbMixed.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
      2,
      encodeGenMetadata({
        uncachedInput: 10_000,
        cacheRead: 0,
        outputTokens: 1_000,
        ttftSec: 1.0,
        streamSec: 1.0,
        modelDisplay: 'Claude Opus 4.6 (Thinking)',
        stepIndices: [3],
      }),
    );
    dbMixed.close();

    const dbUnpriced = new DatabaseSync(join(appDir, 'conversations', `${convUnpriced}.db`));
    dbUnpriced.exec(`
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);
    `);
    dbUnpriced.prepare('INSERT INTO steps VALUES (?, ?)').run(1, encodeStepMeta({ createdAtMs: now - 5_000 }));
    dbUnpriced.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
      0,
      encodeGenMetadata({
        uncachedInput: 5_000,
        outputTokens: 500,
        ttftSec: 1.0,
        streamSec: 1.0,
        modelDisplay: 'Legacy Unknown Model',
        stepIndices: [1],
      }),
    );
    dbUnpriced.close();

    const cur = buildConversationMetrics(appDir, convMixed);
    assert.equal(cur.pricing.updatedAt, PRICING_UPDATED_AT);
    assert.equal(cur.pricing.catalog.length, 6);
    assert.equal(cur.summary.cost.pricedCalls, 2);
    assert.equal(cur.summary.cost.unpricedCalls, 1);
    assert.deepEqual(cur.summary.cost.unpricedModels, ['Claude Opus 4.6 (Thinking)']);
    assert.ok(Math.abs(cur.summary.cost.total - 0.89) < 1e-12);
    assert.ok(Math.abs(cur.summary.cost.cacheSavings - 0.76) < 1e-12);
    assert.equal(cur.turns[0].cost.priced, true);
    assert.equal(cur.turns[1].cost.pricingId, 'claude-sonnet-5.5');
    assert.equal(cur.turns[2].cost.priced, false);
    assert.equal(cur.turns[2].cost.totalCost, null);

    const byModelMap = new Map(cur.byModel.map((m) => [m.model, m]));
    assert.equal(byModelMap.get('Gemini Neon (XHigh)').pricing.id, 'gemini-4-neon');
    assert.equal(byModelMap.get('Partner Sonnet Alias').pricing.id, 'claude-sonnet-5.5');
    assert.equal(byModelMap.get('Claude Opus 4.6 (Thinking)').pricing, null);
    assert.equal(byModelMap.get('Claude Opus 4.6 (Thinking)').cost.total, null);

    const curUnpriced = buildConversationMetrics(appDir, convUnpriced);
    assert.equal(curUnpriced.summary.cost.total, null);
    assert.equal(curUnpriced.summary.cost.pricedCalls, 0);
    assert.equal(curUnpriced.summary.cost.unpricedCalls, 1);

    const globalMetrics = buildGlobalMetrics(appDir, { range: '7d' });
    assert.equal(globalMetrics.pricing.updatedAt, PRICING_UPDATED_AT);
    assert.equal(globalMetrics.summary.cost.pricedCalls, 2);
    assert.equal(globalMetrics.summary.cost.unpricedCalls, 2);
    assert.ok(Math.abs(globalMetrics.summary.cost.total - 0.89) < 1e-12);
    assert.equal(globalMetrics.daily.length, 1);
    assert.ok(Math.abs(globalMetrics.daily[0].cost.total - 0.89) < 1e-12);

    const convMap = new Map(globalMetrics.conversations.map((c) => [c.conversationId, c]));
    assert.ok(Math.abs(convMap.get(convMixed).cost.total - 0.89) < 1e-12);
    assert.equal(convMap.get(convUnpriced).cost.total, null);
  });
});
