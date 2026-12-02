/* ============================================================
   sw.js — تشغيل المكتبة بالكامل بدون إنترنت (PWA)
   ============================================================
   الكاشات:
   - SHELL   : الصفحة الرئيسية + sites.json + الأيقونات (بيتجدد مع كل إصدار)
   - CONTENT : ملفات الدروس والصور (ثابت عبر الإصدارات عشان مايتنزلش تاني)
   - RUNTIME : المكتبات والخطوط الخارجية (Supabase, jsPDF, Google Fonts...)
   - DATA    : آخر نسخة من بيانات Supabase وملفات المجتمع اللي اتفتحت
   ============================================================ */
const VERSION = "v8";
const SHELL = "library-shell-" + VERSION;
const CONTENT = "library-content";
const RUNTIME = "library-runtime";
const DATA = "library-data";
const KEEP = [SHELL, CONTENT, RUNTIME, DATA];

const BASE = new URL("./", self.registration.scope).href;
const BASE_PATH = new URL(BASE).pathname;
const abs = p => new URL(p, BASE).href;
const INDEX_URL = abs("index.html");
const SITES_URL = abs("sites.json");
const META_URL = abs("__offline-meta__");
const SHELL_URLS = [
  INDEX_URL, SITES_URL, abs("manifest.json"),
  abs("icons/icon-192.png"), abs("icons/icon-512.png"), abs("icons/icon-maskable-512.png")
];

// مواقع مالهاش معنى بدون نت أو مش عايزين نخزنها
const NEVER_CACHE_HOSTS = /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com|googlevideo\.com|t\.me|telegram\.org|mellow\.tel|api\.github\.com|github\.com|translate\.googleapis\.com|mymemory\.translated\.net|wa\.me|whatsapp\.com|facebook\.com)$/i;
const STATIC_HOSTS = /(^|\.)(fonts\.googleapis\.com|fonts\.gstatic\.com|cdn\.jsdelivr\.net|cdnjs\.cloudflare\.com|unpkg\.com|api\.qrserver\.com)$/i;

/* ---------------- أدوات مساعدة ---------------- */
const sameOrigin = u => new URL(u).origin === self.location.origin;
const isHtmlUrl = u => /\.html?$/i.test(new URL(u).pathname);
const withTimeout = (p, ms) => new Promise((res, rej) => {
  const t = setTimeout(() => rej(new Error("timeout")), ms);
  p.then(v => { clearTimeout(t); res(v); }, e => { clearTimeout(t); rej(e); });
});
const cacheNameFor = u => SHELL_URLS.includes(u) ? SHELL : (sameOrigin(u) ? CONTENT : RUNTIME);

async function broadcast(msg) {
  const list = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  list.forEach(c => c.postMessage(msg));
}

async function pool(items, size, fn) {
  let i = 0;
  const workers = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (i < items.length) { const item = items[i++]; await fn(item); }
  });
  await Promise.all(workers);
}

// cors أولًا (عشان نقدر نقرأ المحتوى ومانستهلكش مساحة الـopaque)، وبعدين no-cors
async function fetchExternal(url) {
  try { const r = await fetch(url, { mode: "cors", credentials: "omit" }); if (r.ok) return r; } catch (e) {}
  try { const r = await fetch(url, { mode: "no-cors" }); if (r.ok || r.type === "opaque") return r; } catch (e) {}
  return null;
}
async function fetchAny(url) {
  if (!sameOrigin(url)) return fetchExternal(url);
  try { const r = await fetch(url); return r.ok ? r : null; } catch (e) { return null; }
}

/* ---------------- استخراج اعتماديات الدرس (خطوط، سكربتات، صور) ---------------- */
function cleanUrl(raw, baseUrl) {
  if (!raw) return null;
  raw = raw.trim().replace(/&amp;/g, "&");
  if (!raw || /^(data:|blob:|javascript:|mailto:|tel:|#|about:)/i.test(raw)) return null;
  if (/\$\{|\{\{|["'`]|\s/.test(raw)) return null; // قوالب JS مش روابط حقيقية
  try {
    const u = new URL(raw, baseUrl);
    if (!/^https?:$/.test(u.protocol) || NEVER_CACHE_HOSTS.test(u.hostname) || u.hostname.endsWith(".supabase.co")) return null;
    u.hash = "";
    return u.href;
  } catch (e) { return null; }
}
function cssDeps(css, baseUrl) {
  const out = new Set();
  for (const m of css.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/gi)) { const u = cleanUrl(m[1], baseUrl); if (u) out.add(u); }
  for (const m of css.matchAll(/@import\s+["']([^"']+)["']/gi)) { const u = cleanUrl(m[1], baseUrl); if (u) out.add(u); }
  return out;
}
function htmlDeps(html, baseUrl) {
  const out = new Set();
  const add = raw => { const u = cleanUrl(raw, baseUrl); if (u) out.add(u); };
  for (const m of html.matchAll(/<script\b[^>]*?\bsrc\s*=\s*["']([^"']+)["']/gi)) add(m[1]);
  for (const m of html.matchAll(/<link\b[^>]*>/gi)) {
    const tag = m[0];
    const rel = (tag.match(/\brel\s*=\s*["']([^"']+)["']/i) || [])[1] || "";
    if (!/stylesheet|icon|preload|modulepreload/i.test(rel)) continue; // preconnect مش ملف
    add((tag.match(/\bhref\s*=\s*["']([^"']+)["']/i) || [])[1]);
  }
  for (const m of html.matchAll(/<(?:img|source|audio|video|embed)\b[^>]*?\bsrc\s*=\s*["']([^"']+)["']/gi)) add(m[1]);
  for (const m of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) cssDeps(m[1], baseUrl).forEach(u => out.add(u));
  return out;
}

/* ---------------- بيانات وصفية (أي ملفات اتحللت اعتمادياتها) ---------------- */
async function readMeta() {
  try { const r = await (await caches.open(CONTENT)).match(META_URL); if (r) return await r.json(); } catch (e) {}
  return { deps: {}, lastCheck: 0 };
}
async function writeMeta(meta) {
  const c = await caches.open(CONTENT);
  await c.put(META_URL, new Response(JSON.stringify(meta), { headers: { "Content-Type": "application/json" } }));
}

// يخزن ملف + (لو HTML أو CSS) كل الملفات اللي بيعتمد عليها
async function cacheWithDeps(url, meta, seen = new Set(), depth = 0) {
  if (seen.has(url)) return; seen.add(url);
  const cache = await caches.open(cacheNameFor(url));
  let res = await cache.match(url, { ignoreVary: true });
  if (!res) {
    res = await fetchAny(url);
    if (!res) throw new Error("fetch failed: " + url);
    await cache.put(url, res.clone());
  }
  await cacheDepsOf(url, res, meta, seen, depth);
}
async function cacheDepsOf(url, res, meta, seen, depth) {
  if (res.type === "opaque" || depth > 2) return;
  const ct = (res.headers.get("content-type") || "").toLowerCase();
  const isHtml = ct.includes("html") || isHtmlUrl(url);
  const isCss = ct.includes("css") || /fonts\.googleapis\.com\/css/.test(url) || /\.css$/i.test(new URL(url).pathname);
  if (!isHtml && !isCss) return;
  if (isHtml && meta.deps[url]) return;
  const text = await res.clone().text();
  const deps = isHtml ? htmlDeps(text, url) : cssDeps(text, url);
  await pool([...deps], 4, d => cacheWithDeps(d, meta, seen, depth + 1).catch(() => {}));
  if (isHtml) meta.deps[url] = 1;
}

// تحديث خفيف للدروس المخزنة: طلب مشروط (ETag) → 304 لو مفيش تغيير
async function revalidate(url, meta) {
  const cache = await caches.open(cacheNameFor(url));
  const old = await cache.match(url);
  if (!old || old.type === "opaque") return;
  const headers = {};
  const etag = old.headers.get("etag"), lm = old.headers.get("last-modified");
  if (etag) headers["If-None-Match"] = etag; else if (lm) headers["If-Modified-Since"] = lm; else return;
  try {
    const r = await fetch(url, { headers, cache: "no-store", mode: sameOrigin(url) ? "same-origin" : "cors" });
    if (r.status === 200) {
      await cache.put(url, r.clone());
      delete meta.deps[url];
      await cacheDepsOf(url, r, meta, new Set([url]), 0);
    }
  } catch (e) {}
}

/* ---------------- التثبيت والتفعيل ---------------- */
self.addEventListener("install", e => {
  e.waitUntil((async () => {
    const shell = await caches.open(SHELL);
    // الصفحة الرئيسية بنجيبها من "./" عشان تشتغل على أي استضافة
    try { const r = await fetch(BASE, { cache: "reload" }); if (r.ok && !r.redirected) await shell.put(INDEX_URL, r.clone()); } catch (e) {}
    await Promise.all(SHELL_URLS.filter(u => u !== INDEX_URL).map(async u => {
      try { const r = await fetch(u, { cache: "reload" }); if (r.ok) await shell.put(u, r); } catch (e) {}
    }));
    // مكتبات وخطوط الصفحة الرئيسية (Supabase + Google Fonts)
    try {
      const idx = await shell.match(INDEX_URL);
      if (idx) { const meta = await readMeta(); delete meta.deps[INDEX_URL]; await cacheDepsOf(INDEX_URL, idx, meta, new Set([INDEX_URL]), 0); await writeMeta(meta); }
    } catch (e) {}
    await self.skipWaiting();
  })());
});

// حذف كاشات الإصدارات القديمة بعد نقل الدروس اللي فيها (بدل ما تتنزل من جديد)
async function cleanupOldCaches() {
  const keys = await caches.keys();
  const content = await caches.open(CONTENT);
  for (const k of keys) {
    if (KEEP.includes(k)) continue;
    if (k.startsWith("library-")) {
      try {
        const old = await caches.open(k);
        for (const req of await old.keys()) {
          const u = new URL(req.url);
          if (u.origin !== self.location.origin) continue;
          const rel = u.pathname.slice(BASE_PATH.length);
          // الدروس والصور بس — مش index.html (الإصدار القديم كان ممكن يكتب فوقه بدرس)
          if (!/^(courses|icons|%D9%85%D9%84%D9%81%D8%A7%D8%AA)/.test(rel)) continue;
          if (await content.match(req)) continue;
          const r = await old.match(req); if (r) await content.put(req, r);
        }
      } catch (err) {}
    }
    await caches.delete(k);
  }
}

self.addEventListener("activate", e => {
  e.waitUntil((async () => {
    await cleanupOldCaches();
    if (self.registration.navigationPreload) { try { await self.registration.navigationPreload.disable(); } catch (err) {} }
    await self.clients.claim();
  })());
});

/* ---------------- رسائل من الصفحة ---------------- */
let precacheRun = null;
async function precacheAll(urls) {
  await cleanupOldCaches().catch(() => {});
  const meta = await readMeta();
  const list = [...new Set(urls.filter(Boolean))].filter(u => { try { return /^https?:/.test(new URL(u).protocol); } catch (e) { return false; } });
  const todo = [], cached = [];
  for (const u of list) {
    const hit = await caches.match(u, { ignoreVary: true });
    if (!hit || (isHtmlUrl(u) && !meta.deps[u])) todo.push(u); else cached.push(u);
  }
  const total = todo.length; let done = 0, failed = 0;
  if (total) broadcast({ type: "OFFLINE_PROGRESS", done, total });
  await pool(todo, 4, async u => {
    try { await cacheWithDeps(u, meta); } catch (e) { failed++; }
    done++;
    broadcast({ type: "OFFLINE_PROGRESS", done, total });
    if (done % 5 === 0) writeMeta(meta).catch(() => {});
  });
  // مرة كل نص ساعة: نشوف لو فيه دروس اتعدلت على السيرفر
  if (Date.now() - (meta.lastCheck || 0) > 30 * 60 * 1000) {
    meta.lastCheck = Date.now();
    await pool(cached, 3, u => revalidate(u, meta));
  }
  await writeMeta(meta);
  broadcast({ type: "OFFLINE_READY", total: list.length, fresh: total, failed });
}

self.addEventListener("message", e => {
  const d = e.data || {};
  if (d.type === "PRECACHE_URLS" && Array.isArray(d.urls)) {
    if (!precacheRun) precacheRun = precacheAll(d.urls).catch(() => {}).finally(() => { precacheRun = null; });
    e.waitUntil(precacheRun);
  } else if (d.type === "CLEAR_USER_DATA") {
    e.waitUntil(caches.delete(DATA));
  }
});

/* ---------------- استراتيجيات الطلبات ---------------- */
function offlinePage() {
  const html = `<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>غير متصل</title><body style="font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;margin:0;background:#efece2;color:#201f1b;text-align:center;padding:20px">
<div><div style="font-size:48px">📴</div><h2 style="margin:8px 0">الصفحة دي لسه مش متحفظة بدون إنترنت</h2>
<p style="color:#6f6a5a">افتح التطبيق وأنت متصل مرة واحدة، وهيتحفظ كل المحتوى تلقائيًا.</p></div></body></html>`;
  return new Response(html, { status: 503, headers: { "Content-Type": "text/html; charset=utf-8" } });
}

// الصفحة الرئيسية وsites.json: الشبكة أولًا (بمهلة) عشان التحديثات تظهر، والكاش لو مفيش نت أو النت بطيء
async function networkFirstFixedKey(e, key, ms, fallback) {
  const cache = await caches.open(SHELL);
  const net = fetch(e.request).then(r => {
    if (r.ok && r.type === "basic" && !r.redirected) cache.put(key, r.clone()).catch(() => {});
    return r;
  });
  e.waitUntil(net.catch(() => {}));
  try {
    return await withTimeout(net, ms);
  } catch (err) {
    const hit = await cache.match(key) || await caches.match(key);
    if (hit) return hit;
    try { return await net; } catch (err2) { return fallback(); }
  }
}

// بيانات Supabase وملفات المجتمع: الشبكة أولًا، وآخر نسخة محفوظة وقت انقطاع النت
async function networkFirst(e, cacheName, ms) {
  const cache = await caches.open(cacheName);
  const net = fetch(e.request).then(r => {
    if (r.status === 200) cache.put(e.request, r.clone()).catch(() => {});
    return r;
  });
  e.waitUntil(net.catch(() => {}));
  try {
    return await withTimeout(net, ms);
  } catch (err) {
    const hit = await cache.match(e.request, { ignoreVary: true });
    if (hit) return hit;
    try { return await net; } catch (err2) { return Response.error(); }
  }
}

// ملفات الموقع (دروس، صور): من الكاش فورًا + تحديث في الخلفية
async function staleWhileRevalidate(e) {
  const req = e.request;
  const isNav = req.mode === "navigate";
  const cache = await caches.open(cacheNameFor(req.url));
  const hit = await cache.match(req, { ignoreVary: true }) || await caches.match(req, { ignoreSearch: isNav, ignoreVary: true });
  const refresh = fetch(req).then(r => {
    if (r.status === 200 && r.type === "basic" && !r.redirected) cache.put(req, r.clone()).catch(() => {});
    return r;
  });
  if (hit) { e.waitUntil(refresh.catch(() => {})); return hit; }
  try { return await refresh; } catch (err) { return isNav ? offlinePage() : Response.error(); }
}

// مكتبات وخطوط خارجية
async function cacheFirstExternal(e) {
  const req = e.request;
  const cache = await caches.open(RUNTIME);
  const hit = await cache.match(req, { ignoreVary: true });
  const usable = hit && !(hit.type === "opaque" && req.mode === "cors");
  const update = async () => {
    let r = null;
    if (req.mode === "no-cors") r = await fetchExternal(req.url);
    else { const x = await fetch(req); r = (x.ok || x.type === "opaque") ? x : null; if (!r) return x; }
    if (r) cache.put(req.url, r.clone()).catch(() => {});
    return r || Response.error();
  };
  if (usable) {
    // السكربتات والـCSS بتتحدث في الخلفية، الخطوط والصور ثابتة
    if (navigator.onLine && (req.destination === "script" || req.destination === "style")) e.waitUntil(update().catch(() => {}));
    return hit;
  }
  try { return await update(); } catch (err) { return Response.error(); }
}

self.addEventListener("fetch", e => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (!/^https?:$/.test(url.protocol)) return;
  if (req.headers.has("range")) return; // فيديو/صوت بأجزاء: نسيبه للمتصفح

  // Supabase: البيانات والملفات بس — تسجيل الدخول والـrealtime دايمًا من الشبكة
  if (url.hostname.endsWith(".supabase.co")) {
    if (url.pathname.startsWith("/rest/v1/") || url.pathname.startsWith("/storage/v1/")) e.respondWith(networkFirst(e, DATA, 8000));
    return;
  }
  if (url.hostname === "raw.githubusercontent.com") { e.respondWith(networkFirst(e, DATA, 15000)); return; }
  if (NEVER_CACHE_HOSTS.test(url.hostname)) return;

  if (url.origin === self.location.origin) {
    if (url.pathname.endsWith("/admin.html") || url.pathname.endsWith("/sw.js")) return;
    if (url.href.split("?")[0] === SITES_URL) {
      e.respondWith(networkFirstFixedKey(e, SITES_URL, 4000, () => new Response("{}", { status: 503, headers: { "Content-Type": "application/json" } })));
      return;
    }
    // الصفحة الرئيسية بس (مش الدروس اللي بتتفتح جوه iframe)
    if (req.mode === "navigate" && (url.pathname === BASE_PATH || url.pathname === BASE_PATH + "index.html")) {
      e.respondWith(networkFirstFixedKey(e, INDEX_URL, 3500, offlinePage));
      return;
    }
    e.respondWith(staleWhileRevalidate(e));
    return;
  }

  if (["script", "style", "font", "image"].includes(req.destination) || STATIC_HOSTS.test(url.hostname)) {
    e.respondWith(cacheFirstExternal(e));
  }
});
