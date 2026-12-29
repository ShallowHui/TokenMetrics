/**
 * Token Metrics — Antigravity UI Sidecar Backend.
 *
 * Strictly read-only HTTP backend powered by `sidecar_sdk` and Node.js built-ins.
 * Zero external npm dependencies.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Response, SidecarApp } from 'sidecar_sdk';
import {
  buildConversationMetrics,
  buildGlobalMetrics,
  listConversationIds,
  resolveAppDataDir,
} from './parser.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const VALID_RANGES = new Set(['today', '7d', '30d', 'all']);

const STATIC_FILES = {
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
};

const appDataDir = resolveAppDataDir();
console.log(`[token_metrics] appDataDir=${appDataDir}`);

const app = new SidecarApp();

app.page('/', () => readFileSync(join(__dirname, 'index.html'), 'utf-8'));

for (const [route, [file, contentType]] of Object.entries(STATIC_FILES)) {
  app.api(
    route,
    () =>
      new Response(readFileSync(join(__dirname, file), 'utf-8'), {
        contentType,
        headers: { 'Cache-Control': 'no-cache' },
      }),
    'GET',
  );
}

app.api(
  '/api/health',
  () => ({
    ok: true,
    appDataDir,
    dbCount: listConversationIds(appDataDir).length,
    nodeVersion: process.version,
  }),
  'GET',
);

app.api(
  '/api/metrics',
  (data) => {
    const scope = data.scope === 'global' ? 'global' : 'current';
    const model = typeof data.model === 'string' && data.model.trim() ? data.model.trim() : 'all';
    const range = VALID_RANGES.has(data.range) ? data.range : '7d';
    const clientEtag = typeof data.etag === 'string' ? data.etag : '';

    let payload;
    if (scope === 'global') {
      payload = buildGlobalMetrics(appDataDir, { range, model });
    } else {
      const convId =
        (typeof data.conversationId === 'string' && data.conversationId.trim()) ||
        app.config.conversationId ||
        '';
      payload = buildConversationMetrics(appDataDir, convId, { model });
    }

    if (clientEtag && payload.etag === clientEtag) {
      return {
        scope: payload.scope,
        unchanged: true,
        etag: payload.etag,
        updatedAt: Date.now(),
      };
    }

    return payload;
  },
  'GET',
);

app.run();
