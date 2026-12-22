'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const CONFIG_PATH = path.join(ROOT, 'config.json');
const ENV_PATH = path.join(ROOT, '.env');
const SEEN_PATH = path.join(ROOT, 'data', 'seen.json');
const ARGS = new Set(process.argv.slice(2));
const RUN_ONCE = ARGS.has('--once');
const DRY_RUN = ARGS.has('--dry-run');
const TEST_TG = ARGS.has('--test');

const startedAt = Date.now();
let totalSent = 0;
let lastScanAt = null;
let scanning = false;
let tgOffset = 0;

function loadEnv() {
  const env = {};
  if (fs.existsSync(ENV_PATH)) {
    for (const line of fs.readFileSync(ENV_PATH, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '').trim();
    }
  }
  return {
    token: process.env.TELEGRAM_BOT_TOKEN || env.TELEGRAM_BOT_TOKEN || '',
    chatId: process.env.TELEGRAM_CHAT_ID || env.TELEGRAM_CHAT_ID || '',
  };
}

function loadConfig() {
  return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
}

function loadSeen() {
  try {
    const raw = JSON.parse(fs.readFileSync(SEEN_PATH, 'utf8'));
    return new Set(Array.isArray(raw) ? raw : []);
  } catch {
    return new Set();
  }
}

function saveSeen(seenSet) {
  fs.mkdirSync(path.dirname(SEEN_PATH), { recursive: true });
  fs.writeFileSync(SEEN_PATH, JSON.stringify([...seenSet].slice(-4000), null, 2), 'utf8');
}

function stripTags(str) {
  return String(str || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function parseNetscapeOrHeaderCookie(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  if (!text.includes('\t')) return text;
  const pairs = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const cols = line.split('\t');
    if (cols.length >= 7) pairs.push(`${cols[5]}=${cols[6]}`);
  }
  return pairs.join('; ');
}

function parseRssOrAtom(xml) {
  const items = [];
  const entryRe = /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi;
  let m;
  while ((m = entryRe.exec(xml)) !== null) {
    const b = m[1];
    const title = stripTags((b.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1]);
    const link = (b.match(/<link[^>]*href=["']([^"']+)["']/i) || [])[1] || '';
    const content = stripTags((b.match(/<content[^>]*>([\s\S]*?)<\/content>/i) || [])[1]);
    const id = stripTags((b.match(/<id[^>]*>([\s\S]*?)<\/id>/i) || [])[1]) || link;
    if (title && link) items.push({ id, title, link, summary: content.slice(0, 500) });
  }
  if (items.length > 0) return items;

  const itemRe = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  while ((m = itemRe.exec(xml)) !== null) {
    const b = m[1];
    const title = stripTags((b.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1]);
    const link = stripTags((b.match(/<link[^>]*>([\s\S]*?)<\/link>/i) || [])[1]);
    const desc = stripTags((b.match(/<description[^>]*>([\s\S]*?)<\/description>/i) || [])[1]);
    const id = stripTags((b.match(/<guid[^>]*>([\s\S]*?)<\/guid>/i) || [])[1]) || link;
    if (title && link) items.push({ id, title, link, summary: desc.slice(0, 500) });
  }
  return items;
}

function parseHtmlLinks(html, baseUrl) {
  const items = [];
  const seenLocal = new Set();
  const re = /<a\b[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    let href = m[1].trim();
    const title = stripTags(m[2]);
    if (title.length < 16 || title.length > 180) continue;
    if (/^(javascript:|mailto:)/i.test(href)) continue;
    try { href = new URL(href, baseUrl).toString(); } catch { continue; }
    if (seenLocal.has(href)) continue;
    seenLocal.add(href);
    items.push({ id: href, title, link: href, summary: '' });
  }
  return items;
}

function isBlocked(html, status) {
  if (status === 401 || status === 403 || status === 429) return `HTTP ${status} (giriş gerekli veya limit)`;
  const lower = String(html || '').toLowerCase();
  if (lower.includes('cf-turnstile') || lower.includes('challenge-platform') || lower.includes('verify you are human')) {
    return 'CAPTCHA / anti-bot doğrulaması tespit edildi — atlandı';
  }
  return '';
}

function estimateDifficulty(lead) {
  const b = lead.bids ?? 99;
  const hay = `${lead.title} ${lead.summary}`.toLowerCase();
  if (b <= 18 && /(landing page|chrome extension|excel|google sheets|telegram bot|script|scraper)/i.test(hay)) {
    return '🟢 KOLAY • Hızlı Teslim (~1–3 saat)';
  }
  if (b <= 35) return '🟡 ORTA • İncelenebilir (~yarım–1 gün)';
  return '🟠 KALABALIK • Hızlı demo fark yaratır';
}

function scoreItem(item, cfg) {
  const hay = `${item.title} ${item.summary}`.toLowerCase();
  for (const ex of cfg.excludeWords || []) {
    if (ex && hay.includes(ex.toLowerCase())) return { score: 0, matched: [] };
  }
  if (Array.isArray(cfg.excludeCurrencies) && item.currencyCode && cfg.excludeCurrencies.includes(item.currencyCode)) {
    return { score: 0, matched: [] };
  }
  if (cfg.maxBids && item.bids != null && item.bids > cfg.maxBids) return { score: 0, matched: [] };
  if (cfg.maxBudget && item.budgetMax > 0 && ['USD', 'EUR', 'GBP', 'CAD', 'AUD', 'NZD'].includes(item.currencyCode) && item.budgetMax > cfg.maxBudget) {
    return { score: 0, matched: [] };
  }

  let score = 0;
  const matched = [];
  for (const kw of cfg.keywords || []) {
    const k = kw.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(^|[^a-zçğıöşü0-9])${k}([^a-zçğıöşü0-9]|$)`, 'i');
    if (re.test(hay)) {
      matched.push(kw);
      score += re.test(item.title) ? 20 : 12;
    }
  }
  if (item.bids != null && item.bids <= 15) {
    score += 12;
    matched.push('az teklif');
  }
  if (item.budgetMax >= 25 && item.budgetMax <= (cfg.maxBudget || 260)) {
    score += 10;
  }
  return { score: Math.min(100, score), matched: [...new Set(matched)].slice(0, 6) };
}

async function fetchSource(source) {
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) TalepAvcisi/2.0',
    'Accept': source.type === 'freelancer' ? 'application/json' : 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7',
  };
  if (source.cookieFile) {
    const fullPath = path.join(ROOT, source.cookieFile);
    if (!fs.existsSync(fullPath)) return [];
    const cookieHeader = parseNetscapeOrHeaderCookie(fs.readFileSync(fullPath, 'utf8'));
    if (!cookieHeader) return [];
    headers['Cookie'] = cookieHeader;
  }

  const res = await fetch(source.url, { headers, signal: AbortSignal.timeout(15000) });
  if (source.type === 'freelancer') {
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    const projects = json?.result?.projects || [];
    return projects.map((p) => {
      const curr = p.currency?.sign || '$';
      const code = p.currency?.code || '';
      const minB = p.budget?.minimum ?? '';
      const maxB = p.budget?.maximum ?? '';
      const budgetText = minB || maxB ? `${curr}${minB}-${maxB} ${code}`.trim() : 'Belirtilmemiş';
      return {
        id: `fl_${p.id}`,
        title: p.title || 'Proje',
        budget: budgetText,
        budgetMax: Number(maxB || 0),
        currencyCode: code,
        bids: p.bid_stats?.bid_count ?? null,
        link: `https://www.freelancer.com/projects/${p.seo_url || p.id}`,
        summary: stripTags(p.description || p.preview_description || '').slice(0, 620),
      };
    });
  }

  const text = await res.text();
  const reason = isBlocked(text, res.status);
  if (reason) {
    console.log(`[ATLANDI] ${source.name}: ${reason}`);
    return [];
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return source.type === 'rss' ? parseRssOrAtom(text) : parseHtmlLinks(text, source.url);
}

async function translateToTr(text) {
  const clean = String(text || '').trim();
  if (!clean) return '';
  try {
    const url = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=tr&dt=t&q=' + encodeURIComponent(clean.slice(0, 550));
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return clean;
    const data = await res.json();
    return (Array.isArray(data?.[0]) ? data[0].map((p) => p[0] || '').join('').trim() : '') || clean;
  } catch {
    return clean;
  }
}

async function sendTelegram(env, text, linkUrl = null) {
  if (!env.token || !env.chatId) return false;
  const payload = {
    chat_id: env.chatId,
    text,
    disable_web_page_preview: true,
  };
  if (linkUrl) {
    payload.reply_markup = {
      inline_keyboard: [[{ text: '🔗 İlanı Aç', url: linkUrl }]],
    };
  }
  const res = await fetch(`https://api.telegram.org/bot${env.token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`Telegram HTTP ${res.status}`);
  return true;
}

async function formatAlert(lead) {
  const trTitle = await translateToTr(lead.title);
  const trSummary = lead.summary ? await translateToTr(lead.summary) : '';
  const diff = estimateDifficulty(lead);
  const lines = [
    `🎯 FIRSAT BULUNDU (${lead.score}/100 puan)`,
    diff,
    `📌 ${lead.sourceName}`,
    ``,
    `📝 İş (TR): ${trTitle}`,
  ];
  if (trTitle.toLowerCase() !== String(lead.title).toLowerCase()) {
    lines.push(`🔤 Orijinal: ${lead.title}`);
  }
  if (lead.budget) {
    lines.push(`💰 Bütçe: ${lead.budget}${lead.bids != null ? `  |  👥 Teklif: ${lead.bids}` : ''}`);
  }
  if (trSummary) lines.push(`\n📋 Detay (Türkçe):\n${trSummary}`);
  lines.push(`\n🔑 ${lead.matched.join(', ') || '-'}`);
  return lines.join('\n');
}

async function runScan(notifyIfEmpty = false) {
  if (scanning) return;
  scanning = true;
  try {
    const cfg = loadConfig();
    const env = loadEnv();
    const seen = loadSeen();
    const found = [];

    console.log(`\n=== Talep Avcısı v2 Taraması (${new Date().toLocaleString('tr-TR')}) ===`);
    for (const source of cfg.sources || []) {
      if (!source.enabled) continue;
      try {
        const items = await fetchSource(source);
        console.log(`[OK] ${source.name}: ${items.length} kayıt okundu`);
        for (const item of items) {
          if (seen.has(item.id)) continue;
          const { score, matched } = scoreItem(item, cfg);
          if (score >= (cfg.minScore || 28)) {
            found.push({ ...item, sourceName: source.name, score, matched });
          }
        }
      } catch (err) {
        console.log(`[HATA] ${source.name}: ${err.message}`);
      }
    }

    lastScanAt = new Date().toLocaleString('tr-TR');
    // Deduplicate across queries in same run
    const uniqMap = new Map();
    found.forEach((f) => {
      if (!uniqMap.has(f.id) || uniqMap.get(f.id).score < f.score) uniqMap.set(f.id, f);
    });
    const list = [...uniqMap.values()].sort((a, b) => b.score - a.score).slice(0, cfg.maxPerRun || 5);
    console.log(`Toplam yeni uygun talep: ${uniqMap.size} (gönderilecek: ${list.length})`);

    for (const lead of list) {
      const msg = await formatAlert(lead);
      console.log('\n' + msg + '\nLink: ' + lead.link);
      if (!DRY_RUN && env.token && env.chatId) {
        try {
          await sendTelegram(env, msg, lead.link);
          totalSent++;
          seen.add(lead.id);
        } catch (err) {
          console.log(`[TG HATA] ${err.message}`);
        }
      } else if (!DRY_RUN) {
        seen.add(lead.id);
      }
    }

    if (!DRY_RUN) saveSeen(seen);
    if (notifyIfEmpty && list.length === 0 && env.token && env.chatId) {
      await sendTelegram(env, '✅ Şimdi taradım; filtreye uyan yeni uygun iş çıkmadı. Takipteyim.');
    }
  } finally {
    scanning = false;
  }
}

async function pollTelegramCommands() {
  const env = loadEnv();
  if (!env.token || !env.chatId) return;
  try {
    const res = await fetch(`https://api.telegram.org/bot${env.token}/getUpdates?timeout=15&offset=${tgOffset}`, {
      signal: AbortSignal.timeout(22000),
    });
    if (!res.ok) return;
    const data = await res.json();
    for (const upd of data.result || []) {
      tgOffset = upd.update_id + 1;
      const msg = upd.message;
      if (!msg || String(msg.chat?.id) !== String(env.chatId)) continue;
      const text = String(msg.text || '').trim().toLowerCase();

      if (text === '/ara' || text === 'ara') {
        await sendTelegram(env, '🔍 Şimdi canlı tarama yapıyorum...');
        await runScan(true);
      } else if (text === '/durum' || text === 'durum') {
        const cfg = loadConfig();
        const mins = Math.floor((Date.now() - startedAt) / 60000);
        const activeCount = (cfg.sources || []).filter((s) => s.enabled).length;
        await sendTelegram(env, [
          '🤖 Talep Avcısı v2 — Aktif',
          `⏱️ Çalışma süresi: ${mins} dk`,
          `📡 Aktif kaynak: ${activeCount}`,
          `🕒 Son tarama: ${lastScanAt || 'Henüz yapılmadı'}`,
          `📨 Bu oturumda gönderilen: ${totalSent}`,
          `🎯 Limit: ≤ ${cfg.maxBudget} USD/EUR | ≤ ${cfg.maxBids} teklif`,
        ].join('\n'));
      } else if (text === '/ayar') {
        const cfg = loadConfig();
        await sendTelegram(env, [
          '⚙️ Mevcut Filtreler:',
          `• Tarama aralığı: ${cfg.intervalMinutes} dk`,
          `• Minimum puan: ${cfg.minScore}`,
          `• Maks bütçe: ${cfg.maxBudget} USD/EUR`,
          `• Maks teklif: ${cfg.maxBids}`,
          `• Anahtar kelimeler: ${cfg.keywords.slice(0, 12).join(', ')}...`,
        ].join('\n'));
      } else if (text === '/yardim' || text === '/start') {
        await sendTelegram(env, [
          '📌 Komutlar:',
          '/ara — Anında yeni iş tara',
          '/durum — Bot & tarama durumu',
          '/ayar — Aktif filtreleri gör',
        ].join('\n'));
      }
    }
  } catch (_) {}
}

async function main() {
  const env = loadEnv();
  if (TEST_TG) {
    await sendTelegram(env, '✅ Talep Avcısı v2 aktif!\nKomutlar: /ara • /durum • /ayar • /yardim');
    console.log('[OK] Test mesajı gönderildi.');
    return;
  }

  await runScan(false);
  if (RUN_ONCE || DRY_RUN) return;

  const cfg = loadConfig();
  const ms = Math.max(3, Number(cfg.intervalMinutes || 8)) * 60 * 1000;
  console.log(`\nTalep Avcısı v2 çalışıyor (her ${cfg.intervalMinutes || 8} dk). Telegram'dan /ara yazabilirsin!`);
  setInterval(() => runScan(false).catch(() => {}), ms);

  // Non-blocking Telegram command listener loop
  while (true) {
    await pollTelegramCommands();
  }
}

main().catch((err) => {
  console.error('[FATAL]', err.message);
  process.exit(1);
});
