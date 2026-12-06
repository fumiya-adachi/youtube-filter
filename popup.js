(() => {
  'use strict';
  const P = window.YTF_PARSE;
  const DEFAULTS = {
    enabled: true,
    minViews: '',
    maxViews: '',
    minSubs: '',
    maxSubs: '',
    mode: 'hide',
    hideUnknown: false,
    showBadge: true,
    keepSubscribed: true,
    words: '',
    wordMode: 'exclude',
    wordTitle: true,
    wordChannel: true,
    pages: { home: true, search: true, watch: true, other: true },
  };
  const NUM_FIELDS = ['minViews', 'maxViews', 'minSubs', 'maxSubs'];
  const $ = (id) => document.getElementById(id);
  const status = $('status');
  let statusTimer;

  function flash(msg) {
    status.textContent = msg;
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => (status.textContent = ''), 1500);
  }

  function save(obj) {
    chrome.storage.sync.set(obj, () => flash('保存しました'));
  }

  chrome.storage.sync.get(DEFAULTS, (s) => {
    const pages = { ...DEFAULTS.pages, ...(s.pages || {}) };

    $('enabled').checked = s.enabled;
    $('enabled').addEventListener('change', (e) => save({ enabled: e.target.checked }));

    for (const f of NUM_FIELDS) {
      const el = $(f);
      el.value = s[f] || '';
      let t;
      el.addEventListener('input', () => {
        const v = P.parseInput(el.value);
        const bad = Number.isNaN(v);
        el.classList.toggle('invalid', bad);
        clearTimeout(t);
        if (!bad) t = setTimeout(() => save({ [f]: el.value.trim() }), 400);
      });
    }

    const words = $('words');
    const wordsError = $('wordsError');
    words.value = s.words || '';
    let wt;
    words.addEventListener('input', () => {
      const bad = P.invalidWords(words.value);
      wordsError.textContent = bad.length ? '正しくない正規表現: ' + bad.join(', ') : '';
      clearTimeout(wt);
      wt = setTimeout(() => save({ words: words.value }), 500);
    });

    document.querySelectorAll('input[name="wordMode"]').forEach((r) => {
      r.checked = r.value === s.wordMode;
      r.addEventListener('change', () => save({ wordMode: r.value }));
    });

    document.querySelectorAll('input[name="mode"]').forEach((r) => {
      r.checked = r.value === s.mode;
      r.addEventListener('change', () => save({ mode: r.value }));
    });

    for (const f of ['hideUnknown', 'showBadge', 'keepSubscribed', 'wordTitle', 'wordChannel']) {
      $(f).checked = s[f];
      $(f).addEventListener('change', (e) => save({ [f]: e.target.checked }));
    }

    document.querySelectorAll('input[data-page]').forEach((cb) => {
      cb.checked = pages[cb.dataset.page] !== false;
      cb.addEventListener('change', () => {
        pages[cb.dataset.page] = cb.checked;
        save({ pages: { ...pages } });
      });
    });
  });

  $('clearCache').addEventListener('click', () => {
    chrome.storage.local.remove(['subCache', 'subCache2'], () => flash('キャッシュを消去しました'));
  });
})();
