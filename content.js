(() => {
  'use strict';
  const P = window.YTF_PARSE;

  const DEFAULTS = {
    enabled: true,
    minViews: '',
    maxViews: '',
    minSubs: '',
    maxSubs: '',
    mode: 'hide', // 'hide' | 'dim'
    hideUnknown: false,
    showBadge: true,
    keepSubscribed: true, // 登録済みチャンネルは登録者数の条件を無視
    pages: { home: true, search: true, watch: true, other: true },
  };

  // 動画カードとして扱う要素（最も外側のものだけを対象にする）
  const CARD_SEL = [
    'ytd-rich-item-renderer',
    'ytd-video-renderer',
    'ytd-compact-video-renderer',
    'ytd-grid-video-renderer',
    'ytd-reel-item-renderer',
    'yt-lockup-view-model',
    'ytm-shorts-lockup-view-model',
    'ytm-shorts-lockup-view-model-v2',
  ].join(',');

  const SUB_TTL = 24 * 60 * 60 * 1000; // 登録者数キャッシュ 24時間
  const SUB_TTL_UNKNOWN = 60 * 60 * 1000; // 取得失敗は 1時間
  const MAX_CONCURRENT = 3;
  const MAX_CACHE = 5000;
  const MAX_VIEW_RETRY = 6;

  let settings = { ...DEFAULTS };
  let range = {};
  let gen = 0; // 設定変更のたびに増やして全カードを再評価

  // ---------- 設定 ----------
  function computeRange() {
    const r = {};
    for (const k of ['minViews', 'maxViews', 'minSubs', 'maxSubs']) {
      const v = P.parseInput(settings[k]);
      r[k] = Number.isFinite(v) ? v : null;
    }
    range = r;
  }
  const viewFilterActive = () => range.minViews != null || range.maxViews != null;
  const subFilterActive = () => range.minSubs != null || range.maxSubs != null;

  function pageType() {
    const p = location.pathname;
    if (p === '/') return 'home';
    if (p === '/results') return 'search';
    if (p === '/watch') return 'watch';
    return 'other';
  }
  const activeHere = () => settings.enabled && settings.pages?.[pageType()] !== false;

  // ---------- 登録者数キャッシュ & 取得キュー ----------
  const subCache = new Map(); // key -> { v, t }
  const pending = new Map();
  const queue = [];
  let running = 0;
  let persistTimer = null;

  function persistCache() {
    clearTimeout(persistTimer);
    persistTimer = setTimeout(() => {
      let entries = [...subCache.entries()];
      if (entries.length > MAX_CACHE) {
        entries.sort((a, b) => b[1].t - a[1].t);
        entries = entries.slice(0, MAX_CACHE);
        subCache.clear();
        entries.forEach(([k, v]) => subCache.set(k, v));
      }
      chrome.storage.local.set({ subCache: Object.fromEntries(entries) });
    }, 2000);
  }

  function pump() {
    while (running < MAX_CONCURRENT && queue.length) {
      const job = queue.shift();
      running++;
      job().finally(() => {
        running--;
        pump();
      });
    }
  }

  function subsFromHtml(html) {
    // 動画ページ: videoOwnerRenderer の subscriberCountText
    const i = html.indexOf('"subscriberCountText"');
    if (i >= 0) {
      const v = P.parseSubs(html.slice(i, i + 800));
      if (v != null) return v;
    }
    // チャンネルページ: ヘッダーのメタデータ
    const m = html.match(/チャンネル登録者(?:数)?(?:\s|\\u00a0)*[\d.,０-９]+(?:\s|\\u00a0)*[千万億]?人|[\d.,]+(?:\s|\\u00a0)*[KMB]?(?:\s|\\u00a0)*subscribers?/i);
    return m ? P.parseSubs(m[0]) : null;
  }

  // 自分がそのチャンネルを登録しているか（true / false / null=不明）
  function subscribedFromHtml(html) {
    const i = html.indexOf('"subscribeButtonRenderer"');
    if (i >= 0) {
      const m = html.slice(i, i + 4000).match(/"subscribed":(true|false)/);
      if (m) return m[1] === 'true';
    }
    const m = html.match(/"isSubscribed":(true|false)/);
    return m ? m[1] === 'true' : null;
  }

  // 戻り値: { v: 登録者数 or null, s: 登録済みか true/false/null }
  function getChannelInfo(key, url) {
    const c = subCache.get(key);
    const fresh =
      c &&
      Date.now() - c.t < (c.v == null ? SUB_TTL_UNKNOWN : SUB_TTL) &&
      (!settings.keepSubscribed || 's' in c); // 旧形式のキャッシュは取り直す
    if (fresh) return Promise.resolve({ v: c.v, s: c.s ?? null });
    if (pending.has(key)) return pending.get(key);
    const p = new Promise((resolve) => {
      queue.push(async () => {
        let v = null;
        let s = null;
        try {
          const res = await fetch(url, { credentials: 'include' });
          if (res.ok) {
            const html = await res.text();
            v = subsFromHtml(html);
            s = subscribedFromHtml(html);
          }
        } catch (_) {
          /* ネットワークエラーは unknown 扱い */
        }
        subCache.set(key, { v, s, t: Date.now() });
        persistCache();
        pending.delete(key);
        resolve({ v, s });
      });
      pump();
    });
    pending.set(key, p);
    return p;
  }

  // ---------- カードから情報を読む ----------
  function videoHref(card) {
    const a = card.querySelector('a[href*="/watch?v="], a[href^="/shorts/"]');
    return a ? a.getAttribute('href') : null;
  }

  function videoId(href) {
    const m = href.match(/[?&]v=([\w-]{6,})/) || href.match(/\/shorts\/([\w-]{6,})/);
    return m ? m[1] : null;
  }

  function channelPath(card) {
    const a = card.querySelector(
      'a[href^="/@"], a[href^="/channel/"], a[href^="/c/"], a[href^="/user/"]'
    );
    if (!a) return null;
    const m = a.getAttribute('href').match(/^\/(@[^/?#]+|channel\/[^/?#]+|c\/[^/?#]+|user\/[^/?#]+)/);
    return m ? '/' + m[1] : null;
  }

  function getViews(card) {
    const texts = [];
    card
      .querySelectorAll(
        '#metadata-line span, .inline-metadata-item, [class*="metadata-text"], [class*="MetadataSubhead"], [class*="metadata-row"]'
      )
      .forEach((e) => texts.push(e.textContent));
    const t = card.querySelector('#video-title[aria-label], #video-title-link[aria-label], a[aria-label][href*="/watch"], a[aria-label][href^="/shorts/"]');
    if (t) texts.push(t.getAttribute('aria-label'));
    for (const s of texts) {
      const v = P.parseViews(s);
      if (v != null) return v;
    }
    return null;
  }

  // ---------- 判定と反映 ----------
  // info: undefined = 取得中（判定しない）, { v, s } = 取得済み
  function decide(views, info) {
    const subs = info === undefined ? undefined : info.v;
    const exempt = settings.keepSubscribed && info && info.s === true;
    if (viewFilterActive()) {
      if (views == null) {
        if (settings.hideUnknown) return false;
      } else {
        if (range.minViews != null && views < range.minViews) return false;
        if (range.maxViews != null && views > range.maxViews) return false;
      }
    }
    if (subFilterActive() && subs !== undefined && !exempt) {
      if (subs == null) {
        if (settings.hideUnknown) return false;
      } else {
        if (range.minSubs != null && subs < range.minSubs) return false;
        if (range.maxSubs != null && subs > range.maxSubs) return false;
      }
    }
    return true;
  }

  function applyVisibility(card, show) {
    card.classList.toggle('ytf-hidden', !show && settings.mode === 'hide');
    card.classList.toggle('ytf-dim', !show && settings.mode === 'dim');
  }

  function setBadge(card, info) {
    card.querySelectorAll('.ytf-badge').forEach((b) => b.remove());
    if (!settings.showBadge || !info || (info.v == null && info.s !== true)) return;
    const host =
      card.querySelector('#metadata-line') ||
      card.querySelector('yt-content-metadata-view-model') ||
      card.querySelector('#metadata') ||
      card.querySelector('#details, #meta');
    if (!host) return;
    const b = document.createElement('div');
    b.className = 'ytf-badge';
    b.textContent =
      (info.v != null ? '登録者 ' + P.formatCount(info.v) : '登録者 ?') +
      (info.s === true ? '・登録済み' : '');
    if (info.s === true) b.classList.add('ytf-badge-subscribed');
    host.appendChild(b);
  }

  function clearCard(card) {
    card.classList.remove('ytf-hidden', 'ytf-dim');
    card.querySelectorAll('.ytf-badge').forEach((b) => b.remove());
    delete card.dataset.ytfKey;
    delete card.dataset.ytfGen;
    delete card.dataset.ytfTry;
  }

  async function processCard(card) {
    const href = videoHref(card);
    if (!href) return;
    const g = String(gen);
    if (card.dataset.ytfKey === href && card.dataset.ytfGen === g) return;

    // 要素が別の動画に再利用されたらリセット
    if (card.dataset.ytfKey !== href) {
      clearCard(card);
      card.dataset.ytfKey = href;
    }

    const views = getViews(card);
    if (views == null && viewFilterActive()) {
      // 再生数がまだ描画されていない可能性 → 次回スキャンで再試行
      const tries = +(card.dataset.ytfTry || 0) + 1;
      card.dataset.ytfTry = tries;
      if (tries < MAX_VIEW_RETRY) {
        applyVisibility(card, true);
        return;
      }
    }
    card.dataset.ytfGen = g;

    if (!subFilterActive()) {
      applyVisibility(card, decide(views, undefined));
      setBadge(card, null);
      return;
    }

    // 登録者数の取得中は再生数だけで判定
    applyVisibility(card, decide(views, undefined));

    const ch = channelPath(card);
    const vid = videoId(href);
    let key, url;
    if (ch) {
      key = 'c:' + ch.toLowerCase();
      url = location.origin + ch;
    } else if (vid) {
      key = 'v:' + vid;
      url = location.origin + '/watch?v=' + vid;
    } else {
      applyVisibility(card, decide(views, { v: null, s: null }));
      return;
    }

    const info = await getChannelInfo(key, url);
    if (card.dataset.ytfKey !== href || card.dataset.ytfGen !== g) return; // 途中で状態が変わった
    applyVisibility(card, decide(views, info));
    setBadge(card, info);
  }

  function topCards() {
    return [...document.querySelectorAll(CARD_SEL)].filter(
      (el) => !el.parentElement || !el.parentElement.closest(CARD_SEL)
    );
  }

  function scan() {
    const cards = topCards();
    if (!activeHere()) {
      cards.forEach((c) => {
        if (c.dataset.ytfKey) clearCard(c);
      });
      return;
    }
    cards.forEach((c) => processCard(c));
  }

  let scanTimer = null;
  function scheduleScan(delay = 250) {
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      scan();
    }, delay);
  }

  function rescanAll() {
    gen++;
    scheduleScan(0);
  }

  // ---------- 起動 ----------
  chrome.storage.sync.get(DEFAULTS, (s) => {
    settings = { ...DEFAULTS, ...s, pages: { ...DEFAULTS.pages, ...(s.pages || {}) } };
    computeRange();
    chrome.storage.local.get({ subCache: {} }, ({ subCache: saved }) => {
      for (const [k, v] of Object.entries(saved || {})) subCache.set(k, v);
      rescanAll();
    });
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'sync') {
      for (const [k, { newValue }] of Object.entries(changes)) {
        settings[k] = newValue === undefined ? DEFAULTS[k] : newValue;
      }
      computeRange();
      rescanAll();
    } else if (area === 'local' && changes.subCache && !changes.subCache.newValue) {
      subCache.clear();
      rescanAll();
    }
  });

  new MutationObserver(() => scheduleScan()).observe(document.documentElement, {
    childList: true,
    subtree: true,
  });
  window.addEventListener('yt-navigate-finish', () => scheduleScan(100));
  setInterval(() => scheduleScan(0), 2000);
})();
