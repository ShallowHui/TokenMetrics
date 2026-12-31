/**
 * Validates plugin manifests, asset paths, JS syntax, version consistency,
 * and read-only / zero-network security invariants.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const ALLOWED_PLUGIN_KEYS = new Set([
  'name',
  'displayName',
  'version',
  'description',
  'logo',
  'suggestedPrompts',
  'author',
  'homepage',
  'repository',
  'disabled',
]);

const ALLOWED_LOGO_EXTS = new Set(['.png', '.svg', '.jpg', '.jpeg', '.webp']);

const RUNTIME_FILES = [
  'plugin.json',
  'README.md',
  'LICENSE',
  'assets/logo.svg',
  'sidecars/token_metrics/sidecar.json',
  'sidecars/token_metrics/package.json',
  'sidecars/token_metrics/main.mjs',
  'sidecars/token_metrics/pricing.mjs',
  'sidecars/token_metrics/parser.mjs',
  'sidecars/token_metrics/index.html',
  'sidecars/token_metrics/styles.css',
  'sidecars/token_metrics/app.js',
];

function readJson(relPath) {
  const full = join(ROOT, relPath);
  assert.ok(existsSync(full), `Missing required file: ${relPath}`);
  return JSON.parse(readFileSync(full, 'utf8'));
}

// 1. Ensure every runtime file exists
for (const rel of RUNTIME_FILES) {
  assert.ok(existsSync(join(ROOT, rel)), `Missing runtime file: ${rel}`);
}

// 2. Validate plugin.json strictly
const pluginJson = readJson('plugin.json');
for (const key of Object.keys(pluginJson)) {
  assert.ok(ALLOWED_PLUGIN_KEYS.has(key), `Unknown top-level key in plugin.json: "${key}"`);
}
assert.match(pluginJson.name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'plugin.json name must be lowercase kebab-case');
assert.match(pluginJson.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/, 'plugin.json version must be semver');
assert.ok(typeof pluginJson.description === 'string' && pluginJson.description.trim().length > 0, 'description required');

if (pluginJson.logo) {
  assert.ok(!isAbsolute(pluginJson.logo) && !/^https?:\/\//i.test(pluginJson.logo), 'logo must be a relative path');
  assert.ok(ALLOWED_LOGO_EXTS.has(extname(pluginJson.logo).toLowerCase()), 'unsupported logo extension');
  assert.ok(existsSync(join(ROOT, pluginJson.logo)), `logo asset missing: ${pluginJson.logo}`);
}
if (pluginJson.homepage) {
  assert.ok(pluginJson.homepage.startsWith('https://'), 'homepage must start with https://');
}
if (pluginJson.repository) {
  const repoUrl = typeof pluginJson.repository === 'string' ? pluginJson.repository : pluginJson.repository.url;
  assert.ok(typeof repoUrl === 'string' && repoUrl.startsWith('https://'), 'repository URL must start with https://');
}
if (pluginJson.author && typeof pluginJson.author === 'object' && pluginJson.author.url) {
  assert.ok(pluginJson.author.url.startsWith('https://'), 'author.url must start with https://');
}

// 3. Validate sidecar.json and version alignment
const sidecarJson = readJson('sidecars/token_metrics/sidecar.json');
assert.equal(sidecarJson.command, 'node');
assert.deepEqual(sidecarJson.args, ['main.mjs']);
assert.equal(sidecarJson.has_web_ui, true);
assert.equal(sidecarJson.ui_config?.views?.[0]?.entrypoint, 'SIDECAR_UI_ENTRYPOINT_AUX_PANE');
assert.equal(sidecarJson.ui_config?.views?.[0]?.path, '/');

const sidecarPkg = readJson('sidecars/token_metrics/package.json');
const rootPkg = readJson('package.json');
assert.equal(sidecarPkg.type, 'module');
assert.equal(sidecarPkg.version, pluginJson.version, 'sidecar package.json version mismatch');
assert.equal(rootPkg.version, pluginJson.version, 'root package.json version mismatch');

// 4. Syntax check all JavaScript modules
const jsFiles = [
  'sidecars/token_metrics/main.mjs',
  'sidecars/token_metrics/pricing.mjs',
  'sidecars/token_metrics/parser.mjs',
  'sidecars/token_metrics/app.js',
  'scripts/validate.mjs',
  'scripts/pack.mjs',
  'scripts/install.mjs',
  'tests/parser.test.mjs',
];
for (const rel of jsFiles) {
  execFileSync(process.execPath, ['--check', join(ROOT, rel)], { stdio: 'pipe' });
}

// 5. Security & read-only invariants on sidecar runtime files
const runtimeCodeFiles = [
  'sidecars/token_metrics/main.mjs',
  'sidecars/token_metrics/pricing.mjs',
  'sidecars/token_metrics/parser.mjs',
  'sidecars/token_metrics/index.html',
  'sidecars/token_metrics/styles.css',
  'sidecars/token_metrics/app.js',
];

const forbiddenWriteApis = /\b(writeFile|writeFileSync|appendFile|appendFileSync|unlink|unlinkSync|rmSync|mkdirSync|createWriteStream)\b/;
const externalUrlPattern = /https?:\/\//i;

for (const rel of runtimeCodeFiles) {
  const text = readFileSync(join(ROOT, rel), 'utf8');
  assert.ok(!forbiddenWriteApis.test(text), `Forbidden disk write API detected in ${rel}`);
  assert.ok(!externalUrlPattern.test(text), `Unexpected external URL detected in runtime file ${rel}`);
}

const parserSrc = readFileSync(join(ROOT, 'sidecars/token_metrics/parser.mjs'), 'utf8');
assert.ok(parserSrc.includes('readOnly: true'), 'parser.mjs must open SQLite with readOnly: true');
assert.ok(parserSrc.includes('PRAGMA query_only = ON'), 'parser.mjs must enforce PRAGMA query_only = ON');

console.log(`Validation passed: ${pluginJson.name}@${pluginJson.version} (${RUNTIME_FILES.length} runtime files verified)`);
