/**
 * Local static official API pricing table and matching helpers for Token Metrics.
 *
 * Strictly zero-dependency, offline, and read-only (no network or disk access).
 * Prices reflect Standard Pay-As-You-Go API base context rates in USD per 1M tokens:
 *   - uncachedInput + cacheWrite billed at 1x base input rate (no TTL multiplier)
 *   - cacheRead billed at official discounted cache-read rate (0.05x)
 *   - outputTokens (thinking + response) billed at official output rate
 *   - no long-context tier switching
 */

export const PRICING_UPDATED_AT = '2026-12-31';

const PER_MILLION = 1_000_000;

const MODIFIER_WORDS =
  '(?:low|medium|high|xhigh|extra|minimal|thinking|extended|preview|fast|standard|effort|latest)';
const PAREN_MODIFIER_RE = new RegExp(`\\((?:\\s*${MODIFIER_WORDS}\\s*)+\\)`, 'gi');
const TRAILING_MODIFIER_RE = new RegExp(`(?:\\s+${MODIFIER_WORDS})+$`, 'i');

const PRICING_ENTRIES = Object.freeze([
  Object.freeze({
    id: 'gemini-4-carbon',
    provider: 'Google',
    label: 'Gemini 4 Carbon',
    input: 4.0,
    cacheRead: 0.2,
    output: 20.0,
    patterns: [/^gemini(?:\s+4(?:\.0)?)?\s+(?:carbon|argon)$/],
  }),
  Object.freeze({
    id: 'gemini-4-neon',
    provider: 'Google',
    label: 'Gemini 4 Neon',
    input: 3.0,
    cacheRead: 0.15,
    output: 15.0,
    patterns: [/^gemini(?:\s+4(?:\.0)?)?\s+neon$/],
  }),
  Object.freeze({
    id: 'gemini-4-hydrogen',
    provider: 'Google',
    label: 'Gemini 4 Hydrogen',
    input: 1.5,
    cacheRead: 0.075,
    output: 7.5,
    patterns: [/^gemini(?:\s+4(?:\.0)?)?\s+hydrogen$/],
  }),
  Object.freeze({
    id: 'gemini-4-helium',
    provider: 'Google',
    label: 'Gemini 4 Helium',
    input: 1.5,
    cacheRead: 0.075,
    output: 7.5,
    patterns: [/^gemini(?:\s+4(?:\.0)?)?\s+helium$/],
  }),
  Object.freeze({
    id: 'claude-opus-5.5',
    provider: 'Anthropic',
    label: 'Claude Opus 5.5',
    input: 4.0,
    cacheRead: 0.2,
    output: 20.0,
    patterns: [/^claude\s+(?:opus\s+5(?:\.|\s+)5|5(?:\.|\s+)5\s+opus)$/],
  }),
  Object.freeze({
    id: 'claude-sonnet-5.5',
    provider: 'Anthropic',
    label: 'Claude Sonnet 5.5',
    input: 2.0,
    cacheRead: 0.1,
    output: 10.0,
    patterns: [/^claude\s+(?:sonnet\s+5(?:\.|\s+)5|5(?:\.|\s+)5\s+sonnet)$/],
  }),
]);

export function toPublicPricing(entry) {
  if (!entry) return null;
  return {
    id: entry.id,
    provider: entry.provider,
    label: entry.label,
    input: entry.input,
    cacheRead: entry.cacheRead,
    output: entry.output,
  };
}

const PUBLIC_CATALOG = Object.freeze(PRICING_ENTRIES.map((e) => Object.freeze(toPublicPricing(e))));

export function getPricingCatalog() {
  return PUBLIC_CATALOG;
}

export function normalizeModelIdentifier(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let s = raw.trim();
  if (!s) return '';

  // Strip resource prefixes such as publishers/google/models/ or models/
  s = s.replace(/^publishers\/[^/]+\/models\//i, '').replace(/^models\//i, '');
  // Strip Vertex/Anthropic version date stamps like @20261015 or -20261015
  s = s.replace(/(?:@|-)\d{8}\b/g, '');
  // Strip Antigravity effort/thinking parenthetical qualifiers like (XHigh) or (Thinking)
  s = s.replace(PAREN_MODIFIER_RE, ' ');
  // Normalize separators while keeping decimal dots in version numbers (e.g. 5.5)
  s = s.replace(/[_/]+/g, ' ').replace(/-/g, ' ');
  s = s.replace(/\s+/g, ' ').trim().toLowerCase();
  // Strip trailing modifier tokens (e.g. "claude opus 5 5 thinking" -> "claude opus 5 5")
  s = s.replace(TRAILING_MODIFIER_RE, '').trim();
  return s;
}

function matchSingleIdentifier(raw) {
  const norm = normalizeModelIdentifier(raw);
  if (!norm) return null;
  if (norm.includes('orchestrator') || norm === 'unknown' || /^model\s*#\d+$/.test(norm)) {
    return null;
  }
  for (const entry of PRICING_ENTRIES) {
    for (const re of entry.patterns) {
      if (re.test(norm)) return entry;
    }
  }
  return null;
}

/**
 * Matches a turn's model identifiers against the built-in official pricing table.
 * Prefers canonical modelSlug when available, falling back to modelDisplay.
 */
export function matchModelPricing(modelDisplay, modelSlug = '') {
  const matched = matchSingleIdentifier(modelSlug) || matchSingleIdentifier(modelDisplay);
  return toPublicPricing(matched);
}

export function calculateTurnCost(turn, pricing) {
  if (!pricing) {
    return {
      priced: false,
      pricingId: null,
      pricingLabel: null,
      provider: null,
      inputCost: null,
      cacheReadCost: null,
      totalInputCost: null,
      thinkingCost: null,
      responseCost: null,
      outputCost: null,
      totalCost: null,
      cacheSavings: null,
    };
  }

  const newInputTokens = Math.max(0, (Number(turn?.uncachedInput) || 0) + (Number(turn?.cacheWrite) || 0));
  const cacheReadTokens = Math.max(0, Number(turn?.cacheRead) || 0);
  const outputTokens = Math.max(0, Number(turn?.outputTokens) || 0);
  const effThinking = Math.min(Math.max(0, Number(turn?.thinkingTokens) || 0), outputTokens);
  const effResponse = Math.max(0, outputTokens - effThinking);

  const inputCost = (newInputTokens * pricing.input) / PER_MILLION;
  const cacheReadCost = (cacheReadTokens * pricing.cacheRead) / PER_MILLION;
  const totalInputCost = inputCost + cacheReadCost;
  const thinkingCost = (effThinking * pricing.output) / PER_MILLION;
  const responseCost = (effResponse * pricing.output) / PER_MILLION;
  const outputCost = (outputTokens * pricing.output) / PER_MILLION;
  const totalCost = totalInputCost + outputCost;
  const cacheSavings = (cacheReadTokens * Math.max(0, pricing.input - pricing.cacheRead)) / PER_MILLION;

  return {
    priced: true,
    pricingId: pricing.id,
    pricingLabel: pricing.label,
    provider: pricing.provider,
    inputCost,
    cacheReadCost,
    totalInputCost,
    thinkingCost,
    responseCost,
    outputCost,
    totalCost,
    cacheSavings,
  };
}
