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
    words: '', // 1行に1ワード。/正規表現/ も可
    wordMode: 'exclude', // 'exclude' = 含む動画を隠す | 'include' = 含む動画だけ表示
    wordTitle: true,
    wordChannel: true,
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
  const CACHE_KEY = 'subCache2';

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
    matchers = P.compileWords(settings.words);
  }
  let matchers = [];
  const wordFilterActive = () =>
    matchers.length > 0 && (settings.wordTitle || settings.wordChannel);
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
      chrome.storage.local.set({ [CACHE_KEY]: Object.fromEntries(entries) });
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

  // 動画ページの ytInitialData を取り出す
  function extractInitialData(html) {
    const mark = 'var ytInitialData = ';
    const s = html.indexOf(mark);
    if (s < 0) return null;
    const e = html.indexOf(';</script>', s);
    if (e < 0) return null;
    try {
      return JSON.parse(html.slice(s + mark.length, e));
    } catch (_) {
      return null;
    }
  }

  // 動画ページから「その動画の投稿者」の情報だけを読む。
  // （ページ全体を検索すると、おすすめ欄など別チャンネルの登録者数を拾ってしまうため）
  // 戻り値: { v: 登録者数|null, s: 登録済みか true/false/null, keys: 追加のキャッシュキー }
  function ownerInfoFromWatchHtml(html) {
    const out = { v: null, s: null, keys: [] };
    const data = extractInitialData(html);
    const contents = data?.contents?.twoColumnWatchNextResults?.results?.results?.contents || [];
    const sec = contents.find((c) => c.videoSecondaryInfoRenderer)?.videoSecondaryInfoRenderer;
    const owner = sec?.owner?.videoOwnerRenderer;
    if (owner) {
      const t = owner.subscriberCountText;
      out.v =
        P.parseSubs(t?.simpleText) ??
        P.parseSubs((t?.runs || []).map((r) => r.text).join('')) ??
        P.parseSubs(t?.accessibility?.accessibilityData?.label);
      const sb = sec.subscribeButton?.subscribeButtonRenderer || owner.subscriptionButton;
      if (typeof sb?.subscribed === 'boolean') out.s = sb.subscribed;
      const be = owner.navigationEndpoint?.browseEndpoint;
      if (be?.browseId) out.keys.push(channelKey('/channel/' + be.browseId));
      if (be?.canonicalBaseUrl) out.keys.push(channelKey(be.canonicalBaseUrl));
      return out;
    }
    // JSON が読めなかった場合：投稿者欄以降に限定して文字列から探す
    const i = html.indexOf('"videoSecondaryInfoRenderer"');
    if (i >= 0) {
      const chunk = html.slice(i, i + 20000);
      const j = chunk.indexOf('"subscriberCountText"');
      if (j >= 0) out.v = P.parseSubs(chunk.slice(j, j + 600));
      const m = chunk.match(/"subscribed":(true|false)/);
      if (m) out.s = m[1] === 'true';
    }
    return out;
  }

  const channelKey = (path) => {
    let p = path;
    try {
      p = decodeURIComponent(path);
    } catch (_) {}
    return 'c:' + p.toLowerCase();
  };

  function cached(key) {
    const c = subCache.get(key);
    if (!c) return null;
    if (Date.now() - c.t >= (c.v == null ? SUB_TTL_UNKNOWN : SUB_TTL)) return null;
    return { v: c.v, s: c.s ?? null };
  }

  // keys: このカードで使えるキャッシュキー（チャンネル → 動画の順）
  // 戻り値: { v: 登録者数 or null, s: 登録済みか true/false/null }
  function getChannelInfo(keys, videoId) {
    for (const k of keys) {
      const c = cached(k);
      if (c) return Promise.resolve(c);
    }
    // 同じチャンネルの動画が並んでいても取得は1回にまとめる
    for (const k of keys) if (pending.has(k)) return pending.get(k);

    const p = new Promise((resolve) => {
      queue.push(async () => {
        let info = { v: null, s: null, keys: [] };
        try {
          const res = await fetch('/watch?v=' + encodeURIComponent(videoId), {
            credentials: 'include',
          });
          if (res.ok) info = ownerInfoFromWatchHtml(await res.text());
        } catch (_) {
          /* ネットワークエラーは unknown 扱い */
        }
        const entry = { v: info.v, s: info.s, t: Date.now() };
        for (const k of new Set([...keys, ...info.keys])) subCache.set(k, entry);
        persistCache();
        keys.forEach((k) => pending.delete(k));
        resolve({ v: info.v, s: info.s });
      });
      pump();
    });
    keys.forEach((k) => pending.set(k, p));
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
        '#metadata-line span, .inline-metadata-item, [class*="metadata-text" i], [class*="metadatatext" i], [class*="metadatasubhead" i], [class*="metadata-row" i], [class*="metadatarow" i]'
      )
      .forEach((e) => {
        // 新しいレイアウトは表示が「6.4M」だけで、「views」は aria-label にしかない
        const label = e.getAttribute('aria-label');
        if (label) texts.push(label);
        texts.push(e.textContent);
      });
    const t = card.querySelector('#video-title[aria-label], #video-title-link[aria-label], a[aria-label][href*="/watch"], a[aria-label][href^="/shorts/"]');
    if (t) texts.push(t.getAttribute('aria-label'));
    for (const s of texts) {
      const v = P.parseViews(s);
      if (v != null) return v;
    }
    return null;
  }

  function getTitle(card) {
    const el = card.querySelector(
      '#video-title, h3 a, h3, [class*="lockup-metadata"] [class*="title"]'
    );
    if (!el) return '';
    return (el.getAttribute('title') || el.textContent || '').trim();
  }

  function getChannelName(card) {
    const sels = [
      'ytd-channel-name #text',
      '#channel-name #text',
      '#channel-name',
      'a[href^="/@"]',
      'a[href^="/channel/"]',
      '[class*="metadata-row" i]', // 新しいレイアウトでは1行目がチャンネル名
      '[class*="metadatarow" i]',
    ];
    for (const sel of sels) {
      for (const el of card.querySelectorAll(sel)) {
        const t = (el.textContent || '').trim();
        if (t && !el.closest('.ytf-badge')) return t;
      }
    }
    return '';
  }

  // true = 表示してよい, false = 隠す, null = まだ文字が描画されていない
  function wordsOk(card) {
    if (!wordFilterActive()) return true;
    const parts = [];
    if (settings.wordTitle) parts.push(getTitle(card));
    if (settings.wordChannel) parts.push(getChannelName(card));
    const text = parts.filter(Boolean).join('\n');
    if (!text) return null;
    const hit = P.matchWords(matchers, text);
    return settings.wordMode === 'include' ? hit : !hit;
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
    let wOk = wordsOk(card);
    if ((views == null && viewFilterActive()) || wOk === null) {
      // 再生数やタイトルがまだ描画されていない可能性 → 次回スキャンで再試行
      const tries = +(card.dataset.ytfTry || 0) + 1;
      card.dataset.ytfTry = tries;
      if (tries < MAX_VIEW_RETRY) {
        applyVisibility(card, true);
        return;
      }
    }
    card.dataset.ytfGen = g;
    if (wOk === null) wOk = !settings.hideUnknown;

    if (!wOk) {
      // ワードで隠れる動画は登録者数を取りに行かない
      applyVisibility(card, false);
      return;
    }

    if (!subFilterActive()) {
      applyVisibility(card, decide(views, undefined));
      setBadge(card, null);
      return;
    }

    // 登録者数の取得中は再生数だけで判定
    applyVisibility(card, decide(views, undefined));

    const ch = channelPath(card);
    const vid = videoId(href);
    if (!vid) {
      applyVisibility(card, decide(views, { v: null, s: null }));
      return;
    }
    const keys = [];
    if (ch) keys.push(channelKey(ch));
    keys.push('v:' + vid);

    const info = await getChannelInfo(keys, vid);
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
    chrome.storage.local.remove('subCache'); // v1.1 以前の誤った値が入ったキャッシュ
    chrome.storage.local.get({ [CACHE_KEY]: {} }, (r) => {
      const saved = r[CACHE_KEY];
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
    } else if (area === 'local' && changes[CACHE_KEY] && !changes[CACHE_KEY].newValue) {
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
