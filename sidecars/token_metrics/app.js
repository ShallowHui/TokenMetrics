/*
 * Token Metrics — Sidecar Frontend (Redesigned Telemetry Stage)
 *
 * Zero external libraries. Syncs with host theme tokens via preload.js.
 */
(() => {
  const POLL_ACTIVE_MS = 2000;
  const POLL_HIDDEN_MS = 30000;
  const CONVS_DEFAULT_LIMIT = 30;

  const $ = (id) => document.getElementById(id);

  const rawSearch =
    (typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' &&
      window.__ANTIGRAVITY_SIDECAR_SEARCH__) ||
    location.search;
  const urlParams = new URLSearchParams(rawSearch);

  const hostConvId = () =>
    window.sidecar?.conversationId || urlParams.get('conversationId') || '';

  // Ensure any previously customized tab title is cleanly restored to default.
  try {
    window.sidecar?.ui?.setTabTitle?.(null);
  } catch {}

  const METRIC_META = {
    speed: { label: 'Token 输出速度', colorVar: 'var(--sig-speed)' },
    ttft: { label: '首字延迟 (TTFT)', colorVar: 'var(--sig-ttft)' },
    cache: { label: '缓存命中率', colorVar: 'var(--sig-cache)' },
    tokens: { label: 'Token 总用量', colorVar: 'var(--sig-tokens)' },
    cost: { label: '估算费用', colorVar: 'var(--sig-cost)' },
  };

  const state = {
    scope: urlParams.get('scope') === 'global' ? 'global' : 'current',
    inspectConvId: null,
    range: '7d',
    model: 'all',
    activeMetric: 'speed', // speed | ttft | cache | tokens | cost
    turnsNewestFirst: true,
    convsSortBy: 'recent', // recent | tokens | cost
    convsExpanded: false,
    pricingExpanded: false,
    etag: '',
    data: null,
    pollTimer: null,
    inFlight: false,
  };

  // ---------- Host theme sync ----------
  function syncScheme() {
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #f7f8fa)';
    document.documentElement.appendChild(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    const nums = (c.match(/[\d.]+/g) || []).map(Number);
    if (nums.length < 3) return;
    const scale = c.startsWith('color(') ? 1 : 255;
    const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const theme = lum < 0.5 ? 'dark' : 'light';
    if (document.documentElement.dataset.theme !== theme) {
      document.documentElement.dataset.theme = theme;
    }
  }
  syncScheme();
  new MutationObserver(() => syncScheme()).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style'],
  });

  // ---------- Formatters ----------
  const esc = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[c]));

  function fmtTokens(n) {
    if (n === null || n === undefined || !Number.isFinite(n)) return '—';
    const abs = Math.abs(n);
    if (abs >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
    if (abs >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
    if (abs >= 1e4) return `${(n / 1e3).toFixed(1)}K`;
    if (abs >= 1e3) return `${(n / 1e3).toFixed(2)}K`;
    return Math.round(n).toLocaleString('en-US');
  }

  function fmtExact(n) {
    if (n === null || n === undefined || !Number.isFinite(n)) return '0';
    return Math.round(n).toLocaleString('en-US');
  }

  function fmtTps(v) {
    if (v === null || v === undefined || !Number.isFinite(v)) return '—';
    return v.toFixed(1);
  }

  function fmtDuration(sec) {
    if (sec === null || sec === undefined || !Number.isFinite(sec)) return '—';
    if (sec < 1) return `${Math.round(sec * 1000)} ms`;
    if (sec < 10) return `${sec.toFixed(2)} s`;
    return `${sec.toFixed(1)} s`;
  }

  function fmtDurationTight(sec) {
    if (sec === null || sec === undefined || !Number.isFinite(sec)) return '—';
    if (sec < 1) return `${Math.round(sec * 1000)}ms`;
    return `${sec.toFixed(sec < 10 ? 2 : 1)}s`;
  }

  function fmtPct(ratio) {
    if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return '—';
    return `${(ratio * 100).toFixed(1)}%`;
  }

  function fmtUsd(val) {
    if (val === null || val === undefined || !Number.isFinite(val)) return '—';
    if (val === 0) return '$0.00';
    const abs = Math.abs(val);
    if (abs < 0.0001) return '<$0.0001';
    if (abs < 0.01) return `$${val.toFixed(4)}`;
    if (abs < 1000) return `$${val.toFixed(2)}`;
    return `$${val.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }

  function fmtUsdAxis(val) {
    if (!Number.isFinite(val) || val <= 0) return '$0';
    if (val < 0.001) return `$${val.toFixed(4)}`;
    if (val < 0.1) return `$${val.toFixed(3)}`;
    if (val < 10) return `$${val.toFixed(2)}`;
    if (val < 100) return `$${val.toFixed(1)}`;
    return `$${Math.round(val)}`;
  }

  function fmtRate(val) {
    if (val === null || val === undefined || !Number.isFinite(val)) return '—';
    return `$${val.toFixed(4).replace(/\.?0+$/, '')}`;
  }

  function fmtTime(tsMs) {
    if (!tsMs) return '';
    const d = new Date(tsMs);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
  }

  function fmtShortDate(tsMs) {
    if (!tsMs) return '';
    const d = new Date(tsMs);
    const now = new Date();
    if (
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate()
    ) {
      return fmtTime(tsMs).slice(0, 5);
    }
    return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  function cacheTier(rate) {
    if (rate === null || rate === undefined) return 'cache-lo';
    if (rate >= 0.75) return 'cache-hi';
    if (rate >= 0.4) return 'cache-mid';
    return 'cache-lo';
  }

  // ---------- Smooth Monotone Cubic Bézier Path ----------
  function buildSmoothPath(pts, minY, maxY) {
    if (pts.length === 0) return '';
    if (pts.length === 1) return `M${pts[0].x.toFixed(1)},${pts[0].y.toFixed(1)}`;
    const clampY = (y) => Math.max(minY, Math.min(maxY, y));
    let d = `M${pts[0].x.toFixed(1)},${pts[0].y.toFixed(1)}`;
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[Math.max(0, i - 1)];
      const p1 = pts[i];
      const p2 = pts[i + 1];
      const p3 = pts[Math.min(pts.length - 1, i + 2)];
      const cp1x = p1.x + (p2.x - p0.x) / 6;
      const cp1y = clampY(p1.y + (p2.y - p0.y) / 6);
      const cp2x = p2.x - (p3.x - p1.x) / 6;
      const cp2y = clampY(p2.y - (p3.y - p1.y) / 6);
      d += ` C${cp1x.toFixed(1)},${cp1y.toFixed(1)} ${cp2x.toFixed(1)},${cp2y.toFixed(1)} ${p2.x.toFixed(1)},${p2.y.toFixed(1)}`;
    }
    return d;
  }

  // ---------- Network ----------
  async function getJson(path, { backgroundPoll = false } = {}) {
    const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const init = backgroundPoll
      ? { method: 'GET', headers: { 'X-Sidecar-Background-Poll': '1' } }
      : { method: 'GET' };
    const res = await f(path, init);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  function buildQuery({ includeEtag = true } = {}) {
    const q = new URLSearchParams();
    const effectiveScope = state.inspectConvId ? 'current' : state.scope;
    q.set('scope', effectiveScope);
    if (effectiveScope === 'current') {
      const cid = state.inspectConvId || hostConvId();
      if (cid) q.set('conversationId', cid);
    } else {
      q.set('range', state.range);
    }
    if (state.model && state.model !== 'all') q.set('model', state.model);
    if (includeEtag && state.etag) q.set('etag', state.etag);
    return `/api/metrics?${q.toString()}`;
  }

  function setDotStatus(kind) {
    const dot = $('live-dot');
    dot.classList.remove('paused', 'error');
    if (kind === 'error') dot.classList.add('error');
    else if (document.hidden) dot.classList.add('paused');
  }

  async function fetchMetrics({ force = false, backgroundPoll = false } = {}) {
    if (state.inFlight) return;
    state.inFlight = true;
    const btn = $('btn-refresh');
    if (force) btn.classList.add('spinning');

    try {
      if (force) state.etag = '';
      const res = await getJson(buildQuery({ includeEtag: !force }), { backgroundPoll });
      setDotStatus('ok');
      if (res.unchanged) return;
      state.etag = res.etag || '';
      state.data = res;
      render();
    } catch (err) {
      setDotStatus('error');
      if (!state.data) {
        showState('无法读取本地遥测', `本地只读服务暂不可用（${err.message}）。请稍后点击刷新重试。`, true);
      }
    } finally {
      state.inFlight = false;
      if (force) btn.classList.remove('spinning');
    }
  }

  function schedulePoll() {
    if (state.pollTimer) clearTimeout(state.pollTimer);
    const delay = document.hidden ? POLL_HIDDEN_MS : POLL_ACTIVE_MS;
    state.pollTimer = setTimeout(async () => {
      await fetchMetrics({ backgroundPoll: true });
      schedulePoll();
    }, delay);
  }

  // ---------- Rendering ----------
  function showState(title, body, allowGlobal) {
    $('workspace').classList.add('hidden');
    const el = $('state-view');
    el.classList.remove('hidden');
    el.innerHTML = `
      <h2>${esc(title)}</h2>
      <p>${esc(body)}</p>
      ${allowGlobal ? '<button type="button" id="btn-go-global" class="state-cta">查看全局统计</button>' : ''}
    `;
    const cta = $('btn-go-global');
    if (cta) cta.addEventListener('click', () => switchScope('global'));
  }

  function syncTopbar(data) {
    const effectiveScope = state.inspectConvId ? 'current' : state.scope;
    const currentTab = !state.inspectConvId && state.scope === 'current';
    $('btn-scope-current').classList.toggle('active', currentTab);
    $('btn-scope-current').setAttribute('aria-selected', String(currentTab));
    $('btn-scope-global').classList.toggle('active', !currentTab);
    $('btn-scope-global').setAttribute('aria-selected', String(!currentTab));

    const rangeGroup = $('range-group');
    if (effectiveScope === 'global') {
      rangeGroup.classList.remove('hidden');
      for (const b of rangeGroup.querySelectorAll('.range-btn')) {
        b.classList.toggle('active', b.dataset.range === state.range);
      }
    } else {
      rangeGroup.classList.add('hidden');
    }

    const inspectBar = $('inspect-bar');
    if (state.inspectConvId) {
      inspectBar.classList.remove('hidden');
      $('inspect-title').textContent = data.conversationTitle || `对话 ${state.inspectConvId.slice(0, 8)}`;
      $('btn-open-conv').classList.toggle('hidden', !window.sidecar?.ui?.toggleConversation);
    } else {
      inspectBar.classList.add('hidden');
    }

    // Model dropdown — hide when only 0 or 1 model exists in current conversation
    const models = Array.isArray(data.availableModels) ? data.availableModels : [];
    const modelWrap = $('model-filter-wrap');
    const showModelFilter = effectiveScope === 'global' ? models.length > 0 : models.length > 1;
    modelWrap.classList.toggle('hidden', !showModelFilter);

    const select = $('model-select');
    const desired = ['all', ...models];
    const current = [...select.options].map((o) => o.value);
    if (current.length !== desired.length || current.some((v, i) => v !== desired[i])) {
      select.innerHTML =
        '<option value="all">全部模型</option>' +
        models.map((m) => `<option value="${esc(m)}">${esc(m)}</option>`).join('');
    }
    if (!desired.includes(state.model)) state.model = 'all';
    select.value = state.model;
  }

  function renderHeroAndDock(data) {
    const s = data.summary;
    const metric = state.activeMetric;
    const meta = METRIC_META[metric] || METRIC_META.speed;

    // Update active accent color on root for stage atmospheric glow
    document.documentElement.style.setProperty('--active-sig', meta.colorVar);

    // Context caption
    if (data.scope === 'current') {
      const title =
        data.conversationTitle ||
        (data.conversationId ? `对话 ${data.conversationId.slice(0, 8)}` : '当前对话');
      $('context-title').textContent = title;
      $('context-title').title = title;
      $('context-meta').textContent = `${s.callCount} 次调用`;
    } else {
      const rangeText =
        data.range === 'today' ? '今日' : data.range === '7d' ? '近 7 天' : data.range === '30d' ? '近 30 天' : '全部历史';
      $('context-title').textContent = `${rangeText}汇总`;
      $('context-meta').textContent = `${data.conversationCount || 0} 个对话，${s.callCount} 次调用`;
    }

    // Hero display readout tailored to selected metric
    $('hero-label').textContent = meta.label;
    let heroHtml = '—';
    let heroNote = '';
    let stats = [];

    if (metric === 'speed') {
      heroHtml =
        s.speed.weightedStreamTps !== null
          ? `${esc(fmtTps(s.speed.weightedStreamTps))}<span class="unit">tok/s</span>`
          : '—';
      heroNote = s.speed.shortBurstCalls > 0 ? `已排除 ${s.speed.shortBurstCalls} 次短突发` : '流式加权均值';
      stats = [
        ['中位数', s.speed.medianStreamTps !== null ? `${fmtTps(s.speed.medianStreamTps)} /s` : '—'],
        ['端到端', s.speed.weightedE2eTps !== null ? `${fmtTps(s.speed.weightedE2eTps)} /s` : '—'],
        ['峰值', s.speed.peakStreamTps !== null ? `${fmtTps(s.speed.peakStreamTps)} /s` : '—'],
      ];
    } else if (metric === 'ttft') {
      if (s.ttft.avgSec !== null) {
        const val = s.ttft.avgSec < 1 ? Math.round(s.ttft.avgSec * 1000) : s.ttft.avgSec.toFixed(s.ttft.avgSec < 10 ? 2 : 1);
        const unit = s.ttft.avgSec < 1 ? 'ms' : 's';
        heroHtml = `${esc(val)}<span class="unit">${unit}</span>`;
      }
      heroNote = '平均响应延迟';
      stats = [
        ['中位 P50', fmtDuration(s.ttft.medianSec)],
        ['高分位 P95', fmtDuration(s.ttft.p95Sec)],
        ['最快', fmtDuration(s.ttft.minSec)],
      ];
    } else if (metric === 'cache') {
      if (s.cache.hitRate !== null) {
        heroHtml = `${esc((s.cache.hitRate * 100).toFixed(1))}<span class="unit">%</span>`;
      }
      heroNote = '占总输入比例';
      stats = [
        ['暖缓存', fmtPct(s.cache.warmHitRate)],
        ['命中读取', fmtTokens(s.tokens.cacheRead)],
        ['未命中', fmtTokens(s.tokens.uncachedInput)],
      ];
    } else if (metric === 'tokens') {
      heroHtml = `${esc(fmtTokens(s.tokens.total))}<span class="unit">tokens</span>`;
      heroNote = `${fmtExact(s.tokens.total)} 总计`;
      stats = [
        ['总输入', fmtTokens(s.tokens.input)],
        ['总输出', fmtTokens(s.tokens.output)],
        ['思考占比', s.tokens.output > 0 ? fmtPct(s.tokens.thinking / s.tokens.output) : '—'],
      ];
    } else {
      const c = s.cost || {};
      heroHtml =
        c.total !== null && c.total !== undefined
          ? `${esc(fmtUsd(c.total))}<span class="unit">USD</span>`
          : '—';
      if (c.pricedCalls === 0 && c.unpricedCalls > 0) {
        heroNote = `当前 ${c.unpricedCalls} 次调用暂未收录定价`;
      } else if (c.unpricedCalls > 0) {
        heroNote = `部分估算 · 含 ${c.unpricedCalls} 次未定价`;
      } else {
        heroNote = '按官方 API 标准定价';
      }
      stats = [
        ['输入费', fmtUsd(c.totalInput)],
        ['输出费', fmtUsd(c.output)],
        ['缓存已省', fmtUsd(c.cacheSavings)],
      ];
    }

    $('hero-value').innerHTML = heroHtml;
    $('hero-note').textContent = heroNote;
    $('hero-stats').innerHTML = stats
      .map(
        ([k, v]) => `
        <div class="hero-stat">
          <span class="hero-stat-k">${esc(k)}</span>
          <span class="hero-stat-v">${esc(v)}</span>
        </div>
      `
      )
      .join('');

    // Dock cells
    $('dock-speed-val').textContent =
      s.speed.weightedStreamTps !== null ? `${fmtTps(s.speed.weightedStreamTps)} /s` : '—';
    $('dock-speed-sub').textContent =
      s.speed.medianStreamTps !== null ? `中位 ${fmtTps(s.speed.medianStreamTps)}` : '无流式样本';

    $('dock-ttft-val').textContent = fmtDurationTight(s.ttft.avgSec);
    $('dock-ttft-sub').textContent =
      s.ttft.medianSec !== null ? `中位 ${fmtDurationTight(s.ttft.medianSec)}` : '无延迟样本';

    $('dock-cache-val').textContent = fmtPct(s.cache.hitRate);
    $('dock-cache-sub').textContent = `命中 ${fmtTokens(s.tokens.cacheRead)}`;

    $('dock-tokens-val').textContent = fmtTokens(s.tokens.total);
    $('dock-tokens-sub').textContent = `输出 ${fmtTokens(s.tokens.output)}`;

    const c = s.cost || {};
    $('dock-cost-val').textContent = fmtUsd(c.total);
    if (c.pricedCalls === 0 && c.unpricedCalls > 0) {
      $('dock-cost-sub').textContent = `含 ${c.unpricedCalls} 次未定价`;
    } else if (c.unpricedCalls > 0 && c.cacheSavings > 0) {
      $('dock-cost-sub').textContent = `已省 ${fmtUsd(c.cacheSavings)} · ${c.unpricedCalls} 未定价`;
    } else if (c.unpricedCalls > 0) {
      $('dock-cost-sub').textContent = `含 ${c.unpricedCalls} 次未定价`;
    } else {
      $('dock-cost-sub').textContent = `已省 ${fmtUsd(c.cacheSavings)}`;
    }

    document.querySelectorAll('.dock-cell').forEach((btn) => {
      const isAct = btn.dataset.metric === metric;
      btn.classList.toggle('active', isAct);
      btn.setAttribute('aria-selected', String(isAct));
    });
  }

  function renderChart(data) {
    const isCurrent = data.scope === 'current';
    const wrap = $('chart-wrap');
    const svg = $('chart-svg');
    const tooltip = $('chart-tooltip');
    tooltip.classList.add('hidden');

    const metric = state.activeMetric;
    const rawItems = isCurrent ? data.turns || [] : data.daily || [];

    const points = rawItems.map((item) => {
      if (isCurrent) {
        let value = null;
        if (metric === 'speed') value = item.streamTps;
        else if (metric === 'ttft') value = item.ttftSec;
        else if (metric === 'cache') value = item.cacheHitRate !== null ? item.cacheHitRate * 100 : null;
        else if (metric === 'tokens') value = item.totalTokens;
        else value = item.cost?.priced ? item.cost.totalCost : null;
        return {
          label: `#${item.turnNo}`,
          title: `第 ${item.turnNo} 轮  ${fmtTime(item.timestampMs)}`,
          model: item.model,
          value,
          raw: item,
        };
      }
      let value = null;
      if (metric === 'speed') value = item.weightedStreamTps;
      else if (metric === 'ttft') value = item.medianTtftSec;
      else if (metric === 'cache') value = item.cacheHitRate !== null ? item.cacheHitRate * 100 : null;
      else if (metric === 'tokens') value = item.tokens.total;
      else value = item.cost?.total ?? null;
      return {
        label: item.date.slice(5),
        title: `${item.date}  ${item.callCount} 次调用`,
        model: '',
        value,
        raw: item,
      };
    });

    const validValues = points.map((p) => p.value).filter((v) => v !== null && Number.isFinite(v));
    if (!points.length || !validValues.length) {
      svg.setAttribute('viewBox', '0 0 300 120');
      const emptyMsg = metric === 'cost' ? '暂无已定价的费用趋势数据' : '暂无可绘制的趋势数据';
      svg.innerHTML = `<text x="150" y="64" text-anchor="middle" fill="var(--ink-muted)" font-size="12">${emptyMsg}</text>`;
      return;
    }

    const rect = wrap.getBoundingClientRect();
    const W = Math.max(280, Math.round((rect.width || 420) - 24));
    const H = 142;
    const pad = { top: 12, right: 8, bottom: 22, left: metric === 'cost' ? 50 : 38 };
    const cw = W - pad.left - pad.right;
    const ch = H - pad.top - pad.bottom;

    const colorVar = METRIC_META[metric].colorVar;
    let maxVal = metric === 'cache' ? 100 : Math.max(...validValues);
    if (maxVal <= 0) maxVal = 1;
    if (metric !== 'cache') maxVal *= 1.14;

    const formatY = (v) => {
      if (metric === 'speed') return `${Math.round(v)}`;
      if (metric === 'ttft') return v < 1 ? `${Math.round(v * 1000)}m` : `${v.toFixed(1)}s`;
      if (metric === 'cache') return `${Math.round(v)}%`;
      if (metric === 'cost') return fmtUsdAxis(v);
      return fmtTokens(v);
    };

    const yPos = (v) => pad.top + ch - (Math.max(0, v) / maxVal) * ch;
    const isStackedBar = metric === 'tokens' || metric === 'cost';
    const xPos = (i) => {
      if (points.length === 1) return pad.left + cw / 2;
      if (isStackedBar || !isCurrent) {
        const step = cw / points.length;
        return pad.left + step * i + step / 2;
      }
      return pad.left + (i / (points.length - 1)) * cw;
    };

    const parts = [];
    parts.push(`<defs>
      <linearGradient id="stage-fill" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="${colorVar}" stop-opacity="0.22"/>
        <stop offset="85%" stop-color="${colorVar}" stop-opacity="0.02"/>
        <stop offset="100%" stop-color="${colorVar}" stop-opacity="0"/>
      </linearGradient>
    </defs>`);

    // Subtle horizontal guide lines
    for (const t of [0, 0.5, 1]) {
      const val = maxVal * t;
      const y = yPos(val);
      parts.push(
        `<line x1="${pad.left}" y1="${y.toFixed(1)}" x2="${W - pad.right}" y2="${y.toFixed(1)}" stroke="var(--hairline)" stroke-width="1"/>`
      );
      parts.push(
        `<text x="${pad.left - 8}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" fill="var(--ink-faint)" font-size="10" font-family="var(--font-num)">${esc(formatY(val))}</text>`
      );
    }

    // X-axis sparse labels
    const maxLabels = Math.min(points.length, Math.max(2, Math.floor(cw / 64)));
    const labelSet = new Set([0, points.length - 1]);
    if (maxLabels > 2) {
      for (let k = 1; k < maxLabels - 1; k++) {
        labelSet.add(Math.round((k * (points.length - 1)) / (maxLabels - 1)));
      }
    }
    for (const idx of labelSet) {
      parts.push(
        `<text x="${xPos(idx).toFixed(1)}" y="${H - 4}" text-anchor="middle" fill="var(--ink-faint)" font-size="10" font-family="var(--font-num)">${esc(points[idx].label)}</text>`
      );
    }

    if (isStackedBar) {
      const barW = Math.max(4, Math.min(24, (cw / points.length) * 0.62));
      points.forEach((p, i) => {
        const x = xPos(i) - barW / 2;
        const r = p.raw;
        let cacheR = 0;
        let uncached = 0;
        let out = 0;
        if (metric === 'tokens') {
          cacheR = isCurrent ? r.cacheRead : r.tokens.cacheRead;
          uncached = isCurrent ? r.uncachedInput + r.cacheWrite : r.tokens.uncachedInput + r.tokens.cacheWrite;
          out = isCurrent ? r.outputTokens : r.tokens.output;
        } else {
          cacheR = isCurrent ? (r.cost?.priced ? r.cost.cacheReadCost : 0) : (r.cost?.cacheRead || 0);
          uncached = isCurrent ? (r.cost?.priced ? r.cost.inputCost : 0) : (r.cost?.input || 0);
          out = isCurrent ? (r.cost?.priced ? r.cost.outputCost : 0) : (r.cost?.output || 0);
        }
        let curTop = pad.top + ch;
        const drawBar = (val, fill) => {
          if (val <= 0) return;
          const h = (val / maxVal) * ch;
          curTop -= h;
          parts.push(
            `<rect x="${x.toFixed(1)}" y="${curTop.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(1.5, h).toFixed(1)}" fill="${fill}" rx="2"/>`
          );
        };
        drawBar(cacheR, 'var(--sig-cache)');
        drawBar(uncached, 'var(--sig-speed)');
        drawBar(out, 'var(--sig-response)');
      });
    } else if (!isCurrent && points.length <= 16) {
      const barW = Math.max(8, Math.min(28, (cw / points.length) * 0.52));
      points.forEach((p, i) => {
        if (p.value === null) return;
        const y = yPos(p.value);
        const h = Math.max(3, pad.top + ch - y);
        parts.push(
          `<rect x="${(xPos(i) - barW / 2).toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" fill="${colorVar}" fill-opacity="0.78" rx="4"/>`
        );
      });
    } else {
      const validPts = points
        .map((p, i) => ({ x: xPos(i), y: p.value !== null ? yPos(p.value) : null }))
        .filter((pt) => pt.y !== null);

      if (validPts.length >= 2) {
        const curveD = buildSmoothPath(validPts, pad.top, pad.top + ch);
        const baseY = (pad.top + ch).toFixed(1);
        const areaD = `${curveD} L${validPts[validPts.length - 1].x.toFixed(1)},${baseY} L${validPts[0].x.toFixed(1)},${baseY} Z`;
        parts.push(`<path d="${areaD}" fill="url(#stage-fill)"/>`);
        parts.push(
          `<path d="${curveD}" fill="none" stroke="${colorVar}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>`
        );
      } else if (validPts.length === 1) {
        parts.push(
          `<circle cx="${validPts[0].x.toFixed(1)}" cy="${validPts[0].y.toFixed(1)}" r="4" fill="${colorVar}"/>`
        );
      }

      // Dashed reference mean line
      const avg = validValues.reduce((a, b) => a + b, 0) / validValues.length;
      const avgY = yPos(avg);
      parts.push(
        `<line x1="${pad.left}" y1="${avgY.toFixed(1)}" x2="${W - pad.right}" y2="${avgY.toFixed(1)}" stroke="${colorVar}" stroke-opacity="0.35" stroke-width="1" stroke-dasharray="3 4"/>`
      );
    }

    // Interactive crosshair + active point indicator (updated on hover)
    parts.push(
      `<line id="chart-crosshair" x1="0" y1="${pad.top}" x2="0" y2="${pad.top + ch}" stroke="var(--ink-faint)" stroke-width="1" stroke-dasharray="2 3" opacity="0"/>`
    );
    parts.push(
      `<circle id="chart-halo" cx="0" cy="0" r="7" fill="${colorVar}" fill-opacity="0.22" opacity="0"/>`
    );
    parts.push(
      `<circle id="chart-dot" cx="0" cy="0" r="3.5" fill="var(--surface)" stroke="${colorVar}" stroke-width="2.2" opacity="0"/>`
    );

    const slotW = cw / Math.max(1, points.length);
    points.forEach((_, i) => {
      const cx = xPos(i);
      const hx = Math.max(pad.left, cx - slotW / 2);
      const hw = Math.min(W - pad.right - hx, slotW);
      parts.push(
        `<rect class="hit-zone" data-idx="${i}" x="${hx.toFixed(1)}" y="${pad.top}" width="${Math.max(5, hw).toFixed(1)}" height="${ch}" fill="transparent" style="cursor:crosshair"/>`
      );
    });

    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.innerHTML = parts.join('');

    const crosshair = svg.querySelector('#chart-crosshair');
    const halo = svg.querySelector('#chart-halo');
    const dot = svg.querySelector('#chart-dot');

    svg.querySelectorAll('.hit-zone').forEach((zone) => {
      zone.addEventListener('mouseenter', () => {
        const idx = Number(zone.dataset.idx);
        const p = points[idx];
        if (!p) return;

        const cx = xPos(idx);
        crosshair.setAttribute('x1', cx.toFixed(1));
        crosshair.setAttribute('x2', cx.toFixed(1));
        crosshair.setAttribute('opacity', '1');

        if (p.value !== null && !isStackedBar) {
          const cy = yPos(p.value);
          halo.setAttribute('cx', cx.toFixed(1));
          halo.setAttribute('cy', cy.toFixed(1));
          halo.setAttribute('opacity', '1');
          dot.setAttribute('cx', cx.toFixed(1));
          dot.setAttribute('cy', cy.toFixed(1));
          dot.setAttribute('opacity', '1');
        } else {
          halo.setAttribute('opacity', '0');
          dot.setAttribute('opacity', '0');
        }

        const r = p.raw;
        const costText = isCurrent
          ? r.cost?.priced
            ? fmtUsd(r.cost.totalCost)
            : '— (未收录)'
          : r.cost?.total !== null && r.cost?.total !== undefined
            ? r.cost.unpricedCalls > 0
              ? `${fmtUsd(r.cost.total)} (${r.cost.unpricedCalls}未定价)`
              : fmtUsd(r.cost.total)
            : '—';
        const kv = isCurrent
          ? [
              [
                '输出速度',
                r.streamTps !== null
                  ? `${fmtTps(r.streamTps)} tok/s`
                  : r.isShortBurst
                    ? `突发 (${fmtDurationTight(r.streamSec)})`
                    : '—',
              ],
              ['首字延迟', fmtDuration(r.ttftSec)],
              ['缓存命中', `${fmtPct(r.cacheHitRate)} (${fmtTokens(r.cacheRead)})`],
              ['输入 / 输出', `${fmtTokens(r.totalInput)} / ${fmtTokens(r.outputTokens)}`],
              ['估算费用', costText],
            ]
          : [
              ['流式速度', r.weightedStreamTps !== null ? `${fmtTps(r.weightedStreamTps)} tok/s` : '—'],
              ['中位 TTFT', fmtDuration(r.medianTtftSec)],
              ['缓存命中', fmtPct(r.cacheHitRate)],
              ['Token 总量', fmtTokens(r.tokens.total)],
              ['估算费用', costText],
            ];

        tooltip.innerHTML = `
          <div class="tt-head">${esc(p.title)}</div>
          ${p.model ? `<div class="tt-model">${esc(p.model)}</div>` : ''}
          <div class="tt-grid">
            ${kv.map(([k, v]) => `<span class="tt-k">${esc(k)}</span><span class="tt-v">${esc(v)}</span>`).join('')}
          </div>
        `;
        tooltip.classList.remove('hidden');

        const ttW = tooltip.offsetWidth || 180;
        const left = cx + ttW + 22 > W ? Math.max(8, cx - ttW - 8) : cx + 18;
        tooltip.style.left = `${left}px`;
        tooltip.style.top = '8px';
      });
    });

    svg.onmouseleave = () => {
      tooltip.classList.add('hidden');
      crosshair.setAttribute('opacity', '0');
      halo.setAttribute('opacity', '0');
      dot.setAttribute('opacity', '0');
    };
  }

  function renderPricingSection(data) {
    const section = $('pricing-section');
    if (state.activeMetric !== 'cost') {
      section.classList.add('hidden');
      return;
    }
    section.classList.remove('hidden');

    const pricingInfo = data.pricing || { updatedAt: '', catalog: [] };
    const catalog = Array.isArray(pricingInfo.catalog) ? pricingInfo.catalog : [];

    $('pricing-meta').textContent = pricingInfo.updatedAt
      ? `USD / 1M · 基准 ${pricingInfo.updatedAt}`
      : 'USD / 1M';
    $('btn-pricing-toggle').textContent = state.pricingExpanded
      ? '仅看当前模型'
      : `全部价目表 (${catalog.length})`;

    const scopedModels = (data.byModel || []).filter(
      (m) => !state.model || state.model === 'all' || m.model === state.model
    );

    const activeMatched = new Map();
    const unpricedNames = [];
    for (const m of scopedModels) {
      if (m.pricing && m.pricing.id) {
        if (!activeMatched.has(m.pricing.id)) {
          activeMatched.set(m.pricing.id, m.pricing);
        }
      } else if (m.model) {
        unpricedNames.push(m.model);
      }
    }

    const renderRateRow = (entry, { highlight = false } = {}) => `
      <div class="pricing-row ${highlight ? 'is-active' : ''}">
        <div class="pricing-name-wrap">
          ${highlight ? '<span class="pricing-dot" aria-hidden="true"></span>' : ''}
          <span class="pricing-name" title="${esc(entry.label)}">${esc(entry.label)}</span>
        </div>
        <div class="pricing-rates">
          <span class="pricing-rate">入 <strong>${fmtRate(entry.input)}</strong></span>
          <span class="pricing-rate">缓 <strong>${fmtRate(entry.cacheRead)}</strong></span>
          <span class="pricing-rate">出 <strong>${fmtRate(entry.output)}</strong></span>
        </div>
      </div>
    `;

    const listEl = $('pricing-list');
    if (!state.pricingExpanded) {
      const parts = [];
      for (const entry of activeMatched.values()) {
        parts.push(renderRateRow(entry));
      }
      for (const name of unpricedNames) {
        parts.push(`
          <div class="pricing-row">
            <div class="pricing-name-wrap">
              <span class="pricing-name" title="${esc(name)}">${esc(name)}</span>
            </div>
            <span class="pricing-unpriced">未收录</span>
          </div>
        `);
      }
      listEl.innerHTML =
        parts.join('') || '<div class="pricing-note">当前范围暂无模型单价记录</div>';
      return;
    }

    const groups = new Map();
    for (const entry of catalog) {
      const key = entry.provider || 'Other';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(entry);
    }

    const html = [];
    for (const [provider, entries] of groups.entries()) {
      html.push(`<div class="pricing-group-label">${esc(provider)}</div>`);
      for (const entry of entries) {
        html.push(renderRateRow(entry, { highlight: activeMatched.has(entry.id) }));
      }
    }
    if (unpricedNames.length) {
      html.push(`<div class="pricing-note">当前范围未收录：${esc(unpricedNames.join('、'))}</div>`);
    }
    listEl.innerHTML = html.join('');
  }

  function renderComposition(summary) {
    if (state.activeMetric === 'cost') {
      const c = summary.cost || {};
      const total = c.total || 0;
      const segs = [
        { name: '缓存读取', val: c.cacheRead || 0, cls: 'seg-cache' },
        { name: '新增输入', val: c.input || 0, cls: 'seg-uncached' },
        { name: '思考输出', val: c.thinking || 0, cls: 'seg-thinking' },
        { name: '正文输出', val: c.response || 0, cls: 'seg-response' },
      ];

      $('comp-title').textContent = '费用构成';
      if (c.total === null || c.total === undefined) {
        $('comp-total').textContent = '暂未收录定价';
      } else if (c.unpricedCalls > 0) {
        $('comp-total').textContent = `${fmtUsd(total)}（已定价部分）`;
      } else {
        $('comp-total').textContent = `${fmtUsd(total)} USD`;
      }

      $('comp-bar').innerHTML =
        total > 0
          ? segs
              .filter((s) => s.val > 0)
              .map((s) => {
                const w = (s.val / total) * 100;
                return `<div class="comp-seg ${s.cls}" style="width:${w.toFixed(2)}%" title="${esc(s.name)} ${fmtUsd(s.val)} (${w.toFixed(1)}%)"></div>`;
              })
              .join('')
          : '';

      $('comp-grid').innerHTML = segs
        .map((s) => {
          const pct = total > 0 ? `${((s.val / total) * 100).toFixed(1)}%` : '0%';
          const displayVal = c.total === null || c.total === undefined ? '—' : fmtUsd(s.val);
          return `
            <div class="comp-item" title="${esc(s.name)} ${displayVal}">
              <div class="comp-item-head">
                <span class="comp-swatch ${s.cls}"></span>
                <span>${esc(s.name)}</span>
              </div>
              <div class="comp-item-val">
                <span class="comp-num">${displayVal}</span>
                <span class="comp-pct">${pct}</span>
              </div>
            </div>
          `;
        })
        .join('');
      return;
    }

    const tokens = summary.tokens;
    const total = tokens.total || 0;
    const segs = [
      { name: '缓存读取', val: tokens.cacheRead, cls: 'seg-cache' },
      { name: '新增输入', val: tokens.uncachedInput + tokens.cacheWrite, cls: 'seg-uncached' },
      { name: '思考输出', val: tokens.thinking, cls: 'seg-thinking' },
      { name: '正文输出', val: tokens.response, cls: 'seg-response' },
    ];

    $('comp-title').textContent = 'Token 构成';
    $('comp-total').textContent = `${fmtExact(total)} tokens`;
    $('comp-bar').innerHTML =
      total > 0
        ? segs
            .filter((s) => s.val > 0)
            .map((s) => {
              const w = (s.val / total) * 100;
              return `<div class="comp-seg ${s.cls}" style="width:${w.toFixed(2)}%" title="${esc(s.name)} ${fmtExact(s.val)} (${w.toFixed(1)}%)"></div>`;
            })
            .join('')
        : '';

    $('comp-grid').innerHTML = segs
      .map((s) => {
        const pct = total > 0 ? `${((s.val / total) * 100).toFixed(1)}%` : '0%';
        return `
          <div class="comp-item" title="${esc(s.name)} ${fmtExact(s.val)} tokens">
            <div class="comp-item-head">
              <span class="comp-swatch ${s.cls}"></span>
              <span>${esc(s.name)}</span>
            </div>
            <div class="comp-item-val">
              <span class="comp-num">${fmtTokens(s.val)}</span>
              <span class="comp-pct">${pct}</span>
            </div>
          </div>
        `;
      })
      .join('');
  }

  function renderModels(byModel, isGlobal) {
    const section = $('models-section');
    if (!byModel || !byModel.length || (!isGlobal && byModel.length <= 1)) {
      section.classList.add('hidden');
      return;
    }
    section.classList.remove('hidden');

    const rows = [...byModel];
    if (state.activeMetric === 'cost') {
      rows.sort((a, b) => {
        const ca = a.cost?.total;
        const cb = b.cost?.total;
        if (ca === null || ca === undefined) {
          if (cb !== null && cb !== undefined) return 1;
          return b.tokens.total - a.tokens.total;
        }
        if (cb === null || cb === undefined) return -1;
        return cb - ca || b.tokens.total - a.tokens.total;
      });
    }

    $('models-list').innerHTML = rows
      .map((m) => {
        const selected = state.model === m.model;
        const hasCost = m.cost?.total !== null && m.cost?.total !== undefined;
        return `
          <div class="row clickable ${selected ? 'selected' : ''}" data-model="${esc(m.model)}">
            <div class="row-top">
              <div class="row-id">
                <span class="row-title">${esc(m.model)}</span>
              </div>
              <div class="row-metrics">
                <span class="m-speed">${m.weightedStreamTps !== null ? `${fmtTps(m.weightedStreamTps)} /s` : '—'}</span>
                <span class="m-ttft">${fmtDurationTight(m.medianTtftSec)}</span>
                <span class="m-cache ${cacheTier(m.cacheHitRate)}">${fmtPct(m.cacheHitRate)}</span>
              </div>
            </div>
            <div class="row-bottom">
              <div class="row-meta-left">
                <span>${m.callCount} 次调用</span>
              </div>
              <div class="row-meta-right">
                <span class="tok-chip">总 <strong>${fmtTokens(m.tokens.total)}</strong></span>
                <span class="tok-chip">入 <strong>${fmtTokens(m.tokens.input)}</strong></span>
                <span class="tok-chip">出 <strong>${fmtTokens(m.tokens.output)}</strong></span>
                <span class="tok-chip">费 <strong class="m-cost ${hasCost ? '' : 'unpriced'}">${fmtUsd(m.cost?.total)}</strong></span>
              </div>
            </div>
          </div>
        `;
      })
      .join('');

    $('models-list').querySelectorAll('.row').forEach((row) => {
      row.addEventListener('click', () => {
        const chosen = row.dataset.model;
        state.model = state.model === chosen ? 'all' : chosen;
        fetchMetrics({ force: true });
      });
    });
  }

  function renderTurns(turns) {
    $('turns-section').classList.remove('hidden');
    $('convs-section').classList.add('hidden');

    $('turns-count').textContent = `${turns.length} 条`;
    $('btn-sort-turns').textContent = state.turnsNewestFirst ? '最新在前' : '最早在前';

    const list = state.turnsNewestFirst ? [...turns].reverse() : turns;
    $('turns-list').innerHTML = list
      .map((t) => {
        const speedHtml =
          t.streamTps !== null
            ? `<span class="m-speed">${fmtTps(t.streamTps)} /s</span>`
            : t.isShortBurst
              ? `<span class="m-burst" title="流式耗时仅 ${fmtDuration(t.streamSec)}（单包突发，原始 ${fmtTps(t.rawStreamTps)} tok/s）">突发</span>`
              : `<span class="m-speed">—</span>`;
        const hasCost = Boolean(t.cost?.priced);

        return `
          <div class="row">
            <div class="row-top">
              <div class="row-id">
                <span class="row-seq">#${t.turnNo}</span>
                <span class="row-title">${esc(t.model)}</span>
              </div>
              <div class="row-metrics">
                ${speedHtml}
                <span class="m-ttft" title="首字延迟 TTFT">${fmtDurationTight(t.ttftSec)}</span>
                <span class="m-cache ${cacheTier(t.cacheHitRate)}" title="缓存命中率">${fmtPct(t.cacheHitRate)}</span>
              </div>
            </div>
            <div class="row-bottom">
              <div class="row-meta-left">
                <span>${esc(fmtTime(t.timestampMs))}</span>
                ${t.streamSec !== null ? `<span>流式 ${fmtDurationTight(t.streamSec)}</span>` : ''}
              </div>
              <div class="row-meta-right">
                <span class="tok-chip" title="缓存读取 / 新增输入">入 <strong>${fmtTokens(t.cacheRead)}</strong> / ${fmtTokens(t.uncachedInput)}</span>
                <span class="tok-chip" title="思考输出 / 正文输出">出 <strong>${fmtTokens(t.thinkingTokens)}</strong> / ${fmtTokens(t.responseTokens)}</span>
                <span class="tok-chip">费 <strong class="m-cost ${hasCost ? '' : 'unpriced'}">${fmtUsd(t.cost?.totalCost)}</strong></span>
              </div>
            </div>
          </div>
        `;
      })
      .join('');
  }

  function renderConversations(convs, totalDbCount) {
    $('turns-section').classList.add('hidden');
    $('convs-section').classList.remove('hidden');

    $('convs-count').textContent = `${convs.length} / ${totalDbCount}`;
    const sortLabels = { recent: '按最近', tokens: '按用量', cost: '按费用' };
    $('btn-sort-convs').textContent = sortLabels[state.convsSortBy] || '按最近';

    const list = [...convs];
    if (state.convsSortBy === 'tokens') {
      list.sort((a, b) => b.tokens.total - a.tokens.total);
    } else if (state.convsSortBy === 'cost') {
      list.sort((a, b) => {
        const ca = a.cost?.total;
        const cb = b.cost?.total;
        if (ca === null || ca === undefined) {
          if (cb !== null && cb !== undefined) return 1;
          return b.tokens.total - a.tokens.total;
        }
        if (cb === null || cb === undefined) return -1;
        return cb - ca || b.tokens.total - a.tokens.total;
      });
    } else {
      list.sort((a, b) => b.lastModifiedMs - a.lastModifiedMs);
    }

    const canExpand = list.length > CONVS_DEFAULT_LIMIT;
    const visible =
      !canExpand || state.convsExpanded ? list : list.slice(0, CONVS_DEFAULT_LIMIT);

    const canJump = Boolean(window.sidecar?.ui?.toggleConversation);

    $('convs-list').innerHTML = visible
      .map((c) => {
        const mainTitle = c.displayTitle || c.title;
        const badgeHtml = c.isSubagent
          ? `<span class="sub-badge" title="${esc(c.agentName ? `子代理: ${c.agentName}` : '子会话')}">${esc(c.agentName || '子会话')}</span>`
          : '';
        const hasCost = c.cost?.total !== null && c.cost?.total !== undefined;
        return `
        <div class="row clickable" data-conv="${esc(c.conversationId)}">
          <div class="row-top">
            <div class="row-id">
              <span class="row-title" title="${esc(c.title)}">${esc(mainTitle)}</span>
              ${badgeHtml}
            </div>
            <div class="row-metrics">
              <span class="m-speed">${c.weightedStreamTps !== null ? `${fmtTps(c.weightedStreamTps)} /s` : '—'}</span>
              <span class="m-ttft">${fmtDurationTight(c.medianTtftSec)}</span>
              <span class="m-cache ${cacheTier(c.cacheHitRate)}">${fmtPct(c.cacheHitRate)}</span>
              ${
                canJump
                  ? `<button type="button" class="open-btn" data-open="${esc(c.conversationId)}" title="打开此对话" aria-label="打开对话">
                      <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
                        <path d="M6 3.5h6.5V10"/><path d="M12.5 3.5 6 10"/>
                      </svg>
                    </button>`
                  : ''
              }
            </div>
          </div>
          <div class="row-bottom">
            <div class="row-meta-left">
              <span>${esc(fmtShortDate(c.lastModifiedMs))}</span>
              <span>${esc(c.primaryModel)}</span>
            </div>
            <div class="row-meta-right">
              <span class="tok-chip">${c.callCount} 次</span>
              <span class="tok-chip">总 <strong>${fmtTokens(c.tokens.total)}</strong></span>
              <span class="tok-chip">费 <strong class="m-cost ${hasCost ? '' : 'unpriced'}">${fmtUsd(c.cost?.total)}</strong></span>
            </div>
          </div>
        </div>
      `;
      })
      .join('');

    $('convs-list').querySelectorAll('.row').forEach((row) => {
      row.addEventListener('click', (e) => {
        const openBtn = e.target.closest('.open-btn');
        if (openBtn) {
          e.stopPropagation();
          window.sidecar?.ui?.toggleConversation?.(openBtn.dataset.open);
          return;
        }
        state.inspectConvId = row.dataset.conv;
        state.model = 'all';
        fetchMetrics({ force: true });
      });
    });

    const moreBtn = $('btn-convs-more');
    if (canExpand) {
      moreBtn.classList.remove('hidden');
      moreBtn.textContent = state.convsExpanded
        ? `收起至前 ${CONVS_DEFAULT_LIMIT} 条`
        : `显示全部（还有 ${list.length - CONVS_DEFAULT_LIMIT} 条）`;
    } else {
      moreBtn.classList.add('hidden');
    }
  }

  function render() {
    const data = state.data;
    if (!data) return;

    syncTopbar(data);

    const summary = data.summary;
    if (!summary || summary.callCount === 0) {
      if (data.scope === 'current') {
        showState(
          '当前对话暂无模型调用',
          '发送一条消息并等待模型完成响应后，输出速度、TTFT、缓存命中率与 Token 用量会自动出现在这里。',
          !state.inspectConvId
        );
      } else {
        showState(
          '当前筛选范围暂无记录',
          '可切换到更长的时间范围，或清除模型筛选后重新查看。',
          false
        );
      }
      return;
    }

    $('state-view').classList.add('hidden');
    $('workspace').classList.remove('hidden');

    renderHeroAndDock(data);
    renderChart(data);
    renderPricingSection(data);
    renderComposition(summary);
    renderModels(data.byModel, data.scope === 'global');

    if (data.scope === 'current') {
      renderTurns(data.turns || []);
    } else {
      renderConversations(data.conversations || [], data.totalDbCount || 0);
    }
  }

  // ---------- Interactions ----------
  function switchScope(scope) {
    state.scope = scope;
    state.inspectConvId = null;
    state.model = 'all';
    state.convsExpanded = false;
    fetchMetrics({ force: true });
  }

  $('btn-scope-current').addEventListener('click', () => switchScope('current'));
  $('btn-scope-global').addEventListener('click', () => switchScope('global'));

  $('btn-back-global').addEventListener('click', () => {
    state.inspectConvId = null;
    state.scope = 'global';
    state.model = 'all';
    fetchMetrics({ force: true });
  });

  $('btn-open-conv').addEventListener('click', () => {
    if (state.inspectConvId) {
      window.sidecar?.ui?.toggleConversation?.(state.inspectConvId);
    }
  });

  $('btn-refresh').addEventListener('click', () => fetchMetrics({ force: true }));

  $('range-group').addEventListener('click', (e) => {
    const btn = e.target.closest('.range-btn');
    if (!btn || !btn.dataset.range) return;
    state.range = btn.dataset.range;
    state.convsExpanded = false;
    fetchMetrics({ force: true });
  });

  $('model-select').addEventListener('change', (e) => {
    state.model = e.target.value || 'all';
    state.convsExpanded = false;
    fetchMetrics({ force: true });
  });

  document.querySelectorAll('.dock-cell').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeMetric = btn.dataset.metric;
      if (state.data?.summary?.callCount > 0) {
        renderHeroAndDock(state.data);
        renderChart(state.data);
        renderPricingSection(state.data);
        renderComposition(state.data.summary);
        renderModels(state.data.byModel, state.data.scope === 'global');
      }
    });
  });

  $('btn-pricing-toggle').addEventListener('click', () => {
    state.pricingExpanded = !state.pricingExpanded;
    if (state.data) renderPricingSection(state.data);
  });

  $('btn-sort-turns').addEventListener('click', () => {
    state.turnsNewestFirst = !state.turnsNewestFirst;
    if (state.data) renderTurns(state.data.turns || []);
  });

  $('btn-sort-convs').addEventListener('click', () => {
    const order = ['recent', 'tokens', 'cost'];
    const nextIdx = (order.indexOf(state.convsSortBy) + 1) % order.length;
    state.convsSortBy = order[nextIdx];
    if (state.data) renderConversations(state.data.conversations || [], state.data.totalDbCount || 0);
  });

  $('btn-convs-more').addEventListener('click', () => {
    state.convsExpanded = !state.convsExpanded;
    if (state.data) renderConversations(state.data.conversations || [], state.data.totalDbCount || 0);
  });

  document.addEventListener('visibilitychange', () => {
    setDotStatus('ok');
    if (!document.hidden) fetchMetrics({ backgroundPoll: true });
    schedulePoll();
  });

  window.addEventListener('resize', () => {
    if (state.data?.summary?.callCount > 0) renderChart(state.data);
  });

  fetchMetrics({ force: true }).then(() => schedulePoll());
})();
