// 数値表記（日本語・英語）を数値に変換する共通関数
(function (root) {
  'use strict';

  const MULT = { '千': 1e3, '万': 1e4, '億': 1e8, k: 1e3, m: 1e6, b: 1e9 };

  function norm(s) {
    return String(s)
      .replace(/\\u00a0| | /g, ' ')
      .replace(/[０-９．，]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
  }

  function toNum(num, unit) {
    const n = parseFloat(String(num).replace(/,/g, ''));
    if (!isFinite(n)) return null;
    const m = unit ? MULT[unit.toLowerCase()] || MULT[unit] || 1 : 1;
    return Math.round(n * m);
  }

  // 「12万 回視聴」「1.2M views」「再生回数 1,234 回」など
  function parseViews(s) {
    if (!s) return null;
    s = norm(s);
    if (/視聴回数なし|再生回数なし|no views/i.test(s)) return 0;
    let m = s.match(/([\d.,]+)\s*([千万億])?\s*回\s*(?:視聴|再生)/);
    if (m) return toNum(m[1], m[2]);
    m = s.match(/再生回数\s*[:：]?\s*([\d.,]+)\s*([千万億])?/);
    if (m) return toNum(m[1], m[2]);
    m = s.match(/([\d.,]+)\s*([KMB])?\s*views?\b/i);
    if (m) return toNum(m[1], m[2]);
    // 読み上げ用ラベル「6.4 million views」
    m = s.match(/([\d.,]+)\s*(thousand|million|billion)\s*views?\b/i);
    if (m) return toNum(m[1], { thousand: 'k', million: 'm', billion: 'b' }[m[2].toLowerCase()]);
    return null;
  }

  // 「チャンネル登録者数 12.3万人」「1.2M subscribers」
  function parseSubs(s) {
    if (!s) return null;
    s = norm(s);
    let m = s.match(/チャンネル登録者(?:数)?\s*[:：]?\s*([\d.,]+)\s*([千万億])?\s*人/);
    if (m) return toNum(m[1], m[2]);
    m = s.match(/([\d.,]+)\s*([KMB])?\s*subscribers?\b/i);
    if (m) return toNum(m[1], m[2]);
    // 読み上げ用ラベル「152 thousand subscribers」
    m = s.match(/([\d.,]+)\s*(thousand|million|billion)\s*subscribers?\b/i);
    if (m) return toNum(m[1], { thousand: 'k', million: 'm', billion: 'b' }[m[2].toLowerCase()]);
    return null;
  }

  // 入力欄用：「1万」「10k」「1.5M」「5000」。空欄は null、不正は NaN
  function parseInput(s) {
    s = norm(s || '').trim();
    if (!s) return null;
    const m = s.match(/^([\d.,]+)\s*([千万億kKmMbB])?$/);
    if (!m) return NaN;
    const v = toNum(m[1], m[2]);
    return v == null ? NaN : v;
  }

  function formatCount(n) {
    if (n == null) return '?';
    if (n >= 1e8) return +(n / 1e8).toFixed(1) + '億';
    if (n >= 1e4) return +(n / 1e4).toFixed(1) + '万';
    return n.toLocaleString('ja-JP');
  }

  // ワード照合用の正規化：全角/半角・大文字/小文字の違いを吸収
  function normText(s) {
    return String(s || '').normalize('NFKC').toLowerCase();
  }

  // 1行1ワード。「/.../」で囲むと正規表現。「#」で始まる行はコメント
  function compileWords(text) {
    const out = [];
    for (let line of String(text || '').split(/\r?\n/)) {
      line = line.trim();
      if (!line || line.startsWith('#')) continue;
      const re = line.match(/^\/(.+)\/([a-z]*)$/);
      if (re) {
        try {
          const flags = re[2].includes('i') ? re[2] : re[2] + 'i';
          out.push({ re: new RegExp(re[1], flags.replace(/[gy]/g, '')) });
        } catch (_) {
          out.push({ error: line });
        }
      } else {
        out.push({ word: normText(line) });
      }
    }
    return out.filter((m) => !m.error);
  }

  function invalidWords(text) {
    return String(text || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => /^\/(.+)\/([a-z]*)$/.test(l))
      .filter((l) => {
        const m = l.match(/^\/(.+)\/([a-z]*)$/);
        try {
          new RegExp(m[1], m[2].replace(/[gy]/g, ''));
          return false;
        } catch (_) {
          return true;
        }
      });
  }

  function matchWords(matchers, text) {
    const raw = String(text || '');
    const n = normText(raw);
    return matchers.some((m) => (m.re ? m.re.test(raw) || m.re.test(n) : n.includes(m.word)));
  }

  const api = {
    norm,
    parseViews,
    parseSubs,
    parseInput,
    formatCount,
    compileWords,
    invalidWords,
    matchWords,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.YTF_PARSE = api;
})(typeof window !== 'undefined' ? window : globalThis);
