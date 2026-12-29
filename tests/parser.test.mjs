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
} from '../sidecars/token_metrics/parser.mjs';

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
});
