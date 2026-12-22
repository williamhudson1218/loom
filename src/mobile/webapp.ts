// Loom mobile PWA script (served at /m/app.js). Vanilla JS, no framework, no build step.
// Written for a CSP of script-src 'self': no inline handlers, everything is wired with
// addEventListener, and text goes in through textContent. Plain ES2017 inside a template
// string, so it must never contain a backtick or a dollar-brace; strings are joined with +.
// The desktop sidebar's drag-and-drop helpers (src/grouping.ts: reorderIds, applyGroupHoldsTo,
// dndScrollSpeed) are spliced in ahead of the app, so the phone moves groups the same way.

import { GROUPING_JS } from '../grouping.ts';
import { SCROLLFOLLOW_JS } from './scrollfollow.ts';
import { MDPARSE_JS } from './mdparse.ts';
import { SLACKMD_JS } from '../slackmd.ts';
import { BRAND_SVG } from '../brandicons.ts';
import { loadingMark } from '../logo.ts';

// The desktop's Slack renderer and brand logos, spliced into the phone's script. Two changes keep
// the phone's own rules (tests/mobileweb.test.ts): custom emoji images are off, since the page
// loads nothing from another origin, and the logos lose their xmlns attribute, which inline SVG
// does not need.
const SLACKMD_PHONE = SLACKMD_JS.replace("cu.indexOf('https://')===0", 'false');
if (SLACKMD_PHONE === SLACKMD_JS) throw new Error('slackmd.ts changed: the custom emoji image branch was not found');
const BRAND_PHONE = 'var BRAND_ICON=' + JSON.stringify(Object.fromEntries(Object.entries({ ...BRAND_SVG, loading: loadingMark(14, 'lmkp') }).map(([k, v]) => [k, v.replace(/ xmlns="[^"]*"/, '')]))) + ';\n';

export const APP_JS =
  String.raw`
(function () {
'use strict';
` +
  GROUPING_JS +
  SCROLLFOLLOW_JS +
  MDPARSE_JS +
  SLACKMD_PHONE +
  BRAND_PHONE +
  String.raw`

var app = document.getElementById('app');
var ROOT = document.documentElement;

// ---- small helpers ---------------------------------------------------------------
function append(el, kids) {
  kids.forEach(function (c) {
    if (c == null || c === false) return;
    if (Array.isArray(c)) append(el, c);
    else el.appendChild(typeof c === 'object' ? c : document.createTextNode(String(c)));
  });
}
// Plain text with its http(s) links made tappable. Slack's <url|label> markup shows the label.
// Links open outside the app: a slack.com or github.com link opens the Slack or GitHub app
// when it's installed (iOS universal links), Safari otherwise.
var URL_RE = /<(https?:\/\/[^|>\s]+)\|([^>]+)>|<(https?:\/\/[^>\s]+)>|(https?:\/\/[^\s<>"]+[^\s<>".,;:!?)\]'])/g;
function linked(text) {
  var f = document.createDocumentFragment(), s = String(text == null ? '' : text), i = 0, m;
  URL_RE.lastIndex = 0;
  while ((m = URL_RE.exec(s))) {
    if (m.index > i) f.appendChild(document.createTextNode(s.slice(i, m.index)));
    var url = m[1] || m[3] || m[4], label = m[2] || url;
    f.appendChild(h('a', { href: url, target: '_blank', rel: 'noopener noreferrer', class: 'lnk', text: label }));
    i = m.index + m[0].length;
  }
  if (i < s.length) f.appendChild(document.createTextNode(s.slice(i)));
  return f;
}
// Live agents by name -> chat key, for turning @mentions and bare names into links (in both Will's
// messages and the agents'). Rebuilt only when the set of live names changes. An agent that has
// ended is not in S.sessions, so its name stays plain text and never becomes a dead link.
var AG = { sig: '', map: null, re: null };
function agEsc(s) { return s.replace(/[^\w-]/g, function (c) { return '\\' + c; }); }
function agentIndex() {
  var rows = (S.sessions || []).filter(function (s) { return s.name && s.key; });
  var sig = rows.map(function (s) { return s.name.toLowerCase() + '\u0001' + s.key; }).sort().join('\u0002');
  if (sig === AG.sig) return AG;
  var map = {};
  rows.forEach(function (s) { var n = s.name.toLowerCase(); if (!map[n]) map[n] = s.key; });
  var names = Object.keys(map).sort(function (a, b) { return b.length - a.length; });
  AG.sig = sig; AG.map = map;
  AG.re = names.length ? new RegExp('(^|[^\\w-])(@?)(' + names.map(agEsc).join('|') + ')(?![\\w-])', 'gi') : null;
  return AG;
}
// A text run with any live-agent name (optionally @-prefixed) turned into a link that opens that
// chat; everything else keeps the ordinary URL linkifier.
function agentize(text) {
  var s = String(text == null ? '' : text), ix = agentIndex();
  if (!ix.re) return linked(s);
  var f = document.createDocumentFragment(), i = 0, m;
  ix.re.lastIndex = 0;
  while ((m = ix.re.exec(s))) {
    var key = ix.map[m[3].toLowerCase()];
    if (!key) continue;
    f.appendChild(linked(s.slice(i, m.index) + m[1]));
    f.appendChild(h('a', { href: '#s=' + encodeURIComponent(key), class: 'lnk agentlnk', text: m[2] + m[3] }));
    i = m.index + m[0].length;
  }
  if (i < s.length) f.appendChild(linked(s.slice(i)));
  return f;
}
// An agent reply as elements: mdBlocks/mdInline (src/mobile/mdparse.ts) parse, this builds with
// textContent only. Text spans still go through linked(), so bare and Slack-style links tap.
function mdSpans(text) {
  var f = document.createDocumentFragment();
  mdInline(text).forEach(function (sp) {
    if (sp.t === 'text') f.appendChild(agentize(sp.v));
    else if (sp.t === 'code') f.appendChild(h('code', { text: sp.v }));
    else if (sp.t === 'a') f.appendChild(h('a', { href: sp.href, target: '_blank', rel: 'noopener noreferrer', class: 'lnk', text: sp.v }));
    else { var el = document.createElement(sp.t === 'b' ? 'strong' : 'em'); el.appendChild(mdSpans(sp.v)); f.appendChild(el); }
  });
  return f;
}
function mdList(b) {
  var el = document.createElement(b.ordered ? 'ol' : 'ul');
  if (b.ordered && b.start !== 1) el.setAttribute('start', String(b.start));
  b.items.forEach(function (it) {
    var li = document.createElement('li');
    li.appendChild(mdSpans(it.text));
    if (it.sub) li.appendChild(mdList(it.sub));
    el.appendChild(li);
  });
  return el;
}
function mdCell(tag, v, al) {
  var c = document.createElement(tag);
  if (al) c.className = 'al-' + al;
  c.appendChild(mdSpans(v));
  return c;
}
function mdNodes(blocks) {
  var f = document.createDocumentFragment();
  blocks.forEach(function (b) {
    if (b.t === 'p') { var p = document.createElement('p'); p.appendChild(mdSpans(b.text)); f.appendChild(p); }
    else if (b.t === 'h') { var hd = document.createElement('div'); hd.className = 'md-h md-h' + Math.min(b.level, 3); hd.appendChild(mdSpans(b.text)); f.appendChild(hd); }
    else if (b.t === 'pre') f.appendChild(h('pre', { text: b.text }));
    else if (b.t === 'hr') f.appendChild(document.createElement('hr'));
    else if (b.t === 'quote') { var q = document.createElement('blockquote'); q.appendChild(mdNodes(b.blocks)); f.appendChild(q); }
    else if (b.t === 'list') f.appendChild(mdList(b));
    else if (b.t === 'table') {
      var t = document.createElement('table');
      if (b.head) {
        var tr = document.createElement('tr');
        b.head.forEach(function (c, i) { tr.appendChild(mdCell('th', c, b.align[i])); });
        t.appendChild(h('thead', {}, tr));
      }
      var tb = document.createElement('tbody');
      b.rows.forEach(function (r) {
        var row = document.createElement('tr');
        r.forEach(function (c, i) { row.appendChild(mdCell('td', c, b.align[i])); });
        tb.appendChild(row);
      });
      t.appendChild(tb);
      f.appendChild(h('div', { class: 'md-tbl' }, t));
    }
  });
  return f;
}
function mdView(text) { return mdNodes(mdBlocks(text)); }
function h(tag, props) {
  var el = document.createElement(tag);
  if (props) {
    Object.keys(props).forEach(function (k) {
      var v = props[k];
      if (v == null || v === false) return;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k === 'on') Object.keys(v).forEach(function (ev) { el.addEventListener(ev, v[ev]); });
      else if (k === 'value') el.value = v;
      else el.setAttribute(k, v === true ? '' : v);
    });
  }
  append(el, Array.prototype.slice.call(arguments, 2));
  return el;
}
function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); }
var ICONS = {
  chat: '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11.5a7.5 7.5 0 0 1-10.9 6.7L4 19.5l1.3-4.6A7.5 7.5 0 1 1 20 11.5z"></path></svg>',
  menu: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M4 8h16M4 16h10"></path></svg>',
  link: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.07 0l3-3a5 5 0 0 0-7.07-7.07l-1.5 1.5"></path><path d="M14 11a5 5 0 0 0-7.07 0l-3 3a5 5 0 0 0 7.07 7.07l1.5-1.5"></path></svg>',
  outbox: '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 13l3-8h12l3 8M3 13v6h18v-6M3 13h5l1.5 2.5h5L16 13h5"></path></svg>',
  launch: '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 16.5c-1.5 1.3-2 5-2 5s3.7-.5 5-2c.7-.8.7-2.1-.1-2.900a2.1 2.1 0 0 0-2.900-.1z"></path><path d="M12 15l-3-3a22 22 0 0 1 2-4A12.9 12.9 0 0 1 22 2c0 2.700-.8 7.500-6 11a22 22 0 0 1-4 2z"></path><path d="M9 12H4s.5-3 2-4c1.6-1.1 5 0 5 0"></path><path d="M12 15v5s3-.5 4-2c1.1-1.6 0-5 0-5"></path></svg>',
  settings: '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 01-2.83 2.83l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"></path></svg>',
  newchat: '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="5"></rect><path d="M12 8v8M8 12h8"></path></svg>',
  search: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"></circle><path d="M20 20l-4-4"></path></svg>',
  plus: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"></path></svg>',
  back: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7"></path></svg>',
  stop: '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><rect x="3" y="3" width="10" height="10" rx="2" fill="currentColor"></rect></svg>',
  send: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19V5M5 12l7-7 7 7"></path></svg>',
  warn: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true" style="flex:none;margin-top:1px"><path d="M12 9v4M12 17h.01M10.3 3.9L2 18a2 2 0 001.7 3h16.6a2 2 0 001.7-3L13.7 3.9a2 2 0 00-3.4 0z"></path></svg>',
  mic: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"></rect><path d="M5 11a7 7 0 0 0 14 0M12 18v3"></path></svg>',
  talk: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M4 10v4M8 7v10M12 4v16M16 7v10M20 10v4"></path></svg>',
  image: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="3"></rect><circle cx="9" cy="10" r="1.6"></circle><path d="M21 16l-5-5-8 8"></path></svg>',
  share: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" role="img" aria-label="Share icon" style="vertical-align:-2px"><path d="M12 3v12M7 8l5-5 5 5M5 13v6a2 2 0 002 2h10a2 2 0 002-2v-6"></path></svg>'
};
// name: one of ICONS, or a brand logo (slack, gmail, github). Both are static strings of this script.
// The app's loading mark (src/logo.ts) plus its short label; the mark rides in BRAND_ICON through icon(), the only place SVG text is parsed.
function loadingRow(label) { return h('span', { class: 'ldg' }, icon('loading'), label); }
function icon(name) { var t = document.createElement('span'); t.className = 'ico'; t.innerHTML = ICONS[name] || BRAND_ICON[name] || ''; return t; }
// Markup from slkRender (escaped text inside a fixed set of tags) as elements. It is parsed inertly
// and rebuilt from an allow-list, so nothing reaches the page that this function did not create:
// only these tags, class names, a margin for list nesting, and links to http(s) or mailto.
var SAFE_TAGS = { A: 1, B: 1, I: 1, S: 1, EM: 1, STRONG: 1, DEL: 1, CODE: 1, PRE: 1, BLOCKQUOTE: 1, BR: 1, DIV: 1, SPAN: 1 };
function safeNodes(html) {
  var doc = new DOMParser().parseFromString('<body>' + html, 'text/html'), f = document.createDocumentFragment();
  (function walk(src, dst) {
    Array.prototype.forEach.call(src.childNodes, function (n) {
      if (n.nodeType === 3) { dst.appendChild(document.createTextNode(n.nodeValue)); return; }
      if (n.nodeType !== 1) return;
      if (!SAFE_TAGS[n.tagName]) { walk(n, dst); return; }
      var e = document.createElement(n.tagName);
      if (n.className) e.className = n.className;
      if (n.tagName === 'A') {
        var u = n.getAttribute('href') || '';
        if (/^(https?:|mailto:)/i.test(u)) { e.setAttribute('href', u); e.setAttribute('target', '_blank'); e.setAttribute('rel', 'noopener noreferrer'); }
      }
      var ml = n.style ? n.style.marginLeft : '';
      if (/^[0-9]+px$/.test(ml)) e.style.marginLeft = ml;
      walk(n, e);
      dst.appendChild(e);
    });
  })(doc.body, f);
  return f;
}
function ls(k, v) {
  try { if (v === undefined) return localStorage.getItem(k); if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (e) {}
  return null;
}
function toMs(v) {
  if (v == null || v === '') return 0;
  if (typeof v === 'number') return v < 1e12 ? v * 1000 : v;
  var t = Date.parse(v);
  return isNaN(t) ? 0 : t;
}
function ago(v) {
  var ms = toMs(v);
  if (!ms) return '';
  var d = Math.max(0, Date.now() - ms);
  if (d < 45000) return 'now';
  if (d < 3600000) return Math.max(1, Math.round(d / 60000)) + 'm';
  if (d < 86400000) return Math.round(d / 3600000) + 'h';
  return Math.round(d / 86400000) + 'd';
}
function agoWords(v) {
  var ms = toMs(v);
  if (!ms) return 'never';
  var d = Date.now() - ms;
  if (d < 120000) return 'active now';
  if (d < 3600000) return 'last seen ' + Math.round(d / 60000) + ' minutes ago';
  if (d < 86400000) return 'last seen ' + Math.round(d / 3600000) + ' hours ago';
  var days = Math.round(d / 86400000);
  return 'last seen ' + days + (days === 1 ? ' day ago' : ' days ago');
}
function shortDate(v) {
  var ms = toMs(v);
  if (!ms) return '';
  try { return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }); } catch (e) { return ''; }
}

// ---- theme -----------------------------------------------------------------------
function getTheme() { var t = ls('loom.theme'); return t === 'light' || t === 'dark' ? t : 'system'; }
// Re-adds the tag rather than editing it: iOS repaints the status bar when a theme-color tag
// appears, but can keep a colour it sampled from the page (a sheet's dim) after an attribute change.
function syncThemeColor() {
  var m = document.querySelector('meta[name="theme-color"]');
  if (!m) return;
  var c = getComputedStyle(ROOT).getPropertyValue('--bg').trim();
  if (!c) return;
  var n = document.createElement('meta');
  n.setAttribute('name', 'theme-color');
  n.setAttribute('content', c);
  m.parentNode.replaceChild(n, m);
}
function applyTheme(t) {
  if (t === 'light' || t === 'dark') ROOT.setAttribute('data-theme', t); else ROOT.removeAttribute('data-theme');
  syncThemeColor();
}
try { window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', syncThemeColor); } catch (e) {}

// ---- api -------------------------------------------------------------------------
var S = { me: null, raw: null, tried: false, groups: [], sections: [], sessions: [], counts: { working: 0, turn: 0, waiting: 0, saved: 0, recent: 0 }, outboxPending: 0, launchPending: 0, live: true, onSessions: null, tabs: null };
var shellUp = false;

// Fill the screen: #app is fixed to the layout viewport (CSS). With the keyboard up, iOS keeps the
// layout viewport full height and pans the page; pin #app to the visible part instead so the
// composer sits right above the keyboard (and drop its home-indicator padding, which the keyboard covers).
// #app follows the visual viewport (the part of the screen actually visible): its height and top
// come from window.visualViewport every time it changes. iOS's own signals were unreliable both
// ways: with the keyboard up the layout viewport sometimes stayed full height (the composer sat
// under the keyboard), and after it closed the page could stay scrolled (dead space at the bottom
// until dragged). 'kb' (keyboard up, which drops the composer's home-indicator padding) compares
// against the tallest height seen at this width. Skipped while pinch-zoomed.
(function () {
  var vv = window.visualViewport;
  if (!vv) return;
  var tallest = 0, width = 0;
  function fit() {
    if (Math.abs(vv.scale - 1) > 0.01) return;
    if (window.scrollX || window.scrollY) window.scrollTo(0, 0);
    if (document.scrollingElement && document.scrollingElement.scrollTop) document.scrollingElement.scrollTop = 0;
    var h = Math.round(vv.height), w = Math.round(vv.width);
    if (w !== width) { width = w; tallest = 0; }
    tallest = Math.max(tallest, h, vv.offsetTop ? 0 : window.innerHeight);
    app.classList.add('vv');
    app.classList.toggle('kb', tallest - h > 120);
    app.style.height = h + 'px';
    app.style.top = Math.round(vv.offsetTop) + 'px';
  }
  function soon() { fit(); setTimeout(fit, 60); setTimeout(fit, 300); setTimeout(fit, 700); }
  vv.addEventListener('resize', fit);
  vv.addEventListener('scroll', fit);
  window.addEventListener('scroll', fit, { passive: true });
  document.addEventListener('focusin', soon);
  document.addEventListener('focusout', soon);
  window.addEventListener('pageshow', soon);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) soon(); });
  fit();
})();

// The last 40 requests: the whole round trip and the Mac's own share of it (Server-Timing), for
// Settings › Connection. The difference is the network between the phone and the Mac.
var NET = [];
function noteTiming(total, st) {
  var m = /dur=([0-9.]+)/.exec(st || '');
  NET.push({ total: total, app: m ? Number(m[1]) : null });
  if (NET.length > 40) NET.shift();
}
function netSummary() {
  var rows = NET.filter(function (x) { return x.app !== null; });
  if (rows.length < 3) return null;
  function med(a) { a = a.slice().sort(function (x, y) { return x - y; }); return Math.round(a[Math.floor(a.length / 2)]); }
  var total = med(rows.map(function (x) { return x.total; })), app = med(rows.map(function (x) { return x.app; }));
  return { total: total, app: app, net: Math.max(0, total - app), n: rows.length };
}
// The last messages seen in each chat opened this visit, so reopening one paints at once
// instead of waiting on the Mac. The newest twelve chats.
var CHATCACHE = {}, CHATCACHE_KEYS = [];
function cacheChat(key, v) {
  if (!CHATCACHE[key]) { CHATCACHE_KEYS.push(key); if (CHATCACHE_KEYS.length > 12) delete CHATCACHE[CHATCACHE_KEYS.shift()]; }
  CHATCACHE[key] = v;
}
function api(path, opt) {
  opt = opt || {};
  var init = { method: opt.method || 'GET', credentials: 'same-origin', cache: 'no-store', headers: {} };
  if (opt.body !== undefined) {
    init.method = opt.method || 'POST';
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(opt.body);
  }
  var t0 = Date.now();
  return fetch(path, init).then(function (r) {
    noteTiming(Date.now() - t0, r.headers.get('server-timing'));
    return r.json().catch(function () { return {}; }).then(function (j) {
      if (r.status === 401 && !opt.pub) onUnauthed();
      return { ok: r.ok, status: r.status, json: j || {} };
    });
  }, function () { return { ok: false, status: 0, json: {} }; });
}
function errText(r, fallback) {
  var j = r && r.json || {};
  return j.error || j.detail || j.message || (r && r.status === 0 ? 'Can’t reach Loom' : fallback) || 'Something went wrong';
}
function onUnauthed() {
  if (!S.me && !shellUp) return;
  S.me = null;
  stopAll();
  showPairing();
}

// ---- polling ---------------------------------------------------------------------
var pollers = [];
function poll(fn, ms) {
  var t = 0, dead = false;
  function tick() { if (dead) return; if (!document.hidden) fn(); }
  function onVis() { if (!document.hidden) tick(); }
  document.addEventListener('visibilitychange', onVis);
  t = setInterval(tick, ms);
  tick();
  var p = { stop: function () { dead = true; clearInterval(t); document.removeEventListener('visibilitychange', onVis); } };
  pollers.push(p);
  return p;
}
function stopAll() { pollers.forEach(function (p) { p.stop(); }); pollers = []; if (curScreen && curScreen.stop) curScreen.stop(); curScreen = null; }

// ---- toast and sheet -------------------------------------------------------------
var toastEl = null, toastTimer = 0;
function toast(msg, undo) {
  if (toastEl) { toastEl.remove(); toastEl = null; }
  clearTimeout(toastTimer);
  var btn = undo ? h('button', { text: 'Undo', on: { click: function () { hideToast(); undo(); } } }) : null;
  // Top of the screen, so it never covers the composer or the tab bar. Taps pass straight through it
  // (only Undo catches them), so it never stands between a thumb and the back button under it.
  toastEl = h('div', { class: 'toast', role: 'status' }, h('span', { text: msg }), btn);
  app.appendChild(toastEl);
  toastTimer = setTimeout(hideToast, undo ? 4000 : 2000);
}
function hideToast() { clearTimeout(toastTimer); if (toastEl) { toastEl.remove(); toastEl = null; } }
function openSheet(build, onClose) {
  var ov = h('div', { class: 'overlay' });
  var sheet = h('div', { class: 'sheet', role: 'dialog' });
  ov.appendChild(sheet);
  ov.addEventListener('click', function (e) { if (e.target === ov) close(); });
  function close() { ov.remove(); syncThemeColor(); if (onClose) onClose(); }
  build(sheet, close);
  app.appendChild(ov);
  return close;
}
function confirmSheet(title, body, okLabel, danger) {
  return new Promise(function (res) {
    openSheet(function (sheet, close) {
      sheet.appendChild(h('div', { class: 'ttl', text: title }));
      if (body) sheet.appendChild(h('div', { class: 'muted', text: body }));
      sheet.appendChild(h('div', { class: 'ro' },
        h('button', { class: 'btn big', text: 'Cancel', on: { click: function () { res(false); close(); } } }),
        h('button', { class: danger ? 'btn big dng' : 'btn big pri', text: okLabel, on: { click: function () { res(true); close(); } } })));
    }, function () { res(false); });
  });
}

// ---- stages ----------------------------------------------------------------------
var GLYPH = { discovery: '?', implementation: '+', shipping: '^', thread: '~', blocked: '!' };
var STAGE = { discovery: 'Discovery', implementation: 'Implementing', shipping: 'Launching', thread: 'In a thread', blocked: 'Blocked' };
function stageOf(s) { return GLYPH[s.stage] ? s.stage : 'implementation'; }
// An agent's face: the server's trusted, pre-rendered SVG (src/personas.ts renderAvatarSvg); never built here.
function faceEl(svg, cls) { var f = document.createElement('span'); f.className = 'face' + (cls ? ' ' + cls : ''); f.insertAdjacentHTML('beforeend', svg || ''); return f; }
// Where a send that the server routed to an agent should take the phone: a resumed chat by its key, a relayed-to pane by its row.
function routedKey(j) {
  var d = j && j.decision;
  if (!d) return '';
  if (d.decision === 'resume' && d.session_id) return 'claude:' + d.session_id;
  if (d.decision === 'relay' && j.pane_id) {
    var hit = '';
    (S.sections || []).forEach(function (g) { (g.sessions || []).forEach(function (x) { if (!hit && x.pane === j.pane_id) hit = x.key; }); });
    return hit;
  }
  return '';
}
function glyphEl(s) { var st = stageOf(s); return h('span', { class: 'glyph st-' + st, title: STAGE[st], text: GLYPH[st] }); }

// ---- shell -----------------------------------------------------------------------
// Layout: #screen (the page, with the floating glass row over it), the tab bar below it (always
// there; with the keyboard up CSS hides it so the reply box sits on the keyboard), and the chat
// list drawer over everything. The page is rebuilt on every route; the tab bar and drawer persist.
var screenEl = null, tabbarEl = null, topEl = null, curScreen = null, tabBtns = {}, drawer = null, topRO = null;
var LAST_CHAT = 'loom.lastchat';
function buildShell() {
  clear(app);
  hideToast();
  screenEl = h('div', { class: 'scr', id: 'screen' });
  tabbarEl = h('nav', { class: 'tabbar', 'aria-label': 'Main' });
  tabBtns = {};
  [['chat', 'Chat'], ['outbox', 'Outbox'], ['launch', 'Launch'], ['settings', 'Settings']].forEach(function (t) {
    var badge = h('span', { class: 'badge' });
    badge.style.display = 'none';
    var b = h('button', { class: 'tab', 'aria-label': t[1], on: { click: function () { tabTap(t[0]); } } }, icon(t[0]), t[0] === 'settings' ? null : badge);
    tabBtns[t[0]] = { btn: b, badge: badge };
    tabbarEl.appendChild(b);
  });
  app.appendChild(screenEl);
  app.appendChild(tabbarEl);
  drawer = buildDrawer();
  app.appendChild(drawer.el);
  S.onSessions = drawer.render;
  shellUp = true;
}
// Chat opens the last chat (the route resolves it); on a chat already, or with nothing to open, it is the drawer.
function tabTap(name) {
  var r = parseHash();
  if (name === 'chat') {
    if (r.screen === 'detail') return;
    if (r.screen === 'chat') { drawer.open(); return; }
    location.hash = '#sessions';
    return;
  }
  location.hash = '#' + name;
}
function updateBadges() {
  var n = S.counts.turn || 0, o = S.outboxPending || 0, l = S.launchPending || 0;
  function set(k, v, label) {
    var t = tabBtns[k]; if (!t) return;
    t.badge.textContent = String(v); t.badge.style.display = v > 0 ? '' : 'none';
    t.btn.setAttribute('aria-label', label + (v > 0 ? ', ' + v + (k === 'chat' ? ' need you' : k === 'launch' ? ' features staged' : ' drafts') : ''));
  }
  set('chat', n, 'Chat'); set('outbox', o, 'Outbox'); set('launch', l, 'Launch');
}
function setActiveTab(name) {
  Object.keys(tabBtns).forEach(function (k) { tabBtns[k].btn.classList.toggle('on', k === name); });
}

// The floating glass row at the top of every page: the chat list button at the left, an optional
// label in the middle (a chat's name and status dot, or a page's name), and a glass pill at the
// right (Search and New chat everywhere; a chat adds Talk and More). Content scrolls under it.
// o.back: a way back that stays beside the list button (an archived chat goes back to Search).
function gbtn(label, ic, fn, cls) { return h('button', { class: 'iconbtn ' + (cls || ''), 'aria-label': label, title: label, on: { click: fn } }, ic); }
function setFloat(o) {
  o = o || {};
  clear(topEl);
  var left = h('div', { class: 'glass gleft' }, gbtn('Chats', icon('menu'), function () { drawer.toggle(); }, 'menubtn'));
  if (o.back) left.appendChild(gbtn(o.back.label, icon('back'), o.back.fn, 'dback'));
  var dot = o.dot ? h('span', { class: 'ldot' }) : null;
  var text = h('span', { class: 'ltext', text: o.label || '' });
  var label = h('div', { class: 'flabel' }, dot, o.persona ? faceEl(o.persona.avatar_svg, 'fsm') : null, o.persona ? h('span', { class: 'lagent', text: o.persona.name }) : null, text);
  var pill = h('div', { class: 'glass gpill' }, gbtn('Search chats', icon('search'), function () { location.hash = '#search'; }, 'searchbtn'), gbtn('New chat', icon('newchat'), function () { location.hash = '#new'; }, 'newbtn'));
  (o.extra || []).forEach(function (b) { pill.appendChild(b); });
  topEl.appendChild(h('div', { class: 'fbar' }, left, label, pill));
  return { dot: dot, text: text, pill: pill };
}
// Pages pad their top by the row's height (--dtop) so nothing starts hidden under it.
function fitTop() {
  var t = topEl ? topEl.offsetHeight : 0;
  if (t > 0) screenEl.style.setProperty('--dtop', t + 'px');
}
function reducedMotion() { try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) { return false; } }

// ---- routing ---------------------------------------------------------------------
function parseHash() {
  var x = (location.hash || '').replace(/^#/, '');
  if (x.indexOf('s=') === 0) { try { return { screen: 'detail', key: decodeURIComponent(x.slice(2)) }; } catch (e) {} }
  if (x === 'outbox') return { screen: 'outbox' };
  if (x === 'items') return { screen: 'items' };
  // An old #outbox?s=<key> link (the chat's drafts used to be their own screen) opens the chat.
  if (x.indexOf('outbox?s=') === 0) { try { return { screen: 'detail', key: decodeURIComponent(x.slice(9)) }; } catch (e) {} }
  if (x === 'launch') return { screen: 'launch' };
  if (x === 'settings') return { screen: 'settings' };
  if (x === 'search') return { screen: 'search' };
  if (x === 'new') return { screen: 'new' };
  // #sessions and an empty hash: the Chat tab, which opens the last chat viewed.
  return { screen: 'chat' };
}
function route() {
  if (!S.me || !shellUp) return;
  var r = parseHash();
  if (curScreen && curScreen.stop) curScreen.stop();
  if (topRO) { topRO.disconnect(); topRO = null; }
  hideToast();
  drawer.close(true);
  clear(screenEl);
  screenEl.style.removeProperty('--dtop');
  topEl = h('div', { class: 'ftop' });
  screenEl.appendChild(topEl);
  setActiveTab(r.screen === 'detail' || r.screen === 'chat' || r.screen === 'new' ? 'chat' : r.screen === 'items' ? 'outbox' : r.screen);
  if (r.screen === 'detail' && r.key.indexOf('archive:') !== 0) ls(LAST_CHAT, r.key);
  curScreen = SCREENS[r.screen](r) || {};
  fitTop();
  if (window.ResizeObserver) { topRO = new ResizeObserver(fitTop); topRO.observe(topEl); }
  if (pendingToast) { toast(pendingToast); pendingToast = ''; }
}

// ---- sessions --------------------------------------------------------------------
// Status sections match the desktop sidebar's (src/grouping.ts); user groups get a neutral heading.
var STATUS = {
  working: { color: 'var(--green)', prefix: 'last:' },
  turn: { color: 'var(--accent)', prefix: 'asked:' },
  waiting: { color: 'var(--warn)', prefix: 'waiting:' },
  saved: { color: 'var(--muted)', prefix: 'last:' },
  recent: { color: 'var(--muted)', prefix: 'last:' }
};
function statusInfo(k) { return STATUS[k] || STATUS.recent; }
function sessionByKey(key) { return S.sessions.filter(function (s) { return s.key === key; })[0] || null; }
// A chat just started from the New chat page: open it once its launch has a live chat (key), or give up after a minute.
var OPENING = null;
function openStarted() {
  if (!OPENING) return;
  if (Date.now() > OPENING.until) { OPENING = null; return; }
  var l = (S.launches || []).filter(function (x) { return x.pane_id === OPENING.pane && x.key; })[0];
  if (l) { OPENING = null; location.hash = '#s=' + encodeURIComponent(l.key); }
}
function launchAct(l, what) {
  return api('/m/api/new/' + what, { body: { id: l.id } }).then(function (x) {
    if (!x.ok) toast(errText(x, what === 'retry' ? 'Could not retry' : 'Could not dismiss'));
    else if (what === 'retry') toast('Starting again…');
    return loadSessions();
  });
}
// The New chat page (#new), laid out like a chat with nothing in it yet: a prompt in the middle,
// and at the bottom the chat's own composer with the project and group above it. Send hands the
// first prompt to the desktop's New thread and the page opens the chat once it is live.
function newChatScreen() {
  setFloat({ label: 'New chat' });
  var KEY = '#new';
  var proj = h('select', { class: 'nchip', 'aria-label': 'Project' });
  var grp = h('select', { class: 'nchip', 'aria-label': 'Group' });
  var ta = h('textarea', { class: 'tinput', rows: '1', placeholder: 'What should Claude work on?', enterkeyhint: 'enter', 'aria-label': 'First prompt' });
  var fileIn = h('input', { type: 'file', accept: 'image/*', multiple: 'multiple', class: 'filein', 'aria-hidden': 'true', tabindex: '-1' });
  var attachBtn = h('button', { class: 'attachbtn', 'aria-label': 'Attach photos', title: 'Attach photos', on: { click: function () { fileIn.click(); } } }, icon('plus'));
  var micBtn = h('button', { class: 'micbtn', 'aria-label': 'Dictate', title: 'Dictate', style: 'display:none' }, icon('mic'));
  var go = h('button', { class: 'sendbtn', 'aria-label': 'Start chat' }, icon('send'));
  var thumbs = h('div', { class: 'thumbs' });
  var crow = h('div', { class: 'crow' }, h('div', { class: 'tbox' }, ta), h('div', { class: 'cacts' }, attachBtn, h('span', { class: 'cgap' }), micBtn, go), fileIn);
  var headline = h('div', { class: 'cht', text: 'What are we working on?' });
  var sub = h('div', { class: 'muted', text: S.live ? 'It starts on your Mac, in the project below.' : 'Can’t reach Loom on your Mac. Check that it is running and that Phone access is on.' });
  var mid = h('div', { class: 'chome nhome' }, headline, sub);
  // Typing @ at the start offers the agents (GET /m/api/personas); tapping one fills in @handle and keeps the keyboard up.
  var agents = [], agentBox = h('div', { class: 'agentpick', style: 'display:none', role: 'listbox', 'aria-label': 'Agents' });
  api('/m/api/personas').then(function (r) { if (alive && r.ok && Array.isArray(r.json)) { agents = r.json; paintAgents(); } });
  function paintAgents() {
    var m = /^@([^\s]*)$/.exec(ta.value);
    var q = m ? m[1].toLowerCase() : null;
    var hits = q === null ? [] : agents.filter(function (a) { return a.handle.toLowerCase().indexOf(q) === 0 || (a.name || '').toLowerCase().indexOf(q) === 0; });
    clear(agentBox);
    agentBox.style.display = hits.length ? '' : 'none';
    if (!hits.length) return;
    hits.slice(0, 6).forEach(function (a) {
      var b = h('button', { class: 'agentopt', role: 'option', type: 'button' }, faceEl(a.avatar_svg, 'fmd'), h('span', { class: 'aohandle', text: '@' + a.handle }), h('span', { class: 'aoarea', text: a.area || '' }));
      b.addEventListener('pointerdown', function (e) { e.preventDefault(); }); // do not blur the box
      b.addEventListener('click', function () { ta.value = '@' + a.handle + ' '; drafts[KEY] = ta.value; grow(); paintAgents(); ta.focus(); });
      agentBox.appendChild(b);
    });
    agentBox.appendChild(h('div', { class: 'agenthint muted', text: 'Add "new" or "continue" after the name to choose yourself.' }));
  }
  var pending = [], busy = false, alive = true, dict = null, giveUp = 0;
  screenEl.appendChild(h('div', { class: 'scr dscr' }, mid, h('div', { class: 'composer' }, agentBox, h('div', { class: 'nchips' }, proj, grp), thumbs, crow)));
  mid.addEventListener('click', function () { ta.blur(); });
  proj.appendChild(h('option', { value: '', text: 'Loading…' }));
  grp.appendChild(h('option', { value: '0', text: 'No group' }));
  S.groups.forEach(function (g) { grp.appendChild(h('option', { value: String(g.id), text: g.name })); });
  api('/m/api/new').then(function (r) {
    if (!alive) return;
    clear(proj);
    var list = r.ok ? (r.json.projects || []) : [];
    if (!list.length) { proj.appendChild(h('option', { value: '', text: 'No projects' })); return; }
    list.forEach(function (p) { proj.appendChild(h('option', { value: p.path, text: p.name || p.path })); });
    proj.value = r.json.default || list[0].path;
  });
  // Empty, the box is one line (attach, text, buttons); with text in it the text takes the top and
  // the buttons the row under it. The class goes on first: it changes the width. Focus alone never
  // changes the layout: moving the box as the keyboard opens left it hidden behind the keyboard on iOS.
  function grow() { crow.classList.toggle('one', !ta.value); ta.style.height = 'auto'; ta.style.height = Math.min(140, ta.scrollHeight) + 'px'; }
  ta.value = drafts[KEY] || '';
  ta.addEventListener('input', function () { drafts[KEY] = ta.value; grow(); paintAgents(); });
  grow();
  paintAgents();
  function paintThumbs() {
    clear(thumbs);
    pending.forEach(function (p) {
      var rm = h('button', { class: 'thumbx', 'aria-label': 'Remove photo', on: { click: function () {
        pending = pending.filter(function (q) { return q !== p; }); URL.revokeObjectURL(p.url); paintThumbs();
      } } }, '×');
      thumbs.appendChild(h('div', { class: 'thumb' + (p.err ? ' bad' : p.id ? '' : ' up') }, h('img', { src: p.url, alt: '' }), rm));
    });
  }
  function addFiles(files) {
    Array.prototype.forEach.call(files || [], function (f) {
      if (!/^image\//.test(f.type) || pending.length >= 10) return;
      var p = { url: URL.createObjectURL(f), id: '', err: false };
      pending.push(p); paintThumbs();
      shrink(f).then(function (blob) {
        return fetch('/m/api/image', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': blob.type || 'application/octet-stream' }, body: blob });
      }).then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { return { ok: r.ok, json: j }; }); })
        .catch(function () { return { ok: false, json: {} }; })
        .then(function (x) {
          if (x.ok && x.json.id) p.id = x.json.id; else { p.err = true; toast(errText({ json: x.json }, 'Could not upload photo')); }
          paintThumbs();
        });
    });
  }
  fileIn.addEventListener('change', function () { addFiles(fileIn.files); fileIn.value = ''; });
  ta.addEventListener('paste', function (e) {
    var fs = pastedImages(e);
    if (fs.length) { e.preventDefault(); addFiles(fs); }
  });
  // Dictation, as in a chat: tap to record, tap again to stop; the words land in the box.
  voiceReady().then(function (ok) { if (alive && ok && window.LoomTalk && window.LoomTalk.dictate) micBtn.style.display = ''; });
  function micState(st) { micBtn.setAttribute('data-state', st); micBtn.setAttribute('aria-label', st === 'rec' ? 'Stop dictating' : st === 'busy' ? 'Transcribing' : 'Dictate'); micBtn.style.removeProperty('--lvl'); }
  micBtn.addEventListener('click', function () {
    if (micBtn.getAttribute('data-state') === 'busy') return;
    if (dict) { micState('busy'); dict.stop(); return; }
    ta.blur();
    var d = dict = window.LoomTalk.dictate({ onLevel: function (rms) { micBtn.style.setProperty('--lvl', Math.min(1, rms * 8).toFixed(2)); } });
    micState('rec');
    d.done.then(function (text) {
      if (dict === d) dict = null;
      if (!alive) return;
      micState('');
      if (!text) { toast('Didn’t catch that'); return; }
      var cur = ta.value.replace(/\s+$/, '');
      ta.value = cur ? cur + ' ' + text : text;
      drafts[KEY] = ta.value; grow();
    }, function (e) {
      if (dict === d) dict = null;
      if (!alive) return;
      micState(''); toast(e && e.message ? e.message : 'Could not record');
    });
  });
  function setBusy(on) {
    busy = on; go.disabled = on; ta.disabled = on; proj.disabled = on; grp.disabled = on; attachBtn.disabled = on;
    headline.textContent = on ? 'Starting your chat…' : 'What are we working on?';
    sub.textContent = on ? 'It opens here as soon as it is live on your Mac.' : 'It starts on your Mac, in the project below.';
  }
  go.addEventListener('click', function () {
    if (busy) return;
    var prompt = ta.value.trim(), ids = pending.filter(function (p) { return p.id; }).map(function (p) { return p.id; });
    if (pending.some(function (p) { return !p.id && !p.err; })) { toast('Photos are still uploading'); return; }
    if (!proj.value) { toast('Pick a project'); return; }
    if (!prompt && !ids.length) { toast('Write a prompt first'); return; }
    ta.blur();
    setBusy(true);
    var body = { project: proj.value, prompt: prompt, images: ids };
    if (Number(grp.value)) body.group_id = Number(grp.value);
    api('/m/api/new', { body: body }).then(function (x) {
      if (!alive) return;
      if (!x.ok) { setBusy(false); toast(errText(x, 'Could not start the chat')); return; }
      var rk = routedKey(x.json);
      if (x.json.decision && !x.json.pane_id && !rk) { setBusy(false); toast(x.json.detail || 'Sent'); return; }
      if (rk) { ta.value = ''; drafts[KEY] = ''; loadSessions(); location.hash = '#s=' + encodeURIComponent(rk); return; }
      // openStarted (after each sessions load) moves to the chat; the page stays put until then.
      OPENING = { pane: x.json.pane_id || '', until: Date.now() + 60000 };
      ta.value = ''; drafts[KEY] = ''; grow();
      pending.forEach(function (p) { URL.revokeObjectURL(p.url); }); pending = []; paintThumbs();
      loadSessions(); setTimeout(loadSessions, 1500);
      giveUp = setTimeout(function () { if (alive) { setBusy(false); toast('Still starting. It will show in your chat list.'); } }, 60000);
    });
  });
  return { stop: function () { alive = false; clearTimeout(giveUp); if (dict) { dict.cancel(); dict = null; } pending.forEach(function (p) { URL.revokeObjectURL(p.url); }); } };
}
function loadSessions() {
  return api('/m/api/sessions').then(function (r) {
    var first = !S.tried;
    S.tried = true;
    if (r.ok) {
      S.live = true;
      S.raw = r.json;
      S.launches = r.json.launches || [];
      openStarted();
      if (r.json.version) S.version = r.json.version;
      relayout();
      S.counts = r.json.counts || { working: 0, turn: 0, waiting: 0, saved: 0, recent: 0 };
      S.outboxPending = r.json.outbox_pending || 0;
      S.launchPending = r.json.launch_pending || 0;
    } else if (r.status !== 401) S.live = false;
    updateBadges();
    if (S.onSessions) S.onSessions();
    // The Chat tab was waiting on the first answer to know which chat to open.
    if (first && homeWait) route();
  });
}
// ---- groups: optimistic moves, held over polls until the server agrees (grouping.ts) ----
// Images on a paste event: files when the browser fills them in, else the image items (iOS Safari).
function pastedImages(e) {
  var cd = e.clipboardData, out = [];
  if (!cd) return out;
  Array.prototype.forEach.call(cd.files || [], function (f) { if (/^image\//.test(f.type)) out.push(f); });
  if (!out.length) Array.prototype.forEach.call(cd.items || [], function (it) {
    if (it.kind === 'file' && /^image\//.test(it.type)) { var f = it.getAsFile(); if (f) out.push(f); }
  });
  return out;
}
function shrink(file) {
  if (file.type === 'image/gif' || !window.createImageBitmap) return Promise.resolve(file);
  return createImageBitmap(file).then(function (bm) {
    var k = Math.min(1, 2048 / Math.max(bm.width, bm.height));
    if (k === 1 && file.type === 'image/jpeg' && file.size < 1500000) { if (bm.close) bm.close(); return file; }
    var cv = document.createElement('canvas');
    cv.width = Math.round(bm.width * k); cv.height = Math.round(bm.height * k);
    cv.getContext('2d').drawImage(bm, 0, 0, cv.width, cv.height);
    if (bm.close) bm.close();
    return new Promise(function (res) { cv.toBlob(function (b) { res(b || file); }, 'image/jpeg', 0.85); });
  }).catch(function () { return file; });
}
var GH = { chats: {}, order: null };
var HOLD_MS = 15000;
function newestFirst(a, b) { return (toMs(b.last_active_at) || 0) - (toMs(a.last_active_at) || 0) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0); }
// The server's layout (sessionsPayload in api.ts, the desktop's default view): every user group in
// order, empty ones too, then Recent (fresh ungrouped chats), then Stale (older ungrouped ones),
// rebuilt from rows whose group a pending move has changed.
function buildSections(chats, groups) {
  var byG = {}, recent = [], stale = [], out = [];
  groups.forEach(function (g) { byG[g.id] = []; });
  chats.forEach(function (c) {
    var gid = c.group ? c.group.id : 0;
    if (gid && byG[gid]) byG[gid].push(c.row);
    else (c.row.stale ? stale : recent).push(c.row);
  });
  groups.forEach(function (g) { out.push({ key: 'g:' + g.id, name: g.name, kind: 'group', group_id: g.id, sessions: byG[g.id].sort(newestFirst) }); });
  if (recent.length) out.push({ key: 'recent', name: 'Recent', kind: 'list', sessions: recent.sort(newestFirst) });
  if (stale.length) out.push({ key: 'stale', name: 'Stale', kind: 'list', sessions: stale.sort(newestFirst) });
  return out;
}
// Chats closed from the list's swipe, hidden at once until the server drops them (or 15 s pass).
var CLOSING = {};
function relayout() {
  if (!S.raw) return;
  var secs = S.raw.sections || [], groups = (S.raw.groups || []).slice();
  var now = Date.now(), closing = Object.keys(CLOSING).filter(function (k) { if (now > CLOSING[k]) { delete CLOSING[k]; return false; } return true; });
  if (closing.length) secs = secs.map(function (x) { return Object.assign({}, x, { sessions: (x.sessions || []).filter(function (s) { return !CLOSING[s.key]; }) }); });
  if (Object.keys(GH.chats).length || GH.order) {
    var chats = [];
    secs.forEach(function (x) { (x.sessions || []).forEach(function (s) { chats.push({ key: s.key, row: s, group: x.kind === 'group' && x.group_id ? { id: x.group_id } : null }); }); });
    groups = applyGroupHoldsTo(GH, chats, groups, function (c) { return c.key; }, Date.now()).filter(Boolean);
    secs = buildSections(chats, groups);
  }
  S.groups = groups;
  S.sections = secs;
  S.sessions = [].concat.apply([], secs.map(function (x) { return x.sessions || []; }));
  if (S.sessions.length) { var sm = seenMap(); saveSeen(sm || seenSeed(S.sessions)); }
}
// Unread dots (rules in src/mobile/scrollfollow.ts): per device, keyed on the server's last_active_at.
var SEEN = null;
function seenMap() {
  if (SEEN) return SEEN;
  try { SEEN = JSON.parse(ls('loom.seen') || 'null'); } catch (e) { SEEN = null; }
  return SEEN;
}
function saveSeen(m) {
  // Keep only chats still on the board, so the map can't grow forever.
  var live = {};
  (S.sessions || []).forEach(function (s) { live[s.key] = true; });
  var o = {};
  Object.keys(m).forEach(function (k) { if (live[k] || !S.sessions || !S.sessions.length) o[k] = m[k]; });
  SEEN = o; ls('loom.seen', JSON.stringify(o));
}
function markSeen(key, at) { var n = seenAfter(seenMap() || {}, key, at); if (n) { SEEN = n; ls('loom.seen', JSON.stringify(n)); } }
function isUnread(s) { var m = seenMap(); return !!m && chatUnread(s.group, s.last_active_at, m[s.key]); }
function redraw() { relayout(); if (S.onSessions) S.onSessions(); }
function groupName(id) { var g = S.groups.filter(function (x) { return x.id === id; })[0]; return g ? g.name : 'group'; }
function moveChat(key, gid, from) {
  gid = gid || 0;
  var name = gid ? groupName(gid) : '';
  GH.chats[key] = { gid: gid, until: Date.now() + HOLD_MS, acked: false };
  redraw();
  api('/m/api/groups/move', { body: { key: key, group_id: gid || null } }).then(function (r) {
    if (r.ok) {
      if (GH.chats[key]) GH.chats[key].acked = true;
      toast(gid ? 'Moved to ' + name : 'Removed from group', from === undefined ? null : function () { moveChat(key, from); });
      loadSessions();
    } else {
      delete GH.chats[key];
      redraw();
      toast(errText(r, 'Could not move that chat'));
    }
  });
}
function reorderGroup(dragId, targetId, after) {
  var ids = S.groups.map(function (g) { return g.id; });
  var next = reorderIds(ids, dragId, targetId, after);
  if (next.join(',') === ids.join(',')) return;
  GH.order = { ids: next, until: Date.now() + HOLD_MS, acked: false };
  redraw();
  api('/m/api/groups/order', { body: { ids: next } }).then(function (r) {
    if (r.ok) { if (GH.order) GH.order.acked = true; loadSessions(); }
    else { GH.order = null; redraw(); toast(errText(r, 'Could not reorder groups')); }
  });
}
function moveSheet(key, cur) {
  var s = sessionByKey(key);
  openSheet(function (sheet, close) {
    sheet.appendChild(h('div', { class: 'ttl', text: 'Move to group' }));
    if (s) sheet.appendChild(h('div', { class: 'muted', text: s.topic || s.name || s.key }));
    var opts = h('div', { class: 'mvlist' });
    function opt(id, label) {
      opts.appendChild(h('button', { class: 'mvopt' + (id === cur ? ' on' : ''), on: { click: function () { close(); if (id !== cur) moveChat(key, id, cur); } } },
        h('span', { text: label }), id === cur ? h('span', { class: 'chk', text: '✓' }) : null));
    }
    S.groups.forEach(function (g) { opt(g.id, g.name); });
    opt(0, 'No group');
    sheet.appendChild(opts);
    if (!S.groups.length) sheet.appendChild(h('div', { class: 'muted', text: 'No groups yet. Make one in the sidebar on your Mac.' }));
    sheet.appendChild(h('div', { class: 'ro' }, h('button', { class: 'btn big', text: 'Cancel', on: { click: close } })));
  });
}
// A parent shows how many chats it started and the most urgent of them (chat_parents, src/chattree.ts).
function kidChip(s) {
  var lbl = s.kid_status === 'turn' ? ' · your turn' : s.kid_status === 'working' ? ' · working' : '';
  return h('span', { class: 'kidct' + (s.kid_status === 'turn' ? ' turn' : ''), title: s.kids + (s.kids === 1 ? ' chat' : ' chats') + ' started from this one', text: String(s.kids) + lbl });
}
// Collapsed sections, per phone: user groups by id (a rename keeps it), status sections by name.
var COLLAPSE_KEY = 'loom.m.collapsed';
function collapsedMap() { try { var v = JSON.parse(ls(COLLAPSE_KEY) || '{}'); return v && typeof v === 'object' ? v : {}; } catch (e) { return {}; } }
function setCollapsed(k, on) { var m = collapsedMap(); if (on) m[k] = 1; else delete m[k]; ls(COLLAPSE_KEY, JSON.stringify(m)); }
// The pinned Orchestrator card: never sorted into a group. The voice button opens its chat and
// starts conversation mode (the talk code path of the chat screen: window.LoomTalk.open).
function orchCard(o) {
  var live = !!(o.live && o.key);
  var n = o.needs_you || 0;
  var sub = !live ? 'Not running' : n > 0 ? (o.summary || (n + ' waiting on you')) : 'All clear';
  var main = h('button', { class: 'orchmain', 'aria-label': 'Orchestrator, ' + sub, on: { click: function () {
    if (!live) { toast('The orchestrator isn’t running'); return; }
    location.hash = '#s=' + encodeURIComponent(o.key);
  } } },
    h('span', { class: 'orchglyph', 'aria-hidden': 'true', text: '✦' }),
    h('span', { class: 'sbody' },
      h('span', { class: 'sline' }, h('span', { class: 'stopic', text: 'Orchestrator' }), n > 0 && live ? h('span', { class: 'obadge', text: String(n) }) : null),
      h('span', { class: 'stail orchsub', text: sub })));
  var voice = live ? h('button', { class: 'orchvoice', 'aria-label': 'Talk to the orchestrator', title: 'Talk', on: { click: function () {
    if (!window.LoomTalk) { toast('Conversation mode didn’t load'); return; }
    var cur = window.LoomTalk.current && window.LoomTalk.current();
    if (cur && cur.key === o.key) window.LoomTalk.expand();
    else window.LoomTalk.open({ key: o.key, name: 'Orchestrator' });
    location.hash = '#s=' + encodeURIComponent(o.key);
  } } }, icon('talk')) : null;
  return h('div', { class: 'orchcard' + (live ? '' : ' off') }, main, voice);
}

// The chat list, a drawer that slides in from the left over whatever page is showing. Built once
// per app load and kept: the list keeps its scroll, collapsed sections and drag state between opens.
// It repaints from the same 5 s sessions poll the app already runs; while shut it only notes that a
// repaint is due and does it on the next open.
function buildDrawer() {
  var chipDot = h('span', { class: 'dot' }), chipText = h('span', { text: 'Mac · live' });
  var line = h('p', { text: '' });
  var list = h('div', { class: 'list' });
  var ptr = h('div', { class: 'ptr' }, h('span', { class: 'ptrt', text: 'Pull to refresh' }));
  var scroller = h('div', { class: 'scroll noover' }, ptr, list);
  var panel = h('aside', { class: 'dpanel', 'aria-label': 'Chats' },
    h('div', { class: 'dpanel-hd' }, h('span', { class: 'chip' }, chipDot, chipText), line),
    scroller);
  var backdrop = h('div', { class: 'dbackdrop' });
  var el = h('div', { class: 'drawer', 'aria-hidden': 'true' }, backdrop, panel);
  var isOpen = false, dirty = true;
  function setX(px, anim) { panel.style.transition = anim ? '' : 'none'; panel.style.transform = px === null ? '' : 'translateX(' + px + 'px)'; if (px === null) backdrop.style.opacity = ''; else backdrop.style.opacity = String(Math.max(0, 1 + px / panel.offsetWidth)); }
  function open() {
    if (isOpen) return;
    isOpen = true;
    el.classList.add('open'); el.setAttribute('aria-hidden', 'false');
    setX(null, true);
    if (dirty) render();
  }
  function close(instant) {
    if (!isOpen) return;
    isOpen = false;
    if (instant === true || reducedMotion()) el.classList.add('nomo');
    el.classList.remove('open'); el.setAttribute('aria-hidden', 'true');
    setX(null, true);
    if (el.classList.contains('nomo')) setTimeout(function () { el.classList.remove('nomo'); }, 30);
  }
  backdrop.addEventListener('click', function () { close(); });
  // Swipe left to close. Rows of a live chat swipe on their own (Close behind them), so a touch
  // that starts on one is left to that; everywhere else on the panel a leftward drag closes it.
  var X = null;
  panel.addEventListener('touchstart', function (e) {
    X = null;
    if (e.touches.length !== 1 || (e.target.closest && e.target.closest('.swrap'))) return;
    X = { sx: e.touches[0].clientX, sy: e.touches[0].clientY, dx: 0, on: false };
  }, { passive: true });
  panel.addEventListener('touchmove', function (e) {
    if (!X) return;
    var t = e.touches[0], dx = t.clientX - X.sx, dy = t.clientY - X.sy;
    if (!X.on) {
      if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
      if (dx >= 0 || Math.abs(dx) < Math.abs(dy) * 1.5) { X = null; return; }
      X.on = true;
    }
    X.dx = Math.min(0, dx);
    setX(X.dx, false);
  }, { passive: true });
  function swipeEnd() {
    if (!X) return;
    var x = X; X = null;
    if (!x.on) return;
    if (x.dx < -panel.offsetWidth * 0.25) close(); else setX(null, true);
  }
  panel.addEventListener('touchend', swipeEnd, { passive: true });
  panel.addEventListener('touchcancel', function () { if (X && X.on) setX(null, true); X = null; }, { passive: true });

  var last = '', deferred = false, justDragged = 0;
  function render() {
    chipDot.className = 'dot' + (S.live ? '' : ' off');
    chipText.textContent = S.live ? 'Mac · live' : 'Mac · offline';
    var c = S.counts;
    line.textContent = '~ ' + (c.working || 0) + ' working · ● ' + (c.turn || 0) + ' your turn · ‖ ' + (c.waiting || 0) + ' waiting';
    if (!isOpen) { dirty = true; return; } // shut: repaint on the next open
    dirty = false;
    if (D) { deferred = true; return; } // never rebuild the list under a finger
    var shut = collapsedMap();
    var pend = (S.launches || []).filter(function (l) { return !l.key; });
    var orch = (S.raw && S.raw.orchestrator) || null;
    var sig = JSON.stringify([S.live, shut, pend, orch, S.sections.map(function (x) { return [x.key, x.name, x.sessions.map(function (s) { return [s.key, s.group, s.topic, s.tail, s.stage, ago(s.last_active_at)]; })]; })]);
    if (sig === last) return;
    last = sig;
    var keep = scroller.scrollTop;
    SW = null;
    clear(list);
    var any = pend.length > 0;
    if (orch && orch.enabled) list.appendChild(orchCard(orch));
    if (pend.length) {
      var pc = h('div', { class: 'card' });
      pend.forEach(function (l) {
        var bad = l.status === 'failed';
        pc.appendChild(h('div', { class: 'srow prow' + (bad ? ' bad' : ''), 'data-launch': l.id },
          h('span', { class: 'glyph', text: bad ? '!' : '…' }),
          h('span', { class: 'sbody' },
            h('span', { class: 'sline' }, h('span', { class: 'stopic', text: bad ? 'Did not start' : 'Starting…' })),
            h('span', { class: 'smeta' }, h('span', { text: l.project || '' })),
            h('span', { class: 'stail', text: l.prompt || '' }),
            bad && l.lines && l.lines.length ? h('span', { class: 'stail mono', text: l.lines.join('\n') }) : null,
            bad ? h('span', { class: 'ro' },
              h('button', { class: 'btn', text: 'Retry', on: { click: function () { launchAct(l, 'retry'); } } }),
              h('button', { class: 'btn', text: 'Dismiss', on: { click: function () { launchAct(l, 'dismiss'); } } })) : null)));
      });
      list.appendChild(h('section', { class: 'grp' }, h('h2', { class: 'gh', style: 'color:var(--text2)' }, h('span', { text: 'Starting · ' + pend.length })), pc));
    }
    S.sections.forEach(function (g) {
      var items = g.sessions || [];
      if (!items.length && g.kind !== 'group') return;
      if (items.length) any = true;
      var open = !shut[g.key];
      var color = g.key === 'stale' ? 'var(--muted)' : 'var(--text2)';
      var hd = h('h2', { class: 'gh', role: 'button', tabindex: '0', 'aria-expanded': open ? 'true' : 'false', 'data-sec': g.key, style: 'color:' + color, on: { click: function () {
        if (Date.now() - justDragged < 600) return;
        setCollapsed(g.key, open); render();
      } } }, h('span', { class: 'caret', 'aria-hidden': 'true', text: open ? '▾' : '▸' }), h('span', { text: g.name + ' · ' + items.length }));
      var sec = h('section', { class: 'grp' + (g.kind === 'group' ? ' ugrp' : '') + (open ? '' : ' shut'), 'data-gid': g.kind === 'group' ? String(g.group_id) : null }, hd);
      if (open) {
        var card = h('div', { class: 'card' });
        if (!items.length) card.appendChild(h('div', { class: 'gempty', text: 'Empty. Hold a chat and drag it here.' }));
        items.forEach(function (s) {
          var rowEl = h('button', { class: 'srow' + (s.depth ? ' kid d' + s.depth : ''), 'data-key': s.key, on: { click: function () {
            if (Date.now() - justDragged < 600) return;
            if (SW) { swipeShut(); return; } // a tap with a row swiped open only closes the swipe
            close();
            location.hash = '#s=' + encodeURIComponent(s.key);
          } } },
            glyphEl(s),
            h('span', { class: 'sbody' },
              h('span', { class: 'sline' }, isUnread(s) ? h('span', { class: 'udot', role: 'img', 'aria-label': 'Unread' }) : null, h('span', { class: 'stopic', text: s.topic || s.name || s.key }), s.kids ? kidChip(s) : null, h('span', { class: 'sage', text: ago(s.last_active_at) })),
              h('span', { class: 'smeta' }, s.persona ? h('span', { class: 'pill apill' }, faceEl(s.persona.avatar_svg, 'fsm'), h('span', { class: 'aname', text: s.persona.name })) : h('span', { class: 'pill', text: s.name || '' }), h('span', { text: s.project || '' })),
              s.tail ? h('span', { class: 'stail' }, h('span', { class: 'pfx', text: statusInfo(s.group).prefix }), ' ' + s.tail) : null));
          // Swipe left on a live chat (one with a pane) shows a Close button behind it.
          card.appendChild(s.pane ? h('div', { class: 'swrap' }, h('button', { class: 'swx', 'aria-label': 'Close chat', tabindex: '-1', on: { click: function () { swipeClose(s); } } }, '✕'), rowEl) : rowEl);
        });
        sec.appendChild(card);
      }
      list.appendChild(sec);
    });
    if (!any) list.appendChild(h('div', { class: 'empty', text: S.live ? 'No live sessions on your Mac right now.' : 'Can’t reach Loom on your Mac. Check that it is running and that Phone access is on.' }));
    scroller.scrollTop = keep;
  }

  // ---- drag and drop (touch). A press held 350 ms without moving lifts a chat row or a group
  // header; any move before that is an ordinary scroll. A lifted chat drops onto a section (a
  // user group moves it in, a status section takes it out of its group); a lifted group drops
  // above or below another group. Lifted and let go without moving: the Move to group sheet.
  // ---- swipe left to close (iOS Mail style). A horizontal move before the long-press fires is a
  // swipe (it cancels the drag); a vertical one is the list scrolling. One row open at a time;
  // a tap elsewhere, a scroll or a swipe back right shuts it.
  var SW = null, SWIPE_W = 76;
  function swipeSet(row, x, animate) { row.style.transition = animate ? 'transform .18s ease-out' : 'none'; row.style.transform = x ? 'translateX(' + x + 'px)' : ''; }
  function swipeShut() { if (SW) { swipeSet(SW.row, 0, true); SW = null; } }
  function swipeClose(s) {
    var nm = s.name || 'chat';
    SW = null;
    CLOSING[s.key] = Date.now() + 15000;
    redraw();
    api('/m/api/close', { body: { key: s.key } }).then(function (x) {
      if (x.ok) { toast('Closed ' + nm); loadSessions(); setTimeout(loadSessions, 1500); return; }
      delete CLOSING[s.key]; redraw();
      if (x.status === 409) { toast('That session isn’t live anymore'); loadSessions(); }
      else if (x.status === 403) toast('That pane isn’t running Claude or Codex');
      else toast(errText(x, 'Could not close the chat'));
    });
  }
  scroller.addEventListener('scroll', function () { if (SW && !D) swipeShut(); }, { passive: true });
  var D = null, HOLD = 350, SLOP = 8, pulling = false;
  function gidOf(el) { var sec = el && el.closest ? el.closest('.grp') : null; return sec ? dropGroupOf(sec.getAttribute('data-gid')) : 0; }
  function unmark() { Array.prototype.forEach.call(list.querySelectorAll('.dropin,.dropbefore,.dropafter'), function (x) { x.classList.remove('dropin', 'dropbefore', 'dropafter'); }); }
  function endDrag() {
    if (!D) return;
    clearTimeout(D.timer);
    if (D.raf) cancelAnimationFrame(D.raf);
    if (D.ghost) D.ghost.remove();
    if (D.dim) D.dim.classList.remove('dsrc');
    unmark();
    ROOT.classList.remove('dragging');
    D = null;
    if (deferred) { deferred = false; render(); }
  }
  function lift() {
    if (!D || !D.src.isConnected) { endDrag(); return; }
    D.lifted = true; D.lx = D.x; D.ly = D.y;
    try { if (navigator.vibrate) navigator.vibrate(12); } catch (e) {}
    var r = D.src.getBoundingClientRect();
    D.off = D.y - r.top;
    D.ghost = D.src.cloneNode(true);
    D.ghost.className += ' dghost';
    D.ghost.style.width = r.width + 'px';
    D.ghost.style.left = r.left + 'px';
    D.ghost.style.top = r.top + 'px';
    document.body.appendChild(D.ghost);
    D.dim.classList.add('dsrc');
    ROOT.classList.add('dragging');
    D.raf = requestAnimationFrame(autoScroll);
  }
  function autoScroll() {
    if (!D || !D.lifted) return;
    var r = scroller.getBoundingClientRect();
    var v = D.moved ? dndScrollSpeed(r.top, r.bottom, D.y) : 0;
    if (v) { var before = scroller.scrollTop; scroller.scrollTop += v; if (scroller.scrollTop !== before) hit(); }
    D.raf = requestAnimationFrame(autoScroll);
  }
  function hit() {
    unmark();
    D.target = null;
    var el = document.elementFromPoint(D.x, D.y);
    var sec = el && el.closest ? el.closest('.grp') : null;
    if (!sec || !list.contains(sec)) return;
    var gid = dropGroupOf(sec.getAttribute('data-gid'));
    if (D.kind === 'chat') {
      if (gid === D.gid) return;
      D.target = { gid: gid };
      sec.classList.add('dropin');
    } else {
      if (!gid || gid === D.gid) return;
      var r = sec.getBoundingClientRect();
      var after = D.y > r.top + r.height / 2;
      D.target = { gid: gid, after: after };
      sec.classList.add(after ? 'dropafter' : 'dropbefore');
    }
  }
  list.addEventListener('touchstart', function (e) {
    if (D) endDrag();
    if (e.touches.length !== 1) return;
    var t = e.touches[0];
    if (e.target.closest && e.target.closest('.swx')) return; // the Close button takes its own tap
    var row = e.target.closest ? e.target.closest('.srow') : null;
    if (SW && SW.row !== row) swipeShut();
    var hd = !row && e.target.closest ? e.target.closest('.gh') : null;
    if (row) D = { kind: 'chat', key: row.getAttribute('data-key'), gid: gidOf(row), src: row, dim: row };
    else if (hd && dropGroupOf(hd.parentNode.getAttribute('data-gid'))) D = { kind: 'group', gid: dropGroupOf(hd.parentNode.getAttribute('data-gid')), src: hd, dim: hd.parentNode };
    else return;
    D.sx = D.x = t.clientX; D.sy = D.y = t.clientY;
    D.timer = setTimeout(lift, HOLD);
  }, { passive: true });
  list.addEventListener('touchmove', function (e) {
    if (!D) return;
    var t = e.touches[0];
    D.x = t.clientX; D.y = t.clientY;
    if (!D.lifted) {
      var dx = D.x - D.sx, dy = D.y - D.sy;
      // Lock the axis on the first move past SLOP: sideways on a swipeable row is a swipe.
      if (!D.axis && (Math.abs(dx) > SLOP || Math.abs(dy) > SLOP)) D.axis = D.kind === 'chat' && D.src.parentNode.classList.contains('swrap') && Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
      if (D.axis === 'x') {
        clearTimeout(D.timer);
        e.preventDefault();
        var base = SW && SW.row === D.src ? -SWIPE_W : 0;
        D.tx = Math.max(-SWIPE_W - 24, Math.min(0, base + dx));
        swipeSet(D.src, D.tx, false);
        return;
      }
      if (D.axis) endDrag();
      return;
    }
    e.preventDefault();
    if (!D.moved && (Math.abs(D.x - D.lx) > SLOP || Math.abs(D.y - D.ly) > SLOP)) D.moved = true;
    D.ghost.style.top = (D.y - D.off) + 'px';
    hit();
  }, { passive: false });
  list.addEventListener('touchend', function (e) {
    if (!D) return;
    if (D.axis === 'x') {
      e.preventDefault();
      justDragged = Date.now();
      var sw = D;
      endDrag();
      if (sw.tx < -SWIPE_W / 2) { swipeSet(sw.src, -SWIPE_W, true); SW = { row: sw.src }; }
      else { swipeSet(sw.src, 0, true); if (SW && SW.row === sw.src) SW = null; }
      return;
    }
    if (!D.lifted) { endDrag(); return; }
    e.preventDefault();
    justDragged = Date.now();
    var d = D;
    endDrag();
    if (d.kind === 'chat') {
      if (!d.moved) moveSheet(d.key, d.gid);
      else if (d.target) moveChat(d.key, d.target.gid, d.gid);
    } else if (d.moved && d.target) reorderGroup(d.gid, d.target.gid, d.target.after);
  }, { passive: false });
  list.addEventListener('touchcancel', function () { if (D && D.axis === 'x') { swipeSet(D.src, SW && SW.row === D.src ? -SWIPE_W : 0, true); } if (D && D.lifted) justDragged = Date.now(); endDrag(); });

  // Pull to refresh: a long pull-down from the very top reloads the app (hardReload). The pull is
  // its own tracker beside D: it starts only with the list at the top, locks to a downward drag,
  // and stands down the moment D is a swipe or a lifted drag, so neither of those can arm it.
  var P = null;
  function ptrSet(dist, txt, anim) {
    ptr.style.transition = anim ? 'height .2s ease' : 'none';
    ptr.style.height = dist + 'px';
    ptr.classList.toggle('on', dist > 0);
    if (txt) ptr.firstChild.textContent = txt;
  }
  scroller.addEventListener('touchstart', function (e) {
    P = null;
    if (e.touches.length !== 1 || scroller.scrollTop > 0 || pulling) return;
    P = { sx: e.touches[0].clientX, sy: e.touches[0].clientY, dy: 0, on: false };
  }, { passive: true });
  scroller.addEventListener('touchmove', function (e) {
    if (!P) return;
    if ((D && (D.lifted || D.axis === 'x')) || scroller.scrollTop > 0) { if (P.on) ptrSet(0, 'Pull to refresh', true); P = null; return; }
    var t = e.touches[0], dx = t.clientX - P.sx, dy = t.clientY - P.sy;
    if (!P.on) {
      if (Math.abs(dx) <= SLOP && Math.abs(dy) <= SLOP) return;
      if (dy <= 0 || Math.abs(dx) > Math.abs(dy)) { P = null; return; }
      P.on = true;
      if (D) endDrag(); // a held row must not lift under a pull
      swipeShut();
    }
    P.dy = dy;
    e.preventDefault();
    ptrSet(pullDist(dy, 0), pullArmed(dy, 0) ? 'Release to reload app' : 'Pull to refresh');
  }, { passive: false });
  function pullEnd() {
    if (!P) return;
    var p = P; P = null;
    if (!p.on) return;
    justDragged = Date.now();
    if (pullArmed(p.dy, 0)) { pulling = true; ptrSet(48, 'Reloading…', true); hardReload(); }
    else ptrSet(0, 'Pull to refresh', true);
  }
  scroller.addEventListener('touchend', pullEnd, { passive: true });
  scroller.addEventListener('touchcancel', function () { if (P && P.on) ptrSet(0, 'Pull to refresh', true); P = null; }, { passive: true });
  list.addEventListener('contextmenu', function (e) { if (D) e.preventDefault(); });

  render();
  return { el: el, render: render, open: open, close: close, toggle: function () { if (isOpen) close(); else open(); }, isOpen: function () { return isOpen; } };
}

// The Chat tab with nothing to open: a light empty state, and the drawer to pick from.
var homeWait = false;
function chatKnown(key) {
  if (!key) return false;
  var o = S.raw && S.raw.orchestrator;
  return !!sessionByKey(key) || !!(o && o.key === key);
}
function chatHomeScreen() {
  homeWait = false;
  setFloat({ label: '' });
  var last = ls(LAST_CHAT);
  if (!S.tried) {
    homeWait = true; // the first sessions answer tells whether the last chat is still there
    screenEl.appendChild(h('div', { class: 'empty chome' }, loadingRow('Loading…')));
    return {};
  }
  if (chatKnown(last)) { location.replace('#s=' + encodeURIComponent(last)); return {}; }
  if (last) ls(LAST_CHAT, null);
  screenEl.appendChild(h('div', { class: 'chome' },
    h('div', { class: 'cht', text: 'Pick a chat' }),
    h('div', { class: 'muted', text: S.live ? 'Choose one from your list, or start a new one.' : 'Can’t reach Loom on your Mac. Check that it is running and that Phone access is on.' }),
    h('button', { class: 'btn big', style: 'flex:none;max-width:240px', text: 'Open chats', on: { click: function () { drawer.open(); } } })));
  if (!reducedMotion()) setTimeout(function () { if (curScreen && curScreen.home) drawer.open(); }, 60); else drawer.open();
  return { home: true };
}

// ---- session detail --------------------------------------------------------------
var drafts = {};
// Is voice set up on the Mac (whisper)? Asked once per app load; a failed ask is retried next time.
var voiceAsk = null;
function voiceReady() {
  if (!voiceAsk) voiceAsk = api('/m/api/voice/status').then(function (r) { var ok = !!(r.ok && r.json && r.json.ready); if (!ok) voiceAsk = null; return ok; });
  return voiceAsk;
}
function detailScreen(r) {
  var key = r.key, sess = sessionByKey(key) || { key: key, name: '', topic: '', project: '', stage: 'implementation', group: 'working', drafts: 0 };
  var moreBtn = h('button', { class: 'iconbtn more', 'aria-label': 'More', 'aria-haspopup': 'dialog', text: '⋯' });
  // Conversation mode (src/mobile/voiceapp.ts): this tap also unlocks audio playback on iOS.
  var talkBtn = h('button', { class: 'iconbtn talkbtn', 'aria-label': 'Talk (conversation mode)', title: 'Talk' }, icon('talk'));
  var msgsEl = h('div', { class: 'msgs' }), optEl = h('div', { class: 'optmsgs' }), liveEl = h('div', { class: 'mlive', 'aria-live': 'polite' });
  var earlierEl = h('button', { class: 'm-earlier', style: 'display:none' });
  var emptyEl = h('div', { class: 'empty', text: 'No messages yet.', style: 'display:none' });
  var pillEl = h('button', { class: 'newpill', style: 'display:none', text: '↓ New messages' });
  var scroller = h('div', { class: 'scroll noover padtop' }, h('div', { class: 'msgs-top' }, earlierEl), msgsEl, emptyEl, optEl, liveEl, h('div', { class: 'pillwrap' }, pillEl));
  var ta = h('textarea', { class: 'tinput', rows: '1', placeholder: 'Reply', enterkeyhint: 'enter', 'aria-label': 'Reply' });
  var sendBtn = h('button', { class: 'sendbtn', 'aria-label': 'Send reply' }, icon('send'));
  var stopBtn = h('button', { class: 'stopbtn', 'aria-label': 'Interrupt (sends Esc)', title: 'Interrupt (Esc)' }, icon('stop'));
  var quick = h('div', { class: 'quick' });
  var attachBtn = h('button', { class: 'attachbtn', 'aria-label': 'Attach photos', title: 'Attach photos' }, icon('plus'));
  // Dictation: tap to record, tap again to stop; the words land in the box without the keyboard.
  var micBtn = h('button', { class: 'micbtn', 'aria-label': 'Dictate', title: 'Dictate', style: 'display:none' }, icon('mic'));
  var fileIn = h('input', { type: 'file', accept: 'image/*', multiple: 'multiple', class: 'filein', 'aria-hidden': 'true', tabindex: '-1' });
  var thumbs = h('div', { class: 'thumbs' });
  // The reply box: the text on top with the full width, the buttons in a row under it (attach at the left).
  var crow = h('div', { class: 'crow' }, h('div', { class: 'tbox' }, ta), h('div', { class: 'cacts' }, attachBtn, h('span', { class: 'cgap' }), micBtn, stopBtn, sendBtn), fileIn);
  var composer = h('div', { class: 'composer' }, quick, thumbs, crow);
  var pending = [];
  var canReply = true, lastSig = '', busy = false, alive = true, archived = key.indexOf('archive:') === 0;
  // A chat opened from search (archived) has ended on the Mac: a reply resumes it there, and this
  // screen moves to the live chat as soon as the Mac reports one (live_key). resumeBy: when to stop waiting.
  var resumeBy = 0;
  // The live row: while the chat works (or for a minute after a reply, before the board catches
  // up) the server sends Claude Code's spinner line, and this screen polls every 1.5 s, else 3 s.
  var sentAt = 0, liveOn = false, lastLoad = 0, lastTool = '', openThinking = {};
  // Replies sent from here, shown at once as dimmed bubbles until the transcript has them (or 20 s).
  // base: how many user messages the transcript had at send time, so an older identical line can't match.
  var sentQ = [], lastMsgs = [];
  // Scrolling (rules in src/mobile/scrollfollow.ts): follow the bottom only until the reader scrolls
  // away; never move scrollTop while a finger is down or the list is still coasting; a poll only
  // rebuilds the messages that changed. A repaint that arrives mid-scroll waits for the list to go idle.
  var follow = true, touching = false, lastScrollAt = 0, wantTop = null, idleTimer = 0, pendingMsgs = null;
  var rendered = [], renderedStart = 0, painted = false;
  // History paging: a poll returns the last 100 messages (histStart = the first one's index in the
  // whole chat). Once the reader scrolls up or loads earlier, fromIdx pins the window's start, and
  // every poll asks for everything from there, so older pages stay put while new messages arrive.
  var histStart = 0, fromIdx = null, paging = false;
  function busyNow() { return scrollBusy(touching, lastScrollAt, Date.now()); }
  function setTop(v) { wantTop = Math.max(0, Math.min(v, scroller.scrollHeight - scroller.clientHeight)); scroller.scrollTop = wantTop; }
  function toBottom() { setTop(scroller.scrollHeight); }
  function toBottomIfFollowing() { if (!follow) return; if (busyNow()) scheduleIdle(); else toBottom(); }
  function scheduleIdle() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(function () {
      if (!alive) return;
      if (busyNow()) { scheduleIdle(); return; }
      if (pendingMsgs) { var m = pendingMsgs; pendingMsgs = null; paintMsgs(m); }
      else if (follow) toBottom();
    }, FOLLOW_IDLE_MS + 30);
  }
  function showPill(on) { pillEl.style.display = on ? '' : 'none'; }
  pillEl.addEventListener('click', function () { follow = true; showPill(false); toBottom(); });
  function loadEarlier() {
    if (paging || histStart <= 0) return;
    paging = true;
    fromIdx = Math.max(0, histStart - 100);
    paintEarlier();
    load().then(function () { paging = false; paintEarlier(); }, function () { paging = false; paintEarlier(); });
  }
  earlierEl.addEventListener('click', loadEarlier);
  function paintEarlier() {
    earlierEl.style.display = histStart > 0 ? '' : 'none';
    clear(earlierEl);
    if (paging) earlierEl.appendChild(loadingRow('Loading…')); else earlierEl.textContent = 'Load earlier messages';
  }
  scroller.addEventListener('scroll', function () {
    lastScrollAt = Date.now();
    if (ownScroll(wantTop, scroller.scrollTop)) { wantTop = null; return; }
    wantTop = null;
    follow = followAfterScroll(scroller.scrollHeight, scroller.scrollTop, scroller.clientHeight);
    if (follow) showPill(false);
    else if (fromIdx === null) fromIdx = histStart; // reading back: the window stops sliding under the reader
    if (scroller.scrollTop < 80 && histStart > 0) loadEarlier();
    scheduleIdle();
  }, { passive: true });
  scroller.addEventListener('touchstart', function () { touching = true; }, { passive: true });
  // Closing the keyboard: a tap or a drag on the transcript drops focus from the reply box (the
  // draft stays), the way iOS chat apps dismiss it. Return in the box is a newline; Send sends.
  var kbY = null;
  scroller.addEventListener('touchstart', function (e) { kbY = document.activeElement === ta && e.touches[0] ? e.touches[0].clientY : null; }, { passive: true });
  scroller.addEventListener('touchmove', function (e) { if (kbY !== null && e.touches[0] && Math.abs(e.touches[0].clientY - kbY) > 12) { kbY = null; ta.blur(); } }, { passive: true });
  scroller.addEventListener('touchend', function () { if (kbY !== null) { kbY = null; ta.blur(); } }, { passive: true });
  // Hold an agent message for a second and a half to hear it (voiceapp.ts readAloud). Nothing plays
  // on a shorter hold. The Mac starts making the first part of the voice almost at once (RD_PREP),
  // so it is ready when the hold completes; after a moment the message starts filling with colour
  // from the left (CSS .holding.fill, 1.2 s, which must equal RD_HOLD - RD_SHOW). A tick is felt as
  // the fill starts and again as it completes, and the tint stays on while the message is read.
  // Lifting or moving the finger first cancels.
  var rd = null, RD_PREP = 120, RD_SHOW = 300, RD_HOLD = 1500;
  // A short tick: vibration where the browser has it; on iOS, which has none, flipping a hidden
  // switch control gives the system's own tick.
  function tick() {
    try {
      if (navigator.vibrate) { navigator.vibrate(10); return; }
      var l = document.createElement('label'), i = document.createElement('input');
      i.type = 'checkbox'; i.setAttribute('switch', ''); l.style.cssText = 'position:fixed;left:-99px;top:0;opacity:0;pointer-events:none';
      l.appendChild(i); document.body.appendChild(l); l.click(); l.remove();
    } catch (e) {}
  }
  function rdCancel() { if (rd) { clearTimeout(rd.timer); clearTimeout(rd.prep); rd.el.classList.remove('holding', 'fill'); rd = null; } }
  scroller.addEventListener('touchstart', function (e) {
    rdCancel();
    var el = e.touches.length === 1 && e.target && e.target.closest ? e.target.closest('.m-asst') : null;
    if (!el || !el._text || !window.LoomTalk || !window.LoomTalk.read) return;
    var d = rd = { el: el, x: e.touches[0].clientX, y: e.touches[0].clientY, armed: false, timer: 0, prep: 0 };
    d.prep = setTimeout(function () { if (rd === d) window.LoomTalk.prepare(el._text); }, RD_PREP);
    d.timer = setTimeout(function () {
      if (rd !== d) return;
      el.classList.add('holding');
      requestAnimationFrame(function () { requestAnimationFrame(function () { if (rd === d) el.classList.add('fill'); }); });
      tick();
      d.timer = setTimeout(function () {
        if (rd !== d) return;
        d.armed = true;
        window.LoomTalk.read(el._text, el);
        el.classList.remove('holding', 'fill');
        tick();
      }, RD_HOLD - RD_SHOW);
    }, RD_SHOW);
  }, { passive: true });
  scroller.addEventListener('touchmove', function (e) { if (rd && !rd.armed && e.touches[0] && Math.abs(e.touches[0].clientX - rd.x) + Math.abs(e.touches[0].clientY - rd.y) > 10) rdCancel(); }, { passive: true });
  scroller.addEventListener('touchend', function () { if (rd && rd.armed) window.LoomTalk.unlock(); rdCancel(); }, { passive: true });
  scroller.addEventListener('touchcancel', rdCancel, { passive: true });
  scroller.addEventListener('contextmenu', function (e) { if (e.target && e.target.closest && e.target.closest('.m-asst')) e.preventDefault(); });
  function touchEnd() { touching = false; lastScrollAt = Date.now(); scheduleIdle(); }
  scroller.addEventListener('touchend', touchEnd, { passive: true });
  scroller.addEventListener('touchcancel', touchEnd, { passive: true });

  ta.value = drafts[key] || '';
  // Empty, the box is one line (attach, text, buttons); with text in it the text takes the top and
  // the buttons the row under it. The class goes on first: it changes the width. Focus alone never
  // changes the layout: moving the box as the keyboard opens left it hidden behind the keyboard on iOS.
  function grow() { crow.classList.toggle('one', !ta.value); ta.style.height = 'auto'; ta.style.height = Math.min(140, ta.scrollHeight) + 'px'; }
  ta.addEventListener('input', function () { drafts[key] = ta.value; grow(); paintQuick(); });

  // Photos: downscaled in the browser (2048 px long edge, JPEG), uploaded as soon as they are picked,
  // and sent with the reply as ids. A gif goes up as it is.
  function paintThumbs() {
    clear(thumbs);
    pending.forEach(function (p) {
      var rm = h('button', { class: 'thumbx', 'aria-label': 'Remove photo', on: { click: function () {
        pending = pending.filter(function (q) { return q !== p; }); URL.revokeObjectURL(p.url); paintThumbs();
      } } }, '×');
      thumbs.appendChild(h('div', { class: 'thumb' + (p.err ? ' bad' : p.id ? '' : ' up') }, h('img', { src: p.url, alt: '' }), rm));
    });
  }
  function addFiles(files) {
    Array.prototype.forEach.call(files || [], function (f) {
      if (!/^image\//.test(f.type) || pending.length >= 10) return;
      var p = { url: URL.createObjectURL(f), id: '', err: false };
      pending.push(p); paintThumbs();
      shrink(f).then(function (blob) {
        return fetch('/m/api/image', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': blob.type || 'application/octet-stream' }, body: blob });
      }).then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { return { ok: r.ok, json: j }; }); })
        .catch(function () { return { ok: false, json: {} }; })
        .then(function (x) {
          if (x.ok && x.json.id) p.id = x.json.id; else { p.err = true; toast(errText({ json: x.json }, 'Could not upload photo')); }
          paintThumbs();
        });
    });
  }
  attachBtn.addEventListener('click', function () { fileIn.click(); });
  fileIn.addEventListener('change', function () { addFiles(fileIn.files); fileIn.value = ''; });
  ta.addEventListener('paste', function (e) {
    var fs = pastedImages(e);
    if (fs.length) { e.preventDefault(); addFiles(fs); }
  });

  // The floating row names the chat in one small line with a status dot; the rest (stage, status,
  // pane, project) is in the More sheet. Everything here is built from sess at the moment it is shown.
  function statusText() {
    var age = ago(sess.last_active_at), g = sess.group, at = age ? ' · ' + age : '';
    return g === 'working' ? '~ working' : g === 'waiting' ? '‖ waiting on others' + at : g === 'turn' ? '● your turn' + at : g === 'saved' ? '○ saved for later' + at : '○ idle' + at;
  }
  var top = null;
  function paintHead() {
    var name = sess.topic || sess.name || 'Session';
    if (top && top.text.textContent !== name) top.text.textContent = name;
    if (top && top.dot) top.dot.style.background = statusInfo(sess.group).color;
    ta.placeholder = 'Reply to ' + (sess.name || 'session');
  }
  // Polls repaint the head, quick replies, sending bubbles and live row every 1.5-3 s. Rebuilding
  // DOM that didn't change under a finger makes iOS drop or misroute the scroll gesture (the chat
  // "won't scroll up until tapped"), so each of these skips when its content is the same.
  // The three quick replies are written for the chat's last reply (the Mac asks Haiku, once per
  // reply): the stock three show until they arrive, and whenever there are none.
  var sug = { forKey: '', replies: null };
  function askQuick(lastKey, waiting) {
    if (!waiting) { if (sug.replies) { sug.replies = null; sug.forKey = ''; paintQuick(); } return; }
    if (sug.forKey === lastKey) return;
    sug.forKey = lastKey; sug.replies = null; paintQuick();
    api('/m/api/suggest?key=' + encodeURIComponent(key)).then(function (x) {
      if (!alive || sug.forKey !== lastKey || !x.ok || !x.json || !Array.isArray(x.json.replies) || x.json.replies.length !== 3) return;
      sug.replies = x.json.replies; paintQuick();
    }).catch(function () {});
  }
  function unchanged(el, sig) { if (el._sig === sig) return true; el._sig = sig; return false; }
  function paintQuick() {
    // Gone while there is text in the box: they are for answering in one tap, not alongside typing.
    quick.style.display = ta.value || archived ? 'none' : '';
    var list = sug.replies || ['Yes, go ahead', 'Keep going', 'What’s left?'];
    if (unchanged(quick, String(canReply) + '\u0001' + list.join('\u0001'))) return;
    clear(quick);
    list.forEach(function (q) {
      quick.appendChild(h('button', { class: 'qbtn', text: q, disabled: !canReply, on: { click: function () { send(q); } } }));
    });
  }
  function msgKey(m) { return m.role + '\u0001' + (m.src ? m.src.kind + ':' + m.src.label : '') + '\u0001' + m.text; }
  function msgEl(m) {
    if (m.role === 'user' && m.src) return h('div', { class: 'm-agent k-' + m.src.kind + (m.src.kind === 'agent' ? ' md' : '') }, h('div', { class: 'm-from', text: m.src.kind === 'agent' ? 'from ' + m.src.label : m.src.label }), m.src.kind === 'agent' ? mdView(m.text) : agentize(m.text));
    if (m.role === 'user') {
      // A message sent from this app carries a leading [mobile] for the agent; here it is a small tag.
      var tagged = /^\[mobile\](\s+\[voice\])?(\s+|$)/.exec(m.text);
      return h('div', { class: 'm-user' }, tagged ? h('span', { class: 'mtag', text: tagged[1] ? 'voice' : 'mobile' }) : null, agentize(tagged ? m.text.slice(tagged[0].length) : m.text));
    }
    if (m.role === 'thinking') return thinkingRow(m.text);
    if (m.role === 'event') return h('div', { class: 'm-event', role: 'separator' }, h('span', { text: m.text }));
    if (m.role === 'tool') return h('div', { class: 'm-tool' }, h('span', { 'aria-hidden': 'true', text: '▸' }), h('span', { text: m.text }));
    var a = h('div', { class: 'm-asst md' }, mdView(m.text));
    a._text = m.text; // what a hold reads aloud
    return a;
  }
  function paintMsgs(msgs) {
    var keys = msgs.map(msgKey);
    lastTool = '';
    for (var i = msgs.length - 1; i >= 0 && msgs[i].role !== 'user'; i--) if (msgs[i].role === 'tool') { lastTool = msgs[i].text; break; }
    // Already the transcript's last line: the live row doesn't repeat it.
    if (msgs.length && msgs[msgs.length - 1].role === 'tool') lastTool = '';
    paintEarlier();
    if (painted && histStart === renderedStart && firstChange(rendered, keys) < 0) { pendingMsgs = null; return; }
    if (painted && busyNow()) { pendingMsgs = msgs; scheduleIdle(); return; }
    pendingMsgs = null;
    var first = !painted, top0 = scroller.scrollTop;
    // Older messages put above (Load earlier), the window slid (a full rebuild), or the same start.
    var shift = painted && histStart <= renderedStart ? renderedStart - histStart : -1;
    var appended = false;
    if (shift < 0) {
      clear(msgsEl);
      msgs.forEach(function (m) { msgsEl.appendChild(msgEl(m)); });
    } else {
      var tailKeys = keys.slice(shift), fc = firstChange(rendered, tailKeys);
      if (fc >= 0) {
        while (msgsEl.children.length > fc) msgsEl.removeChild(msgsEl.lastChild);
        for (var j = fc; j < tailKeys.length; j++) msgsEl.appendChild(msgEl(msgs[shift + j]));
        appended = tailKeys.length > rendered.length || fc < rendered.length;
      }
      if (shift > 0) {
        var h0 = scroller.scrollHeight, frag = document.createDocumentFragment();
        for (var k = 0; k < shift; k++) frag.appendChild(msgEl(msgs[k]));
        msgsEl.insertBefore(frag, msgsEl.firstChild);
        var grew = scroller.scrollHeight - h0;
      }
    }
    rendered = keys; renderedStart = histStart; painted = true;
    emptyEl.style.display = msgs.length ? 'none' : '';
    var act = afterPaint(first, follow, shift > 0);
    if (act === 'anchor') setTop(top0 + grew);
    else if (act === 'bottom') toBottom();
    else if (appended) showPill(true);
  }
  // A thinking block: one muted line, tap to read it all. Open ones stay open across repaints.
  function thinkingRow(text) {
    var short = text.replace(/\s+/g, ' ');
    if (short.length > 80) short = short.slice(0, 80) + '…';
    var row = h('button', { class: 'm-think' + (openThinking[text] ? ' open' : ''), 'aria-expanded': openThinking[text] ? 'true' : 'false' });
    function fill() { row.textContent = openThinking[text] ? 'Thinking: ' + text : 'Thinking: ' + short; }
    row.addEventListener('click', function () { openThinking[text] = !openThinking[text]; row.classList.toggle('open', !!openThinking[text]); row.setAttribute('aria-expanded', openThinking[text] ? 'true' : 'false'); fill(); });
    fill();
    return row;
  }
  function flatText(t) { return String(t || '').replace(/\s+/g, ' ').trim(); }
  function usersOf(msgs) { return msgs.filter(function (m) { return m.role === 'user'; }).map(function (m) { return flatText(m.text); }); }
  // Photo paths (or Claude Code's [Image #n]) are prefixed to the typed text, so the typed part ends it.
  function sameReply(u, t) { return t ? u === t || (u.length > t.length && u.slice(-t.length) === t && u.charAt(u.length - t.length - 1) === ' ') : true; }
  function dropSent(q) { q.urls.forEach(function (u) { URL.revokeObjectURL(u); }); }
  function reconcile(msgs) {
    var users = usersOf(msgs), now = Date.now();
    sentQ = sentQ.filter(function (q) {
      var fresh = users.length > q.base ? users.slice(q.base) : users.slice(-3);
      var done = now - q.at > 20000 || (q.sent && fresh.some(function (u) { return sameReply(u, q.text); }));
      if (done) dropSent(q);
      return !done;
    });
  }
  function paintOpt() {
    if (unchanged(optEl, JSON.stringify(sentQ.map(function (q) { return [q.shown, q.urls]; })))) return;
    clear(optEl);
    optEl.style.display = sentQ.length ? '' : 'none';
    sentQ.forEach(function (q) {
      var b = h('div', { class: 'm-user sending', 'aria-label': 'Sending' });
      if (q.urls.length) b.appendChild(h('div', { class: 'optthumbs' }, q.urls.map(function (u) { return h('img', { src: u, alt: '' }); })));
      if (q.shown) b.appendChild(h('div', {}, /^[\/!]/.test(q.shown) ? null : h('span', { class: 'mtag', text: 'mobile' }), q.shown)); // slash commands and ! lines go untagged
      optEl.appendChild(b);
    });
    toBottomIfFollowing();
  }
  // The live row's nodes are built once and only their text changes, so the spinner line ticking
  // every poll doesn't add or remove nodes under a scrolling finger.
  var liveText = h('span', { text: '' }), liveTool = h('span', { text: '' });
  var liveB = h('div', { class: 'mlive-b' }, h('span', { 'aria-hidden': 'true', text: '▸' }), liveTool);
  liveEl.appendChild(h('div', { class: 'mlive-a' }, h('span', { class: 'mlive-dot', 'aria-hidden': 'true' }), liveText));
  liveEl.appendChild(liveB);
  function paintLive(ls) {
    var on = !!(ls && ls.text) || sess.group === 'working';
    liveOn = on || Date.now() - sentAt < 60000;
    var text = on ? (ls && ls.text ? ls.text : 'Working…') : '', tool = on ? lastTool : '';
    if (unchanged(liveEl, on + '\u0001' + text + '\u0001' + tool)) return;
    liveEl.style.display = on ? '' : 'none';
    if (liveText.textContent !== text) liveText.textContent = text;
    if (liveTool.textContent !== tool) liveTool.textContent = tool;
    liveB.style.display = tool ? '' : 'none';
    toBottomIfFollowing();
  }
  function paintEnabled() {
    talkBtn.disabled = !canReply; ta.disabled = !canReply; attachBtn.disabled = !canReply; micBtn.disabled = !canReply; sendBtn.disabled = !canReply; stopBtn.disabled = !canReply;
    ta.placeholder = archived ? (resumeBy ? 'Resuming on your Mac…' : canReply ? 'Reply to resume this chat on your Mac' : 'This chat can’t be resumed') : canReply ? 'Reply' : 'This session isn’t live on your Mac';
    paintQuick();
  }
  function load() {
    lastLoad = Date.now();
    var live = (Date.now() - sentAt < 60000 ? '&live=1' : '') + (fromIdx !== null ? '&from=' + fromIdx : '');
    return api('/m/api/session?key=' + encodeURIComponent(key) + live).then(function (x) {
      if (!alive) return;
      if (x.status === 404) { toast0(archived ? 'That chat is gone' : 'That session has ended'); if (ls(LAST_CHAT) === key) ls(LAST_CHAT, null); location.hash = archived ? '#search' : '#sessions'; return; }
      if (!x.ok) return;
      if (x.json.session) { sess = x.json.session; markSeen(key, sess.last_active_at); }
      // Live on the Mac after all (still running, or just resumed from here): open that chat in this one's place.
      if (x.json.archived && x.json.live_key) { location.replace('#s=' + encodeURIComponent(x.json.live_key)); return; }
      canReply = x.json.can_reply !== false;
      if (x.json.archived) {
        archived = true; moreBtn.style.display = 'none'; talkBtn.style.display = 'none'; stopBtn.style.display = 'none';
        canReply = x.json.can_resume === true && !resumeBy;
        if (x.json.can_resume !== true) composer.style.display = 'none';
        if (resumeBy && Date.now() > resumeBy) { resumeBy = 0; liveOn = false; canReply = x.json.can_resume === true; toast('Still starting. It will show in your chat list.'); }
      }
      lastMsgs = x.json.messages || [];
      histStart = typeof x.json.start === 'number' ? x.json.start : 0;
      if (!archived && fromIdx === null) cacheChat(key, { msgs: lastMsgs, start: histStart });
      reconcile(lastMsgs);
      // A reply still in flight means the agent is (about to be) busy, whatever the board says yet.
      if (sentQ.some(function (q) { return q.sent; }) && sess.group !== 'working') sess = Object.assign({}, sess, { group: 'working', tail: '' });
      paintHead(); paintEnabled(); paintMsgs(lastMsgs); paintOpt(); paintLive(x.json.live_status);
      var lastM = lastMsgs[lastMsgs.length - 1];
      askQuick(lastM ? lastM.text : '', !archived && !!lastM && lastM.role === 'assistant' && canReply && sess.group !== 'working');
      takeSlackCtx(x.json);
      if (Array.isArray(x.json.links)) chatLinks = x.json.links;
      if (Array.isArray(x.json.drafts)) takeDrafts(x.json.drafts);
    });
  }
  function send(text) {
    var own = text == null;
    text = String(own ? ta.value : text).trim();
    var ready = own ? pending.filter(function (p) { return p.id; }) : [];
    if ((!text && !ready.length) || busy || !canReply) return;
    if (own && pending.some(function (p) { return !p.id && !p.err; })) { toast('Photos are still uploading'); return; }
    busy = true; sendBtn.disabled = true;
    var payload = { key: key, text: text };
    if (ready.length) payload.images = ready.map(function (p) { return p.id; });
    var q = { text: flatText(text), shown: text, urls: ready.map(function (p) { return p.url; }), at: Date.now(), base: usersOf(lastMsgs).length, sent: false };
    sentQ.push(q); follow = true; showPill(false); paintOpt();
    // The box empties with the tap, not when the Mac answers; a failure puts the text back.
    var typed = own ? ta.value : null;
    if (own) { ta.value = ''; drafts[key] = ''; grow(); paintQuick(); }
    api(archived ? '/m/api/resume' : '/m/api/reply', { body: payload }).then(function (x) {
      busy = false; sendBtn.disabled = !canReply;
      if (x.ok) {
        if (own) { pending.forEach(function (p) { if (q.urls.indexOf(p.url) < 0) URL.revokeObjectURL(p.url); }); pending = []; paintThumbs(); }
        // Resumed: the reply stays as a sending bubble and the box locks until the live chat opens (load follows live_key).
        if (archived) { q.sent = true; q.at = Date.now(); resumeBy = Date.now() + 60000; canReply = false; liveOn = true; paintEnabled(); toast('Resuming on your Mac…'); setTimeout(load, 700); return; }
        q.sent = true; q.at = Date.now();
        follow = true; showPill(false); sentAt = Date.now(); liveOn = true;
        sess = Object.assign({}, sess, { group: 'working', tail: '' });
        paintHead(); paintLive(null);
        setTimeout(load, 700);
        return;
      }
      sentQ = sentQ.filter(function (o) { return o !== q; }); paintOpt();
      if (typed !== null && !ta.value) { ta.value = typed; drafts[key] = typed; grow(); paintQuick(); }
      if (archived) toast(errText(x, 'Could not resume this chat'));
      else if (x.status === 409) { toast('That session isn’t live anymore'); load(); }
      else if (x.status === 403) toast('That pane isn’t running Claude');
      else toast(errText(x, 'Could not send'));
    });
  }
  sendBtn.addEventListener('click', function () { send(); });
  var dict = null;
  voiceReady().then(function (ok) { if (alive && ok && window.LoomTalk && window.LoomTalk.dictate) micBtn.style.display = ''; });
  function micState(st) { micBtn.setAttribute('data-state', st); micBtn.setAttribute('aria-label', st === 'rec' ? 'Stop dictating' : st === 'busy' ? 'Transcribing' : 'Dictate'); micBtn.style.removeProperty('--lvl'); }
  micBtn.addEventListener('click', function () {
    if (micBtn.getAttribute('data-state') === 'busy') return;
    if (dict) { micState('busy'); dict.stop(); return; }
    ta.blur();
    var d = dict = window.LoomTalk.dictate({ onLevel: function (rms) { micBtn.style.setProperty('--lvl', Math.min(1, rms * 8).toFixed(2)); } });
    micState('rec');
    d.done.then(function (text) {
      if (dict === d) dict = null;
      if (!alive) return;
      micState('');
      if (!text) { toast('Didn’t catch that'); return; }
      var cur = ta.value.replace(/\s+$/, '');
      ta.value = cur ? cur + ' ' + text : text;
      drafts[key] = ta.value; grow();
    }, function (e) {
      if (dict === d) dict = null;
      if (!alive) return;
      micState(''); toast(e && e.message ? e.message : 'Could not record');
    });
  });
  stopBtn.addEventListener('click', function () {
    api('/m/api/interrupt', { body: { key: key } }).then(function (x) {
      if (x.ok) { toast('Esc sent to ' + (sess.name || 'session')); setTimeout(load, 700); }
      else if (x.status === 409) toast('That session isn’t live anymore');
      else if (x.status === 403) toast('That pane isn’t running Claude');
      else toast(errText(x, 'Could not interrupt'));
    });
  });

  // Close chat: the desktop's Close (Ctrl-C twice, /quit for Codex). The session stays resumable from the Mac.
  function closeChat() {
    var nm = sess.name || 'this chat';
    confirmSheet('Close ' + nm + '?', 'The session stays resumable from the Mac.', 'Close chat', true).then(function (ok) {
      if (!ok) return;
      // Leave at once; the Mac closes it behind. A refusal is said on whatever page is showing.
      if (ls(LAST_CHAT) === key) ls(LAST_CHAT, null);
      delete CHATCACHE[key];
      S.sessions = (S.sessions || []).filter(function (z) { return z.key !== key; });
      toast0('Closed ' + nm); location.hash = '#sessions';
      api('/m/api/close', { body: { key: key } }).then(function (x) {
        if (!x.ok && x.status !== 409) toast(x.status === 403 ? 'That pane isn’t running Claude or Codex, so ' + nm + ' was not closed' : errText(x, 'Could not close ' + nm));
        loadSessions(); setTimeout(loadSessions, 1500);
      });
    });
  }
  var chatLinks = [];
  moreBtn.addEventListener('click', function () {
    openSheet(function (sheet, close) {
      sheet.appendChild(h('div', { class: 'ttl', text: sess.topic || sess.name || 'Session' }));
      var st = stageOf(sess);
      var info = h('div', { class: 'cinfo' },
        h('span', { class: 'stagechip st-' + st }, h('span', { class: 'mono', text: GLYPH[st] }), ' ' + STAGE[st]),
        h('span', { class: 'cstat', style: 'color:' + statusInfo(sess.group).color, text: statusText() }));
      sheet.appendChild(info);
      var meta = h('div', { class: 'muted cmeta' });
      if (sess.name) meta.appendChild(h('span', { class: 'mono', text: sess.name }));
      if (sess.pane) meta.appendChild(h('span', { class: 'mono', text: sess.pane }));
      if (sess.project) meta.appendChild(h('span', { text: sess.project }));
      if (meta.childNodes.length) sheet.appendChild(meta);
      // Where this chat leads: its PR, Slack threads, emails and test pages, each with its app's logo.
      if (chatLinks.length) sheet.appendChild(h('div', { class: 'clinks' }, h('div', { class: 'clhead', text: 'Links' }), chatLinks.map(function (l) {
        return h('a', { class: 'clink', href: l.url, target: '_blank', rel: 'noopener noreferrer', on: { click: close } },
          appIcon(l), h('span', { class: 'cll', text: l.label }), l.home ? h('span', { class: 'kind', text: 'Home' }) : null, h('span', { class: 'clgo', text: '↗' }));
      })));
      sheet.appendChild(h('button', { class: 'btn big dng', style: 'flex:none', text: 'Close chat', on: { click: function () { close(); closeChat(); } } }));
      sheet.appendChild(h('button', { class: 'btn big', style: 'flex:none', text: 'Cancel', on: { click: close } }));
    });
  });

  // This chat's drafts, docked between the transcript and the composer. Collapsed or open is
  // remembered per chat; closed by default, and a draft this phone hasn't seen only pulses the bar.
  var kit = draftKit({ mini: true, render: paintDock, reload: load });
  var dockBar = h('button', { class: 'dockbar', on: { click: function () { mem.open = !mem.open; saveMem(); dockBar.classList.remove('pulse'); paintDock(); } } });
  var dockList = h('div', { class: 'docklist' });
  var dock = h('div', { class: 'dock' }, dockBar, dockList);
  dock.style.display = 'none';
  var memKey = 'loom.dock.' + key, mem = null, dockSig = '';
  try { mem = JSON.parse(ls(memKey) || 'null'); } catch (e) {}
  if (!mem || typeof mem !== 'object' || !Array.isArray(mem.seen)) mem = { open: false, seen: [] };
  function saveMem() { ls(memKey, JSON.stringify(mem)); }
  function takeDrafts(list) {
    var ids = list.map(function (d) { return d.id; });
    var t = dockTake(mem, ids);
    mem = t.mem;
    if (t.changed) { if (ids.length) saveMem(); else ls(memKey, null); }
    if (t.fresh && !mem.open && dockPrimed) { dockBar.classList.remove('pulse'); void dockBar.offsetWidth; dockBar.classList.add('pulse'); }
    dockPrimed = true;
    if (kit.take(list)) paintDock();
  }
  var dockPrimed = false;
  function paintDock() {
    if (!alive) return;
    var vis = kit.visible(), n = vis.length;
    var sig = JSON.stringify([vis, mem.open, kit.open, kit.editing, kit.state]);
    if (sig === dockSig) return;
    dockSig = sig;
    dock.style.display = n ? '' : 'none';
    clear(dockBar);
    dockBar.appendChild(h('span', { text: 'Outbox · ' + n }));
    dockBar.appendChild(h('span', { class: 'chev', 'aria-hidden': 'true', text: mem.open ? '▾' : '▴' }));
    dockBar.setAttribute('aria-expanded', mem.open ? 'true' : 'false');
    var keep = dockList.scrollTop;
    clear(dockList);
    dockList.style.display = mem.open && n ? '' : 'none';
    if (mem.open) vis.forEach(function (d) { dockList.appendChild(kit.card(d)); });
    dockList.scrollTop = keep;
    // The dock resizes the message list: a reader at the bottom stays there, anyone else keeps their place.
    if (follow) toBottom();
  }

  var dscr = h('div', { class: 'scr dscr' }, scroller, dock, composer);
  screenEl.appendChild(dscr);
  top = setFloat({ label: sess.topic || sess.name || 'Session', dot: true, persona: sess.persona || null, extra: [talkBtn, moreBtn], back: key.indexOf('archive:') === 0 ? { label: 'Back to search', fn: function () { location.hash = '#search'; } } : null });
  talkBtn.addEventListener('click', function () {
    if (!window.LoomTalk) { toast('Conversation mode didn’t load'); return; }
    // A conversation already going for this chat (maybe detached): come back to it, don't restart it.
    var cur = window.LoomTalk.current && window.LoomTalk.current();
    if (cur && cur.key === key) { window.LoomTalk.expand(); return; }
    if (!canReply) { toast('This session isn’t live on your Mac'); return; }
    window.LoomTalk.open({ key: key, name: sess.name || sess.topic || 'session', onClose: function () { if (alive) load(); } });
  });
  paintHead(); paintEnabled(); grow();
  // What this chat showed last time, painted before the Mac answers.
  var cached = CHATCACHE[key];
  if (cached) { lastMsgs = cached.msgs; histStart = cached.start; reconcile(lastMsgs); paintHead(); paintMsgs(lastMsgs); }
  var p = poll(function () { if (liveOn || Date.now() - lastLoad >= 2900) load(); }, 1500);
  // Leaving the chat detaches conversation mode (keeps it running, shows the pill) rather than ending
  // it, so the voice follows you around the app. The red End button inside the overlay still closes it.
  return { stop: function () { alive = false; if (dict) { dict.cancel(); dict = null; } p.stop(); sentQ.forEach(dropSent); sentQ = []; kit.stop(); rdCancel(); if (window.LoomTalk) { window.LoomTalk.stopReading(); window.LoomTalk.minimize(); } } };
}

// ---- drafts: the card and its sheets, shared by the Outbox tab and a chat's dock -------
var KIND = { thread: 'Thread', dm: 'DM', channel: 'Channel', email: 'Email', review: 'PR review' };
// Slack, email or PR review: the small mark ahead of a draft's kind.
// The app a draft goes out through, as its own logo (src/brandicons.ts).
function appIcon(d) {
  return h('span', { class: 'appico', role: 'img', 'aria-label': d.app === 'gmail' ? 'Gmail' : d.app === 'github' ? 'GitHub' : d.app === 'link' ? 'Link' : 'Slack' }, icon(d.app || 'slack'));
}
// Names and emoji for the Slack text in the drafts last loaded (the server sends only those mentioned).
var OBSLK = { users: {}, channels: {}, emoji: {}, custom: {} };
function takeSlackCtx(j) { var s = (j && j.slack) || {}; ['users', 'channels', 'emoji'].forEach(function (k) { Object.assign(OBSLK[k], s[k] || {}); }); }
// A draft's text the way it will look where it lands: Slack's formatting for Slack (slkRender,
// rebuilt as elements by safeNodes), GitHub markdown for a review, plain text for an email.
function draftBody(d, m, cls) {
  var el = h('div', { class: 'dtext ' + (cls || '') });
  if (d.app === 'github') { el.classList.add('md'); el.appendChild(mdView(m)); }
  else if (d.app === 'gmail') el.appendChild(linked(m));
  else { el.classList.add('slk'); el.appendChild(safeNodes(slkRender(m, OBSLK))); }
  return el;
}
function emailHead(d) {
  var e = d.email; if (!e) return null;
  var rows = [['From', e.from], ['To', (e.to || []).join(', ')], ['Cc', (e.cc || []).join(', ')]].filter(function (r) { return r[1]; });
  return h('div', { class: 'emhead' }, rows.map(function (r) { return h('div', { class: 'emrow' }, h('b', { text: r[0] }), h('span', { text: r[1] })); }), h('div', { class: 'emsubj', text: e.subject || '(no subject)' }));
}
// Edits and undo-able discards are per draft, not per screen: an edit started in the chat shows in the Outbox too.
var DEDITS = {}, DHIDDEN = {};
// o.render(): repaint the host. o.reload(): fetch the drafts again. o.mini: the chat's dock (no "from", clamped text).
function draftKit(o) {
  // state: a draft on its way out, by id: 'sending' (spinner, no buttons, so it cannot be sent twice),
  // then 'sent' (a check), then 'leaving' (it fades) before the card goes.
  var k = { drafts: [], done: [], editing: null, sheet: false, open: {}, cut: {}, state: {} };
  k.msgsOf = function (d) { return DEDITS[d.id] || d.messages || []; };
  k.visible = function () { return k.drafts.filter(function (d) { return !DHIDDEN[d.id]; }); };
  k.busy = function () { return !!(k.editing || k.sheet); };
  // A poll's list. While a card is being edited or its sheet is up, the cards stay put: gone ones drop,
  // new ones queue at the end, and nothing repaints. Returns whether the host should repaint.
  k.take = function (next) {
    // A card that is sending or showing its check stays until its exit finishes, even once the Mac no longer lists it.
    next = next.concat(k.drafts.filter(function (x) { return k.state[x.id] && !next.some(function (n) { return n.id === x.id; }); }));
    if (k.busy()) {
      k.drafts = next.length ? k.drafts.filter(function (x) { return next.some(function (n) { return n.id === x.id; }); }).concat(next.filter(function (n) { return !k.drafts.some(function (x) { return x.id === n.id; }); })) : [];
      return false;
    }
    k.drafts = next;
    return true;
  };
  k.stop = function () { k.editing = null; k.sheet = false; };
  function verbOf(d) { return d.kind === 'email' ? 'Send' : 'Post'; }
  function openLink(d) { return d.url ? h('a', { class: 'openlnk', href: d.url, target: '_blank', rel: 'noopener noreferrer', text: d.kind === 'review' ? 'Open PR' : d.kind === 'email' ? 'Open email' : 'Open in Slack' }) : null; }
  k.card = function (d) {
    var editing = k.editing === d.id;
    var msgs = k.msgsOf(d);
    var body;
    if (editing) {
      body = msgs.map(function (m, i) {
        var t = h('textarea', { rows: o.mini ? '4' : '5' }); t.value = m;
        t.addEventListener('input', function () { var a = k.msgsOf(d).slice(); a[i] = t.value; DEDITS[d.id] = a; });
        return h('label', { class: 'edit' }, msgs.length > 1 ? 'Message ' + (i + 1) + ' of ' + msgs.length : 'Edit before sending', t);
      });
    } else if (o.mini) {
      var full = !!k.open[d.id];
      // A draft cut to three lines says so: "Show more" under it, shown only when text really is
      // hidden (measured once it is laid out), and "Show less" once it is open.
      var flip = function (e) { if (e.target.closest('a')) return; k.open[d.id] = !full; o.render(); };
      body = msgs.map(function (m, i) {
        var b = draftBody(d, m, full ? '' : 'clamp'), ck = d.id + ':' + i;
        var cue = h('button', { class: 'morecue', text: full ? 'Show less ▴' : 'Show more ▾', style: full && k.cut[ck] ? null : 'display:none', on: { click: flip } });
        b.addEventListener('click', flip);
        if (!full) requestAnimationFrame(function () { k.cut[ck] = b.scrollHeight - b.clientHeight > 2; cue.style.display = k.cut[ck] ? '' : 'none'; });
        return [b, cue];
      });
    } else body = msgs.map(function (m) { return draftBody(d, m); });
    var stale = d.stale ? h('div', { class: 'warnband' }, icon('warn'), h('span', { text: d.stale_note || 'There is new activity since this was drafted.' })) : null;
    // Staged as not ready (loom outbox hold): what it waits on, above the text.
    var held = d.hold ? h('div', { class: 'warnband held' }, h('span', { text: 'Not ready: ' + d.hold })) : null;
    var top = h('div', { class: 'top' }, h('div', { class: 'l' }, appIcon(d), h('span', { class: 'kind', text: KIND[d.kind] || d.kind || 'Draft' }),
      // Where it lands, as a link to the thread, channel, email or PR when there is one.
      d.url ? h('a', { class: 'where lnk', href: d.url, target: '_blank', rel: 'noopener noreferrer', text: d.where || '' }) : h('span', { class: 'where', text: d.where || '' })), h('span', { class: 'sage', text: ago(d.created_at) }));
    // An email shows its headers; a review its PR title. A Slack draft's place is the linked name above.
    var ctx = o.mini ? null : d.email ? emailHead(d) : d.app === 'github' && d.ctx ? h('div', { class: 'ctx' }, d.ctx) : null;
    var st = k.state[d.id];
    if (st) {
      var going = verbOf(d) === 'Send' ? ['Sending…', 'Sent'] : ['Posting…', 'Posted'];
      return h('article', { class: 'draft is-' + st + (o.mini ? ' mini' : ''), 'aria-busy': st === 'sending' ? 'true' : 'false' }, top, ctx, body,
        h('div', { class: 'dstatus', role: 'status' }, st === 'sending' ? icon('loading') : h('span', { class: 'dcheck', text: '✓' }), h('span', { text: st === 'sending' ? going[0] : going[1] })));
    }
    return h('article', { class: 'draft' + (o.mini ? ' mini' : '') }, top, ctx, held, stale, body,
      h('div', { class: 'actions' },
        openLink(d),
        h('button', { class: 'btn ghost', text: 'Discard', on: { click: function () { k.discard(d); } } }),
        h('button', { class: 'btn', text: editing ? 'Done' : 'Edit', on: { click: function () { k.editing = editing ? null : d.id; o.render(); } } }),
        h('button', { class: 'btn pri', text: d.stale ? 'Review' : verbOf(d), on: { click: function () { k.review(d); } } })));
  };
  k.discard = function (d) {
    DHIDDEN[d.id] = true; if (k.editing === d.id) k.editing = null;
    o.render();
    var timer = setTimeout(function () {
      api('/m/api/outbox/discard', { body: { id: d.id } }).then(function (x) {
        if (!x.ok && x.status !== 404) { delete DHIDDEN[d.id]; toast(errText(x, 'Could not discard')); }
        o.reload();
      });
    }, 4000);
    toast('Draft discarded', function () { clearTimeout(timer); delete DHIDDEN[d.id]; o.render(); });
  };
  k.review = function (d) {
    k.sheet = true; k.editing = null;
    var after = 'none';
    var text = k.msgsOf(d).join('\n\n');
    var first = (d.new_messages && d.new_messages[0] && d.new_messages[0].who) || 'Someone';
    var verb = verbOf(d);
    function gone() { k.drafts = k.drafts.filter(function (z) { return z.id !== d.id; }); }
    openSheet(function (sheet, close) {
      sheet.appendChild(h('div', { class: 'ttl', text: d.stale ? first + ' replied after this was drafted' : verb + ' to ' + (d.where || 'destination') + ' as you?' }));
      if (d.stale) {
        var nm = h('div', { style: 'display:flex;flex-direction:column;gap:6px' }, h('div', { class: 'wl', text: 'New since this was drafted' }));
        (d.new_messages || []).forEach(function (n) { nm.appendChild(h('div', { class: 'newm' }, h('b', { text: n.who || '' }), ' ' + (n.text || ''))); });
        if (!(d.new_messages || []).length && d.stale_note) nm.appendChild(h('div', { class: 'newm', text: d.stale_note }));
        sheet.appendChild(nm);
      }
      sheet.appendChild(h('div', { class: 'prev', text: text }));
      if (d.from) {
        var seg = h('div', { class: 'seg' });
        var opts = [['none', 'Keep chat'], ['park', 'Park'], ['close', 'Close']];
        var paint = function () { clear(seg); opts.forEach(function (x) { seg.appendChild(h('button', { text: x[1], 'aria-pressed': after === x[0] ? 'true' : 'false', on: { click: function () { after = x[0]; paint(); } } })); }); };
        paint();
        sheet.appendChild(h('div', { style: 'display:flex;flex-direction:column;gap:6px' }, h('div', { class: 'muted', style: 'font-size:13px', text: 'Then, for ' + d.from }), seg));
      }
      var row = h('div', { class: 'ro' }, h('button', { class: 'btn big', text: 'Cancel', on: { click: close } }));
      if (d.stale) row.appendChild(h('button', { class: 'btn big', style: 'font-size:16px;font-weight:600', text: 'Ask to redraft', on: { click: function () {
        close();
        api('/m/api/outbox/redraft', { body: { id: d.id } }).then(function (x) {
          if (x.ok) { k.done.push({ text: 'Asked ' + (d.from || 'the chat') + ' to redraft against the new messages', accent: true }); gone(); o.render(); toast('Asked ' + (d.from || 'the chat') + ' to redraft'); }
          else toast(errText(x, 'Could not ask for a redraft'));
          o.reload();
        });
      } } }));
      row.appendChild(h('button', { class: 'btn big pri', text: d.stale ? verb + ' anyway' : verb, on: { click: function () {
        var body = { id: d.id, messages: k.msgsOf(d), after: d.from ? after : 'none' };
        if (d.stale) body.ack_stale = true;
        if (k.state[d.id]) { close(); return; }
        k.state[d.id] = 'sending';
        close(); o.render();
        function back() { delete k.state[d.id]; o.render(); }
        api('/m/api/outbox/send', { body: body }).then(function (x) {
          var said = (d.kind === 'email' ? 'Sent to ' : 'Posted to ') + (d.where || 'destination');
          if (x.ok) {
            k.done.push({ text: said }); delete DEDITS[d.id]; toast(said);
            k.state[d.id] = 'sent'; o.render();
            setTimeout(function () { k.state[d.id] = 'leaving'; o.render(); }, 1100);
            setTimeout(function () { delete k.state[d.id]; gone(); o.render(); o.reload(); }, 1450);
            return;
          }
          back();
          if (x.status === 409) toast(errText(x, 'This changed since it was drafted. Review it again.'));
          else toast(errText(x, 'Could not send'));
          o.reload();
        }).catch(function () { back(); toast('Couldn’t reach your Mac'); });
      } } }));
      sheet.appendChild(row);
    }, function () { k.sheet = false; });
  };
  return k;
}

// ---- outbox ----------------------------------------------------------------------
// Waiting (the pending drafts, grouped under the chat that wrote them), then Sent and Discarded:
// read-only history, the newest 50, from the same /m/api/outbox with ?status=.
var OB = { seg: 'pending' };
var OB_SEGS = [['pending', 'Waiting'], ['sent', 'Sent'], ['discarded', 'Discarded']];
var OB_EMPTY = { pending: 'Nothing waiting. Drafts land here as sessions write them.', sent: 'Nothing sent yet.', discarded: 'Nothing discarded.' };
// Drafts grouped by the chat that wrote them, in order of each group's newest draft.
function groupDrafts(list) {
  var out = [], at = {};
  list.forEach(function (d) {
    var k = d.from_key || d.from || '';
    if (at[k] === undefined) { at[k] = out.length; out.push({ key: d.from_key || '', name: d.from || '', drafts: [] }); }
    out[at[k]].drafts.push(d);
  });
  return out;
}
function chatTitle(g) {
  var s = g.key ? sessionByKey(g.key) : null;
  return (s && (s.topic || s.name)) || g.name || 'No chat';
}
function closedRow(d) {
  var label = d.label || '';
  var when = ago(d.closed_at);
  var foot = h('div', { class: 'hfoot' },
    h('span', { class: 'hfrom', text: d.from ? d.from : '' }),
    d.permalink ? h('a', { class: 'openlnk', href: d.permalink, target: '_blank', rel: 'noopener noreferrer', text: 'Open' }) : null);
  // The two-line preview opens in place; "Show more" appears only when text is actually hidden.
  var text = d.text ? h('div', { class: 'htext', text: d.text }) : null, cue = null;
  if (text) {
    var openIt = function () { var on = text.classList.toggle('open'); cue.textContent = on ? 'Show less ▴' : 'Show more ▾'; };
    cue = h('button', { class: 'morecue', text: 'Show more ▾', style: 'display:none', on: { click: openIt } });
    text.addEventListener('click', openIt);
    requestAnimationFrame(function () { if (text.scrollHeight - text.clientHeight > 2) cue.style.display = ''; });
  }
  return h('article', { class: 'hrow' },
    appIcon(d),
    h('div', { class: 'hbody' },
      h('div', { class: 'top' }, h('span', { class: 'where', text: d.where || KIND[d.kind] || 'Draft' }), h('span', { class: 'sage', text: (label ? label + ' · ' : '') + when })),
      text, cue,
      foot));
}
// Face ID in front of a launch (the Mac checks it: src/mobile/passkey.ts). The phone's built-in
// authenticator signs a fresh challenge from the Mac, which it only does after Face ID, Touch ID or
// the passcode. Resolves the signed assertion; null after a first-time setup, which asks the person
// to tap Launch again (iOS wants a tap of its own for each Face ID sheet); rejects {face: reason}.
function b64uOf(buf) { var s = '', a = new Uint8Array(buf); for (var i = 0; i < a.length; i++) s += String.fromCharCode(a[i]); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
function bufOf(s) { s = String(s).replace(/-/g, '+').replace(/_/g, '/'); var b = atob(s), a = new Uint8Array(b.length); for (var i = 0; i < b.length; i++) a[i] = b.charCodeAt(i); return a; }
function faceFail(m) { return Promise.reject({ face: m }); }
function faceCheck() {
  if (!window.PublicKeyCredential || !navigator.credentials) return faceFail('Face ID isn’t available in this browser, so a launch can’t start from here.');
  function opts(purpose) {
    return api('/m/api/passkey/options', { body: { purpose: purpose } }).then(function (x) { if (!x.ok || !x.json || !x.json.challenge) throw { face: 'Couldn’t reach your Mac' }; return x.json; });
  }
  return opts('launch').then(function (o) {
    if (!o.id) {
      return opts('register').then(function (ro) {
        return navigator.credentials.create({ publicKey: {
          challenge: bufOf(ro.challenge), rp: { name: 'Loom', id: ro.rpId },
          user: { id: crypto.getRandomValues(new Uint8Array(16)), name: 'Loom', displayName: 'Loom' },
          pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
          authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'discouraged' },
          timeout: 60000, attestation: 'none' } });
      }).then(function (c) {
        var spki = c && c.response && c.response.getPublicKey ? c.response.getPublicKey() : null;
        if (!spki) throw { face: 'This phone couldn’t set up Face ID for Loom.' };
        return api('/m/api/passkey/register', { body: { id: b64uOf(c.rawId), spki: b64uOf(spki), clientDataJSON: b64uOf(c.response.clientDataJSON) } });
      }).then(function (x) {
        if (!x.ok) throw { face: (x.json && x.json.detail) || 'Couldn’t set up Face ID' };
        toast('Face ID is set up. Tap Launch again.');
        return null;
      });
    }
    return navigator.credentials.get({ publicKey: { challenge: bufOf(o.challenge), rpId: o.rpId, allowCredentials: [{ type: 'public-key', id: bufOf(o.id) }], userVerification: 'required', timeout: 60000 } }).then(function (c) {
      return { id: b64uOf(c.rawId), authenticatorData: b64uOf(c.response.authenticatorData), clientDataJSON: b64uOf(c.response.clientDataJSON), signature: b64uOf(c.response.signature) };
    });
  }).catch(function (e) {
    if (e && e.face) throw e;
    throw { face: e && e.name === 'NotAllowedError' ? 'Face ID was cancelled.' : 'Face ID didn’t work' + (e && e.name ? ' (' + e.name + ')' : '') + '.' };
  });
}
// Launch: what the next launch of each ship repo carries, one card per feature (a chat with
// staged work, named by its ship label), and the button that starts it, as the desktop's Ship does.
function launchScreen() {
  setFloat({ label: 'Launch' });
  var list = h('div', { class: 'list', style: 'gap:12px' });
  var scroller = h('div', { class: 'scroll padtop' }, list);
  screenEl.appendChild(h('div', { class: 'scr' }, scroller));
  var alive = true, repos = null, open = {}, busy = false, sig = '', lastLoad = 0;
  var STAGE_TEXT = { starting: 'Starting the launch…', committing: 'Committing the batch…', checks: 'Waiting on checks and review', merged: 'Launched', closed: 'Closed without merging' };
  function inFlight() { return busy || (repos || []).some(function (r) { return r.sessions.some(function (s) { return s.stage !== 'merged' && s.stage !== 'closed'; }); }); }
  // A launch under way: its stage, the features bundled into it, its PR and the chat running it.
  // It stays on the page until the PR merges (and ten minutes after, as Launched).
  function sessionEl(s) {
    var done = s.stage === 'merged' || s.stage === 'closed', n = s.features.length;
    return h('article', { class: 'draft lsess ls-' + s.stage },
      h('div', { class: 'lshead' }, h('span', { class: 'lsdot' + (done ? '' : ' live') }), h('span', { class: 'lsstage', text: (s.pr && !done ? 'PR #' + s.pr.number + ' · ' : '') + STAGE_TEXT[s.stage] }), h('span', { class: 'sage', text: ago(s.startedAt) })),
      s.pr ? h('div', { class: 'ctx', text: s.pr.title }) : null,
      h('div', { class: 'lfmeta' }, h('span', { text: (n ? n + (n === 1 ? ' feature' : ' features') + ' · ' : '') + s.files + (s.files === 1 ? ' file' : ' files') })),
      n ? h('div', { class: 'lsfeats' }, s.features.map(function (f) {
        return h(f.key ? 'a' : 'div', f.key ? { class: 'lsfeat', href: '#s=' + encodeURIComponent(f.key) } : { class: 'lsfeat' }, h('span', { class: 'lsname', text: f.name }), f.files ? h('span', { class: 'sage', text: f.files + (f.files === 1 ? ' file' : ' files') }) : null);
      })) : null,
      h('div', { class: 'lslinks' },
        s.pr ? h('a', { class: 'openlnk', href: s.pr.url, target: '_blank', rel: 'noopener noreferrer', text: 'Open PR #' + s.pr.number }) : null,
        s.chat ? h('a', { class: 'openlnk', href: '#s=' + encodeURIComponent(s.chat), text: 'Open launch chat' }) : null));
  }
  function stat(a, d) { return h('span', { class: 'lstat' }, h('span', { class: 'ladd', text: '+' + a }), ' ', h('span', { class: 'ldel', text: '−' + d })); }
  function featureEl(r, f) {
    var id = r.repo + '\u0001' + f.key, on = !!open[id];
    var head = h('button', { class: 'lfhead', 'aria-expanded': String(on), on: { click: function () { open[id] = !on; sig = ''; render(); } } },
      h('span', { class: 'lfname', text: f.name }),
      h('span', { class: 'lfmeta' }, h('span', { text: f.files.length + (f.files.length === 1 ? ' file' : ' files') }), stat(f.added, f.deleted), h('span', { class: 'lchev', text: on ? '▴' : '▾' })));
    var body = on ? h('div', { class: 'lfiles' }, f.files.map(function (x) { return h('div', { class: 'lfile' }, h('span', { class: 'lpath mono', text: x.path }), stat(x.added, x.deleted)); })) : null;
    var open1 = f.key && on ? h('a', { class: 'openlnk', href: '#s=' + encodeURIComponent(f.key), text: 'Open chat' }) : null;
    return h('article', { class: 'draft lfeat' }, head, !f.labelled && f.key ? h('div', { class: 'ctx', text: 'No launch label yet: this is the chat’s title.' }) : null, body, open1);
  }
  function start(r) {
    openSheet(function (sheet, close) {
      sheet.appendChild(h('div', { class: 'ttl', text: 'Launch ' + r.features.length + (r.features.length === 1 ? ' feature' : ' features') + '?' }));
      sheet.appendChild(h('p', { class: 'muted', style: 'margin:0;font-size:14px;line-height:1.45', text: r.confirm + ' Face ID confirms it is you.' }));
      sheet.appendChild(h('button', { class: 'btn big pri', style: 'flex:none', text: 'Launch', on: { click: function () {
        if (busy) return;
        // The button is off from this tap until the page has the launch's own card to show.
        function free() { busy = false; sig = ''; if (alive) render(); }
        busy = true; close(); sig = ''; render();
        faceCheck().then(function (assertion) {
          if (!assertion) { free(); return null; }
          return api('/m/api/launch/start', { body: { repo: r.repo, assertion: assertion } }).then(function (x) {
            if (!alive) { busy = false; return; }
            toast(x.ok ? 'Launch started' + (x.json && x.json.where ? ' in ' + x.json.where : '') : (x.json && x.json.detail) || 'Couldn’t start the launch');
            return load().then(free);
          });
        }).catch(function (e) { free(); if (alive) toast(e && e.face ? e.face : 'Couldn’t reach your Mac'); });
      } } }));
      sheet.appendChild(h('button', { class: 'btn big', style: 'flex:none', text: 'Cancel', on: { click: close } }));
    });
  }
  function render() {
    var next = JSON.stringify(repos) + JSON.stringify(open) + busy + Math.floor(Date.now() / 60000);
    if (next === sig) return;
    sig = next;
    clear(list);
    if (repos === null) { list.appendChild(h('div', { class: 'empty' }, loadingRow('Loading…'))); return; }
    if (!repos.length) { list.appendChild(h('div', { class: 'empty', text: 'No repo is set up for launches. Add one in Settings › Ship on your Mac.' })); return; }
    repos.forEach(function (r) {
      var n = r.features.length;
      list.appendChild(h('div', { class: 'lrepo' },
        h('div', { class: 'lrhead' }, h('span', { class: 'lrname', text: r.slug || r.name }), h('span', { class: 'kind', text: r.base })),
        h('div', { class: 'oline', style: 'margin:0' }, n ? [n + (n === 1 ? ' feature' : ' features') + ' staged ', stat(r.added, r.deleted)] : r.sessions.length ? 'Nothing else is staged.' : 'Nothing is staged.')));
      r.sessions.forEach(function (s) { list.appendChild(sessionEl(s)); });
      r.features.forEach(function (f) { list.appendChild(featureEl(r, f)); });
      if (r.waiting.files) list.appendChild(h('div', { class: 'oline', text: 'Not staged, so not in this launch: ' + r.waiting.files + (r.waiting.files === 1 ? ' file' : ' files') + (r.waiting.chats ? ' across ' + r.waiting.chats + (r.waiting.chats === 1 ? ' chat' : ' chats') : '') + '.' }));
      if (!r.can && r.reason && n && !busy) list.appendChild(h('div', { class: 'warnband' }, icon('warn'), h('span', { text: r.reason })));
      if (n) list.appendChild(h('button', { class: 'btn big pri', style: 'flex:none', disabled: !r.can || busy, text: busy ? 'Starting…' : 'Launch ' + n + (n === 1 ? ' feature' : ' features'), on: { click: function () { start(r); } } }));
    });
  }
  function load() {
    lastLoad = Date.now();
    return api('/m/api/launch').then(function (x) {
      if (!alive) return;
      if (!x.ok || !x.json) { if (repos === null) { clear(list); sig = ''; list.appendChild(h('div', { class: 'empty', text: 'Can’t reach Loom on your Mac.' })); } return; }
      repos = x.json.repos || [];
      S.launchPending = repos.reduce(function (t, r) { return t + r.features.length; }, 0); updateBadges();
      render();
    }).catch(function () {});
  }
  render();
  // Every 3 s while a launch is under way, otherwise every 10.
  var p = poll(function () { if (inFlight() || Date.now() - lastLoad >= 9500) load(); }, 3000);
  return { stop: function () { alive = false; p.stop(); } };
}
function outboxScreen() {
  setFloat({ label: 'Outbox' });
  var seg = h('div', { class: 'seg obseg', role: 'tablist' });
  var line = h('p', { class: 'oline', text: '' });
  var list = h('div', { class: 'list', style: 'gap:12px;padding-top:0' });
  var scroller = h('div', { class: 'scroll padtop' }, h('div', { class: 'list', style: 'padding-bottom:0' }, obNav('outbox'), seg), list);
  screenEl.appendChild(h('div', { class: 'scr' }, scroller));
  var alive = true, loaded = {}, closed = { sent: [], discarded: [] };
  var kit = draftKit({ render: render, reload: loadOutbox });
  function paintSeg() {
    clear(seg);
    OB_SEGS.forEach(function (x) {
      var n = x[0] === 'pending' ? kit.visible().length : 0;
      seg.appendChild(h('button', { role: 'tab', text: x[1] + (n ? ' · ' + n : ''), 'aria-pressed': OB.seg === x[0] ? 'true' : 'false', on: { click: function () {
        if (OB.seg === x[0]) return;
        OB.seg = x[0]; paintSeg(); render(); loadOutbox();
      } } }));
    });
  }
  function render() {
    if (!alive) return;
    paintSeg();
    var keep = scroller.scrollTop;
    clear(list);
    if (OB.seg === 'pending') {
      var vis = kit.visible();
      if (vis.length) list.appendChild(h('p', { class: 'oline', text: 'Nothing posts until you tap ' + (vis.some(function (d) { return d.kind !== 'email'; }) ? 'Post' : 'Send') + '.' }));
      groupDrafts(vis).forEach(function (g) {
        var live = g.key && sessionByKey(g.key);
        var head = h(live ? 'button' : 'div', { class: 'ogh' + (live ? ' tap' : '') }, h('span', { class: 'ogt', text: chatTitle(g) }), live ? h('span', { class: 'ogc', 'aria-hidden': 'true', text: '›' }) : null);
        if (live) head.addEventListener('click', function () { location.hash = '#s=' + encodeURIComponent(g.key); });
        var sec = h('section', { class: 'ogrp' }, head);
        g.drafts.forEach(function (d) { sec.appendChild(kit.card(d)); });
        list.appendChild(sec);
      });
      kit.done.forEach(function (x) { list.appendChild(h('div', { class: 'done' }, h('span', { class: 'dot' + (x.accent ? ' accent' : '') }), h('span', { style: 'flex:1', text: x.text }))); });
      if (!vis.length && !kit.done.length && loaded.pending) list.appendChild(h('div', { class: 'empty', text: OB_EMPTY.pending }));
    } else {
      var rows = closed[OB.seg];
      if (rows.length) list.appendChild(h('div', { class: 'card hlist' }, rows.map(closedRow)));
      else if (loaded[OB.seg]) list.appendChild(h('div', { class: 'empty', text: OB_EMPTY[OB.seg] }));
    }
    scroller.scrollTop = keep;
  }
  function loadOutbox() {
    if (!alive) return Promise.resolve();
    var seg0 = OB.seg;
    return api('/m/api/outbox' + (seg0 === 'pending' ? '' : '?status=' + seg0)).then(function (x) {
      if (!x.ok || !alive) return;
      takeSlackCtx(x.json);
      var next = x.json.drafts || [];
      loaded[seg0] = true;
      if (seg0 === 'pending') {
        S.outboxPending = next.length; updateBadges();
        if (kit.take(next)) render();
      } else {
        closed[seg0] = next;
        if (OB.seg === seg0) render();
      }
    });
  }
  render();
  var p = poll(loadOutbox, 5000);
  return { stop: function () { alive = false; p.stop(); kit.stop(); } };
}

// ---- orchestrator items: the rail's open items beside the Outbox, from /m/api/items ----------
function obNav(on) {
  return h('div', { class: 'seg obseg', role: 'tablist' }, [['outbox', 'Drafts'], ['items', 'Action items']].map(function (x) {
    return h('button', { role: 'tab', text: x[1], 'aria-pressed': on === x[0] ? 'true' : 'false', on: { click: function () { if (on !== x[0]) location.hash = '#' + x[0]; } } });
  }));
}
var ITEM_GROUPS = [['needs_you', 'Needs you'], ['blocked', 'Blocked'], ['moving', 'Moving'], ['done', 'Done today']];
function itemsScreen() {
  setFloat({ label: 'Action items' });
  var list = h('div', { class: 'list', style: 'gap:12px;padding-top:0' });
  var scroller = h('div', { class: 'scroll padtop' }, h('div', { class: 'list', style: 'padding-bottom:0' }, obNav('items')), list);
  screenEl.appendChild(h('div', { class: 'scr' }, scroller));
  var alive = true, data = null;
  function itemRow(it, group) {
    var sub = group === 'blocked' && it.who ? 'on ' + it.who : group === 'moving' && it.who ? it.who : '';
    var why = [sub, it.why].filter(Boolean).join(' · ');
    var main = h('div', { class: 'itmain' }, h('span', { class: 'ittitle', text: it.title }), why ? h('span', { class: 'itwhy', text: why }) : null);
    var j = it.jump;
    var acts = h('div', { class: 'itacts' });
    if (j && j.type === 'chat') acts.appendChild(h('button', { class: 'itbtn', text: 'Chat', on: { click: function () { location.hash = '#s=' + encodeURIComponent(j.key); } } }));
    else if (j && j.type === 'link') acts.appendChild(h('a', { class: 'itbtn', href: j.url, target: '_blank', rel: 'noopener noreferrer', text: j.label }));
    if (group !== 'done') acts.appendChild(h('button', { class: 'itbtn q', text: 'Resolve', on: { click: function (e) {
      var b = e.currentTarget; b.disabled = true;
      api('/m/api/items/resolve', { body: { id: it.id } }).then(function (x) { if (!x.ok) { b.disabled = false; toast('Could not resolve that'); } load(); });
    } } }));
    return h('div', { class: 'itrow' }, main, acts);
  }
  function render() {
    if (!alive || !data) return;
    var keep = scroller.scrollTop;
    clear(list);
    var any = false;
    ITEM_GROUPS.forEach(function (g) {
      var rows = data[g[0]] || [];
      if (!rows.length) return;
      any = true;
      list.appendChild(h('section', { class: 'ogrp' }, h('div', { class: 'ogh' }, h('span', { class: 'ogt', text: g[1] + ' · ' + rows.length })), h('div', { class: 'card hlist' }, rows.map(function (it) { return itemRow(it, g[0]); }))));
    });
    if (!any) list.appendChild(h('div', { class: 'empty', text: 'Nothing on the orchestrator’s rail.' }));
    scroller.scrollTop = keep;
  }
  function load() {
    return api('/m/api/items').then(function (x) { if (!x.ok || !alive) return; data = x.json; render(); });
  }
  var p = poll(load, 5000);
  return { stop: function () { alive = false; p.stop(); } };
}

// ---- push ------------------------------------------------------------------------
function iosLike() { return /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1); }
function standalone() { return !!(navigator.standalone || (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches)); }
function pushSupported() { return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window; }
function b64ToBytes(s) {
  var pad = '='.repeat((4 - s.length % 4) % 4);
  var raw = atob((s + pad).replace(/-/g, '+').replace(/_/g, '/'));
  var out = new Uint8Array(raw.length);
  for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}
function registerSw() {
  if (!('serviceWorker' in navigator)) return Promise.reject(new Error('unsupported'));
  return navigator.serviceWorker.register('/m/sw.js', { scope: '/m/' }).then(function () { return navigator.serviceWorker.ready; });
}
// Must run from a tap: Notification.requestPermission() is the first thing it does.
function enablePush() {
  if (!pushSupported()) return Promise.reject(new Error(iosLike() && !standalone() ? 'Add Loom to your Home Screen first' : 'This browser can’t receive notifications'));
  return Notification.requestPermission().then(function (perm) {
    if (perm !== 'granted') throw new Error('Notifications are blocked. Turn them on for Loom in the Settings app.');
    return registerSw();
  }).then(function (reg) {
    return api('/m/api/push/key').then(function (k) {
      if (!k.ok || !k.json.publicKey) throw new Error('Loom has no push key yet');
      return reg.pushManager.getSubscription().then(function (sub) {
        return sub || reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(k.json.publicKey) });
      });
    });
  }).then(function (sub) {
    return api('/m/api/push/subscribe', { body: { subscription: sub.toJSON ? sub.toJSON() : sub } }).then(function (x) {
      if (!x.ok) throw new Error(errText(x, 'Loom refused the subscription'));
    });
  });
}
function pushState() {
  if (!pushSupported()) return Promise.resolve(iosLike() && !standalone() ? 'needs-install' : 'unsupported');
  if (Notification.permission === 'denied') return Promise.resolve('denied');
  if (Notification.permission !== 'granted') return Promise.resolve('off');
  return navigator.serviceWorker.getRegistration('/m/').then(function (reg) {
    return reg ? reg.pushManager.getSubscription() : null;
  }).then(function (sub) { return sub ? 'on' : 'off'; }, function () { return 'off'; });
}
function dropPush() {
  if (!('serviceWorker' in navigator)) return Promise.resolve();
  return navigator.serviceWorker.getRegistration('/m/').then(function (reg) { return reg && reg.pushManager.getSubscription(); }).then(function (sub) { return sub && sub.unsubscribe(); }).catch(function () {});
}

// ---- settings --------------------------------------------------------------------
var DEFAULT_PREFS = { turn: true, blocked: true, drafts: true, watcher: false, away: true, quiet: false };
var TOGGLES = [
  ['turn', 'Your turn', 'A session finishes and is waiting on you'],
  ['blocked', 'Blocked', 'A session flips to blocked or waiting on someone'],
  ['drafts', 'New outbox draft', 'A session drafts a Slack, email or PR reply'],
  ['watcher', 'Watchers', 'A watcher finds something that needs you'],
  ['away', 'Only when I’m away', 'Skip pushes while your Mac is in use'],
  ['quiet', 'Quiet hours', '10 pm to 7 am, nothing but blocked']
];
function prefsNow() { var p = Object.assign({}, DEFAULT_PREFS, (S.me && S.me.prefs) || {}); return p; }
// Reload to the newest app: drop the shell cache, ask the service worker to update (it is not
// unregistered: that would end the push subscription), then reload from the network.
// Only once Loom answers: dropping the shell cache while Loom is down left nothing for the
// service worker to fall back on, and the reload came up as a blank page.
function hardReload() {
  api('/m/api/me', { pub: true }).then(function (r) {
    if (r.ok || r.status === 401) return reloadFresh();
    showOffline(r.status);
  });
}
function reloadFresh() {
  var done = function () { location.reload(); };
  var jobs = [];
  try { if (window.caches) jobs.push(caches.keys().then(function (ks) { return Promise.all(ks.map(function (k) { return caches.delete(k); })); })); } catch (e) {}
  try { if (navigator.serviceWorker) jobs.push(navigator.serviceWorker.getRegistration('/m/').then(function (r) { return r && r.update(); })); } catch (e) {}
  Promise.all(jobs.map(function (j) { return j.catch(function () {}); })).then(done, done);
  setTimeout(done, 2500);
}
// The running Loom's version, and whether this page predates it (Loom updated since it loaded).
// After Restart to update: cover the app, poll until Loom answers again with the new version
// (or answers at all after having gone away), then reload the page onto it.
function restartWait() {
  var ov = h('div', { class: 'rsov' }, h('div', { class: 'rsbox' }, h('div', { class: 'rsspin' }), h('div', { class: 'rstt', text: 'Restarting…' }), h('div', { class: 'muted', text: 'Chats keep running in tmux.' })));
  app.appendChild(ov);
  var sawDown = false, t0 = Date.now(), timer = 0;
  function tick() {
    api('/m/api/me', { pub: true }).then(function (x) {
      if (!x.ok && x.status === 0) sawDown = true;
      else if (x.ok && ((x.json.version && x.json.version !== S.bootVersion) || sawDown)) { clearTimeout(timer); ov.querySelector('.rstt').textContent = 'Updated'; hardReload(); return; }
      if (Date.now() - t0 > 180000) { ov.querySelector('.rstt').textContent = 'Still restarting…'; ov.appendChild(h('button', { class: 'btn big', text: 'Reload app', on: { click: hardReload } })); return; }
      timer = setTimeout(tick, 1500);
    });
  }
  timer = setTimeout(tick, 1500);
}
function versionLabel() { return S.version ? 'Loom ' + S.version : ''; }
function stalePage() { return !!(S.version && S.bootVersion && S.version !== S.bootVersion); }
function settingsScreen() {
  var alive = true, devices = [], pstate = 'off', upd = null, updTimer = 0, updBusy = false;
  // Stay awake: aw is the Mac's answer; awAt is when it arrived, so the countdown runs on the Mac's clock.
  var aw = null, awAt = 0, awBusy = false, awTimer = 0;
  var body = h('div', { class: 'list', style: 'gap:22px;padding-bottom:24px' });
  setFloat({ label: 'Settings' });
  screenEl.appendChild(h('div', { class: 'scr' }, h('div', { class: 'scroll padtop' }, body)));

  function render() {
    if (!alive) return;
    var prefs = prefsNow();
    clear(body);
    // stay awake (the Mac's lid-closed timer; the same run its menu bar item starts)
    if (aw) {
      var left = aw.until ? aw.until - aw.now - (Date.now() - awAt) : 0;
      var acard = h('div', { class: 'card conn' }, h('div', left > 0 ? { class: 'accent' } : {},
        h('span', { text: left > 0 ? 'Staying awake' : aw.leftover ? 'Lid-close sleep is off' : 'Off' }),
        h('span', { class: 'mono', text: left > 0 ? awLeft(left) + ' left' : '' })));
      var aact = null;
      if (left > 0) aact = h('div', { class: 'note' }, h('button', { class: 'btn', text: 'Stop', disabled: awBusy ? 'disabled' : null, on: { click: function () { awPost({ stop: true }); } } }));
      else if (aw.leftover) aact = h('div', { class: 'note' }, h('button', { class: 'btn', text: 'Restore lid-close sleep', disabled: awBusy ? 'disabled' : null, on: { click: function () { awPost({ restore: true }); } } }));
      else {
        aact = h('div', { class: 'seg', style: 'grid-template-columns:repeat(' + (aw.choices || []).length + ',minmax(0,1fr))' });
        (aw.choices || []).forEach(function (c) { aact.appendChild(h('button', { text: c.label.replace(' minutes', ' min').replace(/ hours?/, ' hr'), disabled: awBusy ? 'disabled' : null, on: { click: function () { awPost({ minutes: c.minutes }); } } })); });
      }
      body.appendChild(h('section', { class: 'setgrp' }, h('h2', { text: 'Stay awake' }), acard, aact,
        h('p', { class: 'note', text: left > 0 ? 'Your Mac keeps running with the lid closed, then sleeps normally again.' : aw.ready ? 'Keep your Mac running with the lid closed for a set time.' : 'Start it once from the Loom menu bar icon on your Mac. After that it works from here.' })));
    }
    // push
    var tcard = h('div', { class: 'card' });
    var pushRow = null;
    if (pstate === 'off') pushRow = ['Notifications are off on this phone', 'Turn them on to get pings from your Mac.', 'Turn on', function () { enablePush().then(function () { toast('Notifications on'); refresh(); }, function (e) { toast(e.message || 'Could not turn on notifications'); }); }];
    else if (pstate === 'needs-install') pushRow = ['Add Loom to your Home Screen', 'iPhone only delivers notifications to the Home Screen app.', null, null];
    else if (pstate === 'denied') pushRow = ['Notifications are blocked', 'Allow them for Loom in the Settings app.', null, null];
    else if (pstate === 'unsupported') pushRow = ['Notifications aren’t available here', 'This browser can’t receive push notifications.', null, null];
    if (pushRow) tcard.appendChild(h('div', { class: 'trow' }, h('div', { class: 'tx' }, h('div', { class: 'a', text: pushRow[0] }), h('div', { class: 'b', text: pushRow[1] })), pushRow[2] ? h('button', { class: 'small neutral', text: pushRow[2], on: { click: pushRow[3] } }) : null));
    TOGGLES.forEach(function (t) {
      var on = !!prefs[t[0]];
      tcard.appendChild(h('div', { class: 'trow' }, h('div', { class: 'tx' }, h('div', { class: 'a', text: t[1] }), h('div', { class: 'b', text: t[2] })),
        h('button', { class: 'sw', role: 'switch', 'aria-checked': on ? 'true' : 'false', 'aria-label': t[1], on: { click: function () {
          var next = Object.assign({}, prefsNow()); next[t[0]] = !on;
          S.me.prefs = next; render();
          api('/m/api/prefs', { method: 'PUT', body: next }).then(function (x) { if (!x.ok) { toast(errText(x, 'Could not save')); } });
        } } }, h('i'))));
    });
    body.appendChild(h('section', { class: 'setgrp' }, h('h2', { text: 'Push notifications' }), tcard));
    // devices
    var dcard = h('div', { class: 'card' });
    devices.forEach(function (d) {
      dcard.appendChild(h('div', { class: 'trow', style: 'padding:12px 14px' },
        h('div', { class: 'tx' }, h('div', { class: 'a' }, d.name || 'Device', d.this ? h('span', { class: 'this', text: 'THIS DEVICE' }) : null), h('div', { class: 'b', text: 'Paired ' + shortDate(d.created_at) + ' · ' + (d.this ? 'active now' : agoWords(d.last_seen_at)) })),
        h('button', { class: 'small', text: d.this ? 'Unpair' : 'Revoke', on: { click: function () {
          confirmSheet(d.this ? 'Unpair this phone?' : 'Revoke ' + (d.name || 'this device') + '?', (d.this ? 'This phone' : (d.name || 'That device')) + ' will no longer reach Loom.', d.this ? 'Unpair' : 'Revoke').then(function (ok) {
            if (!ok) return;
            api('/m/api/devices/revoke', { body: { id: d.id } }).then(function (x) {
              if (!x.ok && x.status !== 401) { toast(errText(x, 'Could not revoke')); return; }
              if (d.this) { dropPush(); S.me = null; stopAll(); showPairing(); return; }
              toast((d.name || 'Device') + ' can no longer reach Loom'); refresh();
            });
          });
        } } })));
    });
    if (!devices.length) dcard.appendChild(h('div', { class: 'empty', text: 'No devices.' }));
    body.appendChild(h('section', { class: 'setgrp' }, h('h2', { text: 'Paired devices' }), dcard, h('p', { class: 'note', text: 'Pair another device from Loom on your Mac: Settings › Devices › Pair a phone.' })));
    // appearance
    var seg = h('div', { class: 'seg' });
    [['system', 'System'], ['light', 'Light'], ['dark', 'Dark']].forEach(function (o) {
      seg.appendChild(h('button', { text: o[1], 'aria-pressed': getTheme() === o[0] ? 'true' : 'false', on: { click: function () { ls('loom.theme', o[0] === 'system' ? null : o[0]); applyTheme(o[0]); render(); } } }));
    });
    body.appendChild(h('section', { class: 'setgrp' }, h('h2', { text: 'Appearance' }), seg));
    // connection
    var host = (S.me && S.me.tailnetHost) || location.host;
    body.appendChild(h('section', { class: 'setgrp' }, h('h2', { text: 'Connection' }),
      h('div', { class: 'card conn' }, h('div', {}, h('span', { text: 'Loom on' }), h('span', { class: 'mono', text: host })), h('div', { class: 'muted' }, h('span', { text: 'Via' }), h('span', { text: location.protocol === 'https:' ? 'Tailscale · HTTPS' : 'Local · HTTP' }))),
      h('div', { class: 'note', style: 'display:flex;align-items:center;gap:10px' }, h('button', { class: 'btn link', style: 'padding:0;height:auto;font-size:15px', text: stalePage() ? 'Reload to update' : 'Reload app', on: { click: hardReload } }), h('span', { class: 'muted mono', style: 'font-size:12px', text: versionLabel() }))));

    // updates: the desktop updater's state, check and restart (same functions as Loom's own Settings)
    var us = upd || {}, ready = us.status === 'ready' && us.ready ? us.ready : null;
    var busy = us.status === 'checking' || us.status === 'downloading' || us.status === 'verifying';
    var utext = us.status === 'applying' ? 'Restarting…'
      : ready ? 'Loom ' + ready.version + ' is ready — Restart to update'
      : us.status === 'checking' ? 'Checking for updates…'
      : us.status === 'downloading' ? 'Downloading' + (us.latest && us.latest.version ? ' ' + us.latest.version : '') + (us.progress != null ? ' · ' + us.progress + '%' : '…')
      : us.status === 'verifying' ? 'Verifying the download…'
      : us.status === 'current' ? 'Loom is up to date'
      : us.status === 'disabled' ? (us.detail || 'Updates are only available in the Loom app.')
      : us.status === 'error' ? (us.detail || 'The last check failed.')
      : upd ? 'Not checked yet' : '…';
    var ucard = h('div', { class: 'card conn' },
      h('div', {}, h('span', { text: 'Version' }), h('span', { class: 'mono', text: S.version || '…' })),
      h('div', ready ? { class: 'accent' } : { class: 'muted' }, h('span', { text: utext })));
    var uact = h('div', { class: 'note', style: 'display:flex;align-items:center;gap:14px' });
    if (ready) uact.appendChild(h('button', { class: 'btn pri', text: 'Restart to update', disabled: us.writable === false || updBusy ? 'disabled' : null, on: { click: applyUpdate } }));
    if (us.status !== 'disabled') uact.appendChild(h('button', { class: 'btn link', style: 'padding:0;height:auto;font-size:15px', text: 'Check for updates', disabled: busy || updBusy || us.status === 'applying' ? 'disabled' : null, on: { click: checkUpdate } }));
    body.appendChild(h('section', { class: 'setgrp' }, h('h2', { text: 'Updates' }), ucard, uact.childNodes.length ? uact : null));
    // How long a request takes, and whose time it is: the Mac's or the network's.
    var ns = netSummary();
    body.appendChild(h('section', { class: 'setgrp' }, h('h2', { text: 'Connection' }), h('div', { class: 'card', style: 'padding:14px;font-size:15px;line-height:1.5' },
      ns ? [h('div', { text: 'A request takes about ' + ns.total + ' ms: ' + ns.app + ' ms on your Mac, ' + ns.net + ' ms on the network.' }), h('div', { class: 'muted', style: 'font-size:13px', text: ns.net > 90 ? 'That network time usually means Tailscale is relaying instead of connecting your phone straight to your Mac.' : 'Typical of the last ' + ns.n + ' requests.' })] : h('div', { class: 'muted', text: 'Measuring…' }))));
  }
  function awLeft(ms) { var m = Math.max(1, Math.ceil(ms / 60000)), hh = Math.floor(m / 60), mm = m % 60; return hh ? (mm ? hh + 'h ' + mm + 'm' : hh + 'h') : mm + 'm'; }
  function awTake(x) { if (x.ok) { aw = x.json; awAt = Date.now(); } }
  function loadAwake() { return api('/m/api/awake').then(function (x) { if (!alive) return; awTake(x); render(); }); }
  function awPost(b) {
    if (awBusy) return;
    awBusy = true; render();
    api('/m/api/awake', { body: b }).then(function (x) {
      awBusy = false;
      if (!alive) return;
      if (!x.ok) toast(errText(x, 'Could not change it'));
      awTake(x); render();
      // A stopped run takes a few seconds to put sleep back; look again once it has.
      if (b.stop) setTimeout(function () { if (alive) loadAwake(); }, 8000);
    });
  }
  // The countdown: repaint every 20 s, and ask the Mac again when the time is up.
  awTimer = setInterval(function () {
    if (!alive || !aw || !aw.until) return;
    if (aw.until - aw.now - (Date.now() - awAt) <= 0) loadAwake(); else render();
  }, 20000);
  function loadUpdate() {
    api('/m/api/update').then(function (x) { if (!alive) return; if (x.ok) upd = x.json.state || null; render(); keepUpdPolling(); });
  }
  function keepUpdPolling() {
    clearTimeout(updTimer);
    var st = upd && upd.status;
    if (alive && (st === 'checking' || st === 'downloading' || st === 'verifying')) updTimer = setTimeout(loadUpdate, 1500);
  }
  function checkUpdate() {
    updBusy = true; render();
    api('/m/api/update/check', { body: {} }).then(function (x) {
      updBusy = false;
      if (!x.ok) toast(errText(x, 'Could not check for updates'));
      else if (x.json.state) upd = x.json.state;
      if (alive) { render(); keepUpdPolling(); }
    });
  }
  function applyUpdate() {
    var v = upd && upd.ready ? upd.ready.version : '';
    confirmSheet('Restart Loom' + (v ? ' ' + v : '') + '?', 'Loom will restart; chats keep running in tmux.', 'Restart').then(function (ok) {
      if (!ok) return;
      updBusy = true; render();
      api('/m/api/update/apply', { body: {} }).then(function (x) {
        updBusy = false;
        if (!x.ok) { toast(errText(x, 'Could not restart Loom')); render(); return; }
        restartWait();
      });
    });
  }
  function refresh() {
    loadUpdate();
    loadAwake();
    api('/m/api/devices').then(function (x) { if (x.ok) devices = x.json.devices || []; render(); });
    pushState().then(function (s) { pstate = s; render(); });
  }
  render(); refresh();
  return { stop: function () { alive = false; clearTimeout(updTimer); clearInterval(awTimer); } };
}

// ---- pairing ---------------------------------------------------------------------
var P = { step: 1, code: '', name: '', id: '', claim: '', err: '', timer: 0 };
function guessName() { var u = navigator.userAgent; return /iPad/.test(u) ? 'iPad' : /iPhone/.test(u) ? 'iPhone' : /Android/.test(u) ? 'Android phone' : 'Phone'; }
function fmtCode(v) {
  var c = String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  return c.length > 4 ? c.slice(0, 4) + '-' + c.slice(4) : c;
}
function showPairing() {
  shellUp = false; S.onSessions = null; hideToast();
  clearInterval(P.timer);
  var saved = null;
  try { saved = JSON.parse(ls('loom.pairing') || 'null'); } catch (e) {}
  if (saved && saved.id && saved.claim && Date.now() - saved.t < 6 * 60000) { P.id = saved.id; P.claim = saved.claim; P.name = saved.name || guessName(); P.step = 3; }
  else { P.id = ''; P.claim = ''; P.step = iosLike() && !standalone() ? 1 : 2; if (!P.name) P.name = guessName(); }
  drawPairing();
  if (P.step === 3) pollPair();
}
function drawPairing() {
  clear(app); hideToast();
  var wrap = h('div', { class: 'pair' });
  wrap.appendChild(h('div', { class: 'bars', 'aria-label': 'Step ' + P.step + ' of 4' }, [1, 2, 3, 4].map(function (n) { return h('span', { class: n <= P.step ? 'on' : '' }); })));
  wrap.appendChild(h('div', { class: 'stepn', text: 'Step ' + P.step + ' of 4' }));
  if (P.step === 1) {
    wrap.appendChild(h('h1', { text: 'Add Loom to your Home Screen' }));
    wrap.appendChild(h('p', { text: 'You scanned the code on your Mac, so Safari is open on Loom. Notifications only work from the Home Screen app, so install it first.' }));
    wrap.appendChild(h('ol', { class: 'steps' },
      h('li', {}, h('span', { class: 'n', text: '1' }), h('span', {}, 'Tap Share ', icon('share'), ' in Safari’s toolbar')),
      h('li', {}, h('span', { class: 'n', text: '2' }), h('span', { text: 'Choose Add to Home Screen' })),
      h('li', {}, h('span', { class: 'n', text: '3' }), h('span', { text: 'Open Loom from the Home Screen' }))));
    wrap.appendChild(h('p', { class: 'fine', text: 'Needs the Tailscale app signed in on this iPhone. Loom is never reachable from the open internet.' }));
    wrap.appendChild(h('div', { class: 'spacer' }));
    wrap.appendChild(h('button', { class: 'btn big pri', style: 'flex:none', text: 'I opened it from the Home Screen', on: { click: function () { P.step = 2; drawPairing(); } } }));
  } else if (P.step === 2) {
    var code = h('input', { class: 'field code', value: P.code, autocomplete: 'one-time-code', autocapitalize: 'characters', autocorrect: 'off', spellcheck: 'false', placeholder: 'XXXX-XXXX', 'aria-label': 'Pairing code' });
    var name = h('input', { class: 'field', value: P.name, autocomplete: 'off', 'aria-label': 'Device name' });
    var err = h('div', { class: 'err', text: P.err });
    var go = h('button', { class: 'btn big pri', style: 'flex:none', text: 'Continue' });
    code.addEventListener('input', function () { var f = fmtCode(code.value); code.value = f; P.code = f; });
    name.addEventListener('input', function () { P.name = name.value; });
    function submit() {
      var c = fmtCode(code.value), n = name.value.trim();
      if (c.replace('-', '').length < 8) { err.textContent = 'Enter the 8-character code from your Mac.'; return; }
      if (!n) { err.textContent = 'Give this device a name.'; return; }
      go.disabled = true; err.textContent = '';
      api('/m/api/pair', { pub: true, body: { code: c, name: n } }).then(function (x) {
        go.disabled = false;
        if (x.ok && x.json.pending_id) {
          P.id = x.json.pending_id; P.claim = x.json.claim; P.name = n; P.err = '';
          ls('loom.pairing', JSON.stringify({ id: P.id, claim: P.claim, name: n, t: Date.now() }));
          P.step = 3; drawPairing(); pollPair();
        } else err.textContent = x.status === 429 ? 'Too many tries. Make a new code on your Mac.' : errText(x, 'That code didn’t work. Check it and try again.');
      });
    }
    go.addEventListener('click', submit);
    code.addEventListener('keydown', function (e) { if (e.key === 'Enter') name.focus(); });
    name.addEventListener('keydown', function (e) { if (e.key === 'Enter') submit(); });
    wrap.appendChild(h('h1', { text: 'Enter the pairing code' }));
    wrap.appendChild(h('p', { text: 'It’s under the QR code on your Mac, in Loom › Settings › Devices › Pair a phone. It expires in 5 minutes.' }));
    wrap.appendChild(h('label', { class: 'field-l' }, 'Pairing code', code));
    wrap.appendChild(h('label', { class: 'field-l' }, 'Name this device', name));
    wrap.appendChild(err);
    wrap.appendChild(h('div', { class: 'spacer' }));
    wrap.appendChild(go);
  } else if (P.step === 3) {
    wrap.appendChild(h('h1', { text: 'Approve on your Mac' }));
    wrap.appendChild(h('p', { text: 'Loom on your Mac is asking whether to trust this phone. Nothing is unlocked until you click Allow there.' }));
    wrap.appendChild(h('div', { class: 'maccard' },
      h('div', { class: 'k', text: 'On your Mac' }),
      h('div', { class: 'q', text: 'Allow “' + P.name + '”?' }),
      h('ul', {}, h('li', { text: 'Read sessions, transcripts and the outbox' }), h('li', { text: 'Reply to and interrupt Claude sessions' }), h('li', { text: 'Send outbox drafts as you' }), h('li', { text: 'No terminals, shells or settings' }))));
    wrap.appendChild(h('div', { class: 'waiting', id: 'pairwait' }, h('span', { class: 'dot accent' }), h('span', { text: 'Waiting for approval…' })));
    wrap.appendChild(h('div', { class: 'err', id: 'pairerr', text: P.err }));
    wrap.appendChild(h('div', { class: 'spacer' }));
    wrap.appendChild(h('button', { class: 'btn big', style: 'flex:none', text: 'Cancel', on: { click: function () { clearInterval(P.timer); ls('loom.pairing', null); P.step = 2; P.err = ''; drawPairing(); } } }));
  } else {
    var can = pushSupported() && !(iosLike() && !standalone()) && (typeof Notification === 'undefined' || Notification.permission !== 'denied');
    wrap.appendChild(h('h1', { text: 'Turn on notifications' }));
    wrap.appendChild(h('p', { text: 'Loom pings this phone when a session needs you, only while you’re away from your Mac. You can change each kind later in Settings.' }));
    wrap.appendChild(h('div', { class: 'push-prev' }, h('span', { class: 'app', text: 'L' }),
      h('div', { style: 'flex:1;min-width:0' }, h('div', { class: 't' }, h('span', { text: 'LOOM' }), h('span', { text: 'now' })), h('div', { class: 'h', text: 'Your turn: ACH prenote retry' }), h('div', { class: 'bdy', text: 'blue-vanilla · Tests are green. Stage it, or keep going on R01?' }))));
    if (!can) wrap.appendChild(h('p', { class: 'fine', text: pushSupported() ? 'Notifications are blocked or not available in this browser. You can turn them on later in Settings.' : 'Add Loom to your Home Screen to get notifications. You can turn them on later in Settings.' }));
    var perr = h('div', { class: 'err' });
    wrap.appendChild(perr);
    wrap.appendChild(h('div', { class: 'spacer' }));
    if (can) wrap.appendChild(h('button', { class: 'btn big pri', style: 'flex:none', text: 'Turn on notifications', on: { click: function () { enablePush().then(finish, function (e) { perr.textContent = e && e.message || 'Could not turn on notifications'; }); } } }));
    wrap.appendChild(h('button', { class: 'btn link', style: 'height:44px;font-size:16px', text: can ? 'Not now' : 'Continue', on: { click: finish } }));
  }
  app.appendChild(wrap);
}
function pollPair() {
  clearInterval(P.timer);
  function check() {
    api('/m/api/pair/status?id=' + encodeURIComponent(P.id) + '&claim=' + encodeURIComponent(P.claim), { pub: true }).then(function (x) {
      if (P.step !== 3) return;
      var st = x.json && x.json.state;
      if (x.status === 404 || st === 'expired' || st === 'denied') {
        clearInterval(P.timer); ls('loom.pairing', null);
        P.err = st === 'denied' ? 'Your Mac denied that request.' : 'That request expired. Make a new code on your Mac and try again.';
        P.step = 2; drawPairing();
      } else if (st === 'approved') {
        clearInterval(P.timer); ls('loom.pairing', null);
        api('/m/api/me', { pub: true }).then(function (m) {
          if (m.ok) { S.me = m.json; P.step = 4; P.err = ''; drawPairing(); }
          else { P.err = 'Approved, but this phone couldn’t sign in. Try pairing again.'; P.step = 2; drawPairing(); }
        });
      }
    });
  }
  P.timer = setInterval(check, 2000);
  check();
}
function finish() { P.step = 1; toast0('Paired. You’re all set.'); startApp(); }
var pendingToast = '';
function toast0(m) { pendingToast = m; }

// ---- offline ---------------------------------------------------------------------
// status 0: nothing answered (the Mac is asleep or off, or Tailscale is off on one side).
// 502-504: Tailscale on the Mac answered but nothing listens behind it, so Loom isn't running.
// When Loom isn't running, the Mac's keeper (src/mobile/keeper.ts, its own tailscale serve
// path /m/wake/) may still answer: then the screen offers Start Loom. No keeper (404, or a
// 502 from serve with nothing behind it) leaves the plain text.
var offlineSeq = 0;
function showOffline(status) {
  shellUp = false; clear(app);
  var seq = ++offlineSeq;
  var gw = status === 502 || status === 503 || status === 504;
  var head = gw ? 'Loom isn’t running on your Mac' : 'Can’t reach your Mac';
  var body = gw ? 'Your Mac is reachable over Tailscale, but Loom isn’t answering. It may have quit or crashed. Open Loom on the Mac, then try again.'
    : status ? 'Loom answered with an error (' + status + '). Try again in a moment.'
    : 'Nothing answered. The Mac may be asleep or off, or Tailscale is off on this phone or the Mac.';
  var p = h('p', { text: body });
  var retry = h('button', { class: 'btn pri', text: 'Try again', on: { click: boot } });
  var actions = h('div', { class: 'wake-actions' }, retry);
  app.appendChild(h('div', { class: 'center' }, h('h1', { text: head }), p, actions));
  if (!gw) return;
  api('/m/wake/status', { pub: true }).then(function (r) {
    if (seq !== offlineSeq || !r.ok || !r.json || typeof r.json.loom !== 'string') return;
    if (r.json.loom === 'running') return boot();
    p.textContent = 'Your Mac is reachable over Tailscale, but Loom isn’t running. You can start it from here.';
    var start = h('button', { class: 'btn pri', text: 'Start Loom' });
    start.addEventListener('click', function () { wakeLoom(seq, start, p); });
    retry.className = 'btn';
    actions.insertBefore(start, retry);
  });
}
function wakeLoom(seq, btn, p) {
  btn.disabled = true; btn.textContent = 'Starting…';
  p.textContent = 'Opening Loom on your Mac. This can take up to a minute.';
  function failed(msg) {
    if (seq !== offlineSeq) return;
    btn.disabled = false; btn.textContent = 'Start Loom';
    p.textContent = msg;
  }
  api('/m/wake/start', { method: 'POST', pub: true }).then(function (r) {
    if (seq !== offlineSeq) return;
    if (r.status === 401) return failed('This phone isn’t paired with Loom on this Mac, so it can’t start it. Open Loom on the Mac instead.');
    if (r.status === 429) return failed('Too many tries. Wait a few minutes, then try again.');
    // 504 (opened, not up yet) or a dropped request (0): Loom may still be on its way, so keep
    // checking for another minute before calling it a failure.
    var slow = r.status === 504 || r.status === 0;
    if (!r.ok && !slow) return failed(errText(r, 'Loom didn’t start') + '. Try again, or open Loom on the Mac.');
    if (slow) p.textContent = 'Loom is taking a while to open. Still waiting…';
    // Poll the app's own door until it lets us in.
    var tries = slow ? -40 : 0;
    (function check() {
      if (seq !== offlineSeq) return;
      api('/m/api/me', { pub: true }).then(function (m) {
        if (seq !== offlineSeq) return;
        if (m.ok || m.status === 401) return boot();
        if (++tries >= 20) return failed('Loom started but isn’t answering the phone yet. Try again in a moment.');
        setTimeout(check, 1500);
      });
    })();
  });
}

// ---- search ----------------------------------------------------------------------
// Chats from the board and the whole archive. "Smart" sends the words to Haiku on the Mac, which
// picks the chat you describe. The last search is kept so Back from a chat returns to its results.
var SEARCH = { q: '', smart: true, res: null };
function searchScreen() {
  var inp = h('input', { class: 'sinput', type: 'search', placeholder: 'Describe the chat you want', enterkeyhint: 'search', autocomplete: 'off', autocapitalize: 'off', 'aria-label': 'Search chats' });
  inp.value = SEARCH.q;
  var smartBtn = h('button', { class: 'btn stog', role: 'switch' });
  var goBtn = h('button', { class: 'btn pri', text: 'Search' });
  var out = h('div', { class: 'list' });
  var scroller = h('div', { class: 'scroll noover' }, out);
  setFloat({ label: 'Search' });
  screenEl.appendChild(h('div', { class: 'scr padtop' },
    h('div', { class: 'sbar' }, inp, goBtn),
    h('div', { class: 'sopts' }, smartBtn, h('span', { class: 'shint', id: 'shint' })),
    scroller));
  var alive = true, seq = 0;
  function paintToggle() {
    smartBtn.setAttribute('aria-checked', SEARCH.smart ? 'true' : 'false');
    smartBtn.textContent = SEARCH.smart ? '✦ Smart' : 'Keywords';
    document.getElementById('shint').textContent = SEARCH.smart ? 'Describe it in plain words. Takes a few seconds.' : 'Matches words in titles and chat text.';
  }
  function paint() {
    clear(out);
    var r = SEARCH.res;
    if (!r) return;
    if (r.busy) { out.appendChild(h('div', { class: 'empty' }, loadingRow(SEARCH.smart ? 'Asking Claude…' : 'Searching…'))); return; }
    if (r.error) { out.appendChild(h('div', { class: 'empty', text: r.error })); return; }
    if (r.note) out.appendChild(h('div', { class: 'snote', text: r.note }));
    if (!r.results.length) { out.appendChild(h('div', { class: 'empty', text: 'No chats found.' })); return; }
    var card = h('div', { class: 'card' });
    r.results.forEach(function (x) {
      card.appendChild(h('button', { class: 'srow', 'data-key': x.key, on: { click: function () { location.hash = '#s=' + encodeURIComponent(x.key); } } },
        h('span', { class: 'sbody' },
          h('span', { class: 'sline' }, h('span', { class: 'stopic', text: x.title || x.session_id }), h('span', { class: 'sage', text: x.date ? shortDate(x.date) : '' })),
          h('span', { class: 'smeta' }, x.project ? h('span', { class: 'pill', text: x.project }) : null, x.board ? h('span', { text: 'on your board' }) : null),
          x.reason ? h('span', { class: 'stail why', text: x.reason }) : null,
          x.snippet ? h('span', { class: 'stail', text: x.snippet }) : null)));
    });
    out.appendChild(card);
  }
  function run() {
    var q = inp.value.trim();
    SEARCH.q = q;
    if (!q) { SEARCH.res = null; paint(); return; }
    var mine = ++seq;
    SEARCH.res = { busy: true };
    paint();
    inp.blur();
    api('/m/api/search?smart=' + (SEARCH.smart ? '1' : '0') + '&q=' + encodeURIComponent(q)).then(function (x) {
      if (!alive || mine !== seq) return;
      SEARCH.res = x.ok ? { results: x.json.results || [], note: x.json.note || '' } : { error: errText(x, 'Search failed') };
      paint();
    });
  }
  smartBtn.addEventListener('click', function () { SEARCH.smart = !SEARCH.smart; paintToggle(); if (inp.value.trim()) run(); });
  goBtn.addEventListener('click', run);
  inp.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); run(); } });
  paintToggle(); paint();
  if (!SEARCH.res) setTimeout(function () { if (alive) inp.focus(); }, 50);
  return { stop: function () { alive = false; seq++; } };
}

// ---- boot ------------------------------------------------------------------------
var SCREENS = { chat: chatHomeScreen, new: newChatScreen, search: searchScreen, detail: detailScreen, outbox: outboxScreen, items: itemsScreen, launch: launchScreen, settings: settingsScreen };
function startApp() {
  buildShell();
  stopPollsOnly();
  poll(loadSessions, 5000);
  registerSw().catch(function () {});
  route();
  if (pendingToast) { toast(pendingToast); pendingToast = ''; }
}
function stopPollsOnly() { pollers.forEach(function (p) { p.stop(); }); pollers = []; }
window.addEventListener('hashchange', route);
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', function (e) {
    var d = e.data;
    if (d && d.type === 'nav' && typeof d.url === 'string') { var i = d.url.indexOf('#'); location.hash = i >= 0 ? d.url.slice(i) : '#sessions'; }
  });
}
function boot() {
  applyTheme(getTheme());
  api('/m/api/me', { pub: true }).then(function (r) {
    if (r.status === 401) return showPairing();
    if (!r.ok) return showOffline(r.status);
    S.me = r.json; S.bootVersion = S.version = r.json.version || ''; startApp();
  });
}
boot();
})();
`;
