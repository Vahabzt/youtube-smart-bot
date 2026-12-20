const express = require("express");
const crypto = require("crypto");
const { google } = require("googleapis");
require("dotenv").config();

const app = express();
const { createCinematicVideo } = require("./cinematic-video");
app.use(express.json());

// Per-IP and global throttles for public endpoints that consume external API quota or media resources.
const requestRateLimits = new Map();
function allowRequest(req, res, scope, maxRequests, windowMs, globalMax = null) {
  const now = Date.now();
  const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "unknown").split(",")[0].trim();
  const checks = [{ key: scope + ":" + ip, max: maxRequests }, ...(globalMax ? [{ key: scope + ":global", max: globalMax }] : [])];
  for (const check of checks) {
    const recent = (requestRateLimits.get(check.key) || []).filter(time => now - time < windowMs);
    if (recent.length >= check.max) {
      res.status(429).json({ error: "سقف درخواست این بخش موقتاً پر شده است؛ بعداً دوباره تلاش کن." });
      return false;
    }
  }
  for (const check of checks) {
    const recent = (requestRateLimits.get(check.key) || []).filter(time => now - time < windowMs);
    recent.push(now);
    requestRateLimits.set(check.key, recent);
  }
  if (requestRateLimits.size > 5000) {
    for (const [key, values] of requestRateLimits) {
      if (!values.some(time => now - time < 24 * 60 * 60 * 1000)) requestRateLimits.delete(key);
    }
  }
  return true;
}

// Durable application state on the Railway Volume. OAuth tokens are encrypted at rest.
const persistentFs = require("fs");
const persistentPath = require("path");
let dataDir = process.env.DATA_DIR || "/data";
try {
  persistentFs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const probe = persistentPath.join(dataDir, ".write-test-" + process.pid);
  persistentFs.writeFileSync(probe, "ok", { mode: 0o600 });
  persistentFs.unlinkSync(probe);
} catch (error) {
  if (process.env.NODE_ENV === "production") {
    throw new Error("Persistent storage at " + dataDir + " is unavailable: " + error.message);
  }
  dataDir = persistentPath.join(__dirname, "data");
  persistentFs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  console.warn("Persistent volume unavailable; using local development storage.");
}
const stateFile = persistentPath.join(dataDir, "bot-state.json");
const tokenEncryptionKey = process.env.TOKEN_ENCRYPTION_KEY
  ? crypto.createHash("sha256").update(process.env.TOKEN_ENCRYPTION_KEY).digest()
  : (process.env.GOOGLE_CLIENT_SECRET
    ? crypto.scryptSync(process.env.GOOGLE_CLIENT_SECRET, "youtube-smart-bot-token-v1", 32)
    : null);

function encryptTokens(tokens) {
  if (!tokenEncryptionKey) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", tokenEncryptionKey, iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(tokens), "utf8"), cipher.final()]);
  return {
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    data: encrypted.toString("base64")
  };
}
function decryptTokens(box) {
  if (!box || !tokenEncryptionKey) return null;
  const decipher = crypto.createDecipheriv("aes-256-gcm", tokenEncryptionKey, Buffer.from(box.iv, "base64"));
  decipher.setAuthTag(Buffer.from(box.tag, "base64"));
  return JSON.parse(Buffer.concat([
    decipher.update(Buffer.from(box.data, "base64")),
    decipher.final()
  ]).toString("utf8"));
}
function loadPersistentState() {
  try {
    const saved = JSON.parse(persistentFs.readFileSync(stateFile, "utf8"));
    let tokens = null;
    if (saved.encryptedTokens) {
      try { tokens = decryptTokens(saved.encryptedTokens); }
      catch (error) { console.warn("Saved Google token could not be decrypted; reconnect Google."); }
    }
    return {
      tokens,
      pendingState: typeof saved.pendingState === "string" ? saved.pendingState : null,
      recentTopics: Array.isArray(saved.recentTopics) ? saved.recentTopics.slice(0, 100) : [],
      contentQueue: Array.isArray(saved.contentQueue) ? saved.contentQueue.slice(0, 200) : [],
      trendClips: Array.isArray(saved.trendClips) ? saved.trendClips.slice(0, 100) : [],
      lastTrendScanAt: typeof saved.lastTrendScanAt === "string" ? saved.lastTrendScanAt : null,
      lastScheduledTopicAt: typeof saved.lastScheduledTopicAt === "string" ? saved.lastScheduledTopicAt : null,
      uploadRequests: saved.uploadRequests && typeof saved.uploadRequests === "object" ? saved.uploadRequests : {},
      autoUploadAuthorized: saved.autoUploadAuthorized === true,
      chatHistory: Array.isArray(saved.chatHistory) ? saved.chatHistory.slice(-40) : [],
      growthOpportunities: Array.isArray(saved.growthOpportunities) ? saved.growthOpportunities.slice(0, 60) : [],
      lastGrowthScanAt: typeof saved.lastGrowthScanAt === "string" ? saved.lastGrowthScanAt : null,
      growthInsights: Array.isArray(saved.growthInsights) ? saved.growthInsights.slice(0, 30) : [],
      lastAnalyticsScanAt: typeof saved.lastAnalyticsScanAt === "string" ? saved.lastAnalyticsScanAt : null,
      openUploadCooldownUntil: typeof saved.openUploadCooldownUntil === "string" ? saved.openUploadCooldownUntil : null
    };
  } catch (error) {
    if (error.code !== "ENOENT") console.warn("Persistent state could not be loaded:", error.message);
    return { tokens: null, pendingState: null, recentTopics: [], contentQueue: [], lastScheduledTopicAt: null, uploadRequests: {}, autoUploadAuthorized: false, growthOpportunities: [], lastGrowthScanAt: null, openUploadCooldownUntil: null };
  }
}
const persistentState = loadPersistentState();

const required = ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_REDIRECT_URI"];
for (const key of required) {
  if (!process.env[key]) console.warn(`Missing environment variable: ${key}`);
}

const oauth2Client = new google.auth.OAuth2(
  process.env.GOOGLE_CLIENT_ID,
  process.env.GOOGLE_CLIENT_SECRET,
  process.env.GOOGLE_REDIRECT_URI
);

// OAuth credentials are restored from encrypted persistent storage after every restart.
let savedTokens = persistentState.tokens;
let pendingState = persistentState.pendingState;
let autoUploadAuthorized = persistentState.autoUploadAuthorized === true;
let openUploadCooldownUntil = persistentState.openUploadCooldownUntil ||
  (persistentState.trendClips.some(item => item.source === "Wikimedia Commons" &&
    item.status === "upload_failed" && /exceeded the number of videos|uploadLimitExceeded/i.test(String(item.lastError || "")))
    ? new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString() : null);

function persistState() {
  const encryptedTokens = savedTokens ? encryptTokens(savedTokens) : null;
  if (savedTokens && !encryptedTokens) {
    console.warn("Google tokens are not being persisted because GOOGLE_CLIENT_SECRET is unavailable.");
  }
  const state = {
    version: 1,
    encryptedTokens,
    pendingState,
    recentTopics: typeof recentTopics !== "undefined" ? recentTopics.slice(0, 100) : persistentState.recentTopics,
    contentQueue: typeof contentQueue !== "undefined" ? contentQueue.slice(0, 200) : (persistentState.contentQueue || []),
    lastScheduledTopicAt: typeof lastScheduledTopicAt !== "undefined" ? lastScheduledTopicAt : persistentState.lastScheduledTopicAt,
    trendClips: typeof trendClips !== "undefined" ? trendClips.slice(0, 100) : (persistentState.trendClips || []),
    lastTrendScanAt: typeof lastTrendScanAt !== "undefined" ? lastTrendScanAt : persistentState.lastTrendScanAt,
    uploadRequests: typeof uploadRequests !== "undefined" ? uploadRequests : (persistentState.uploadRequests || {}),
    autoUploadAuthorized,
    chatHistory: chatHistory.slice(-40),
    growthOpportunities: typeof growthOpportunities !== "undefined" ? growthOpportunities.slice(0, 60) : (persistentState.growthOpportunities || []),
    lastGrowthScanAt: typeof lastGrowthScanAt !== "undefined" ? lastGrowthScanAt : persistentState.lastGrowthScanAt,
    growthInsights: typeof growthInsights !== "undefined" ? growthInsights.slice(0, 30) : (persistentState.growthInsights || []),
    lastAnalyticsScanAt: typeof lastAnalyticsScanAt !== "undefined" ? lastAnalyticsScanAt : persistentState.lastAnalyticsScanAt,
    openUploadCooldownUntil
  };
  const temporary = stateFile + ".tmp";
  persistentFs.writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
  persistentFs.renameSync(temporary, stateFile);
  try { persistentFs.chmodSync(stateFile, 0o600); } catch (_) {}
}
oauth2Client.on("tokens", (updatedTokens) => {
  savedTokens = { ...savedTokens, ...updatedTokens };
  try { persistState(); } catch (error) { console.error("Could not persist refreshed Google tokens:", error.message); }
});

function getYouTube() {
  if (!savedTokens) throw new Error("Google account is not connected. Visit /auth/google first.");
  oauth2Client.setCredentials(savedTokens);
  return google.youtube({ version: "v3", auth: oauth2Client });
}

app.get("/", (_req, res) => {
  res.type("html").send(`<!doctype html>
<html lang="fa" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#101827"><title>ربات هوشمند | دانستنی‌های ایران</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#0b1220;color:#eef3fb;font-family:Tahoma,Arial,sans-serif;min-height:100vh}
.wrap{max-width:900px;margin:auto;padding:18px}.top{display:flex;align-items:center;gap:12px;padding:14px 4px 20px}.logo{width:46px;height:46px;border-radius:15px;background:linear-gradient(135deg,#d9a441,#f4d28c);display:grid;place-items:center;color:#182235;font-size:23px;font-weight:bold}.brand{font-size:19px;font-weight:700}.sub{color:#91a0b7;font-size:12px;margin-top:5px}
.panel{border:1px solid #263449;background:#111c2d;border-radius:20px;overflow:hidden;box-shadow:0 18px 60px #0005}.bar{padding:14px 18px;border-bottom:1px solid #263449;display:flex;justify-content:space-between;align-items:center}.online{color:#68d6a0;font-size:12px}.chat{height:min(62vh,620px);min-height:360px;overflow:auto;padding:18px;display:flex;flex-direction:column;gap:12px}.msg{max-width:88%;padding:12px 14px;border-radius:16px;line-height:1.9;white-space:pre-wrap;font-size:14px}.bot{align-self:flex-start;background:#1c2a40;border:1px solid #2b3c55}.user{align-self:flex-end;background:#9c742c;color:#fff}.time{font-size:10px;opacity:.65;margin-top:4px}.quick{display:flex;gap:8px;overflow:auto;padding:0 14px 14px}.quick button{white-space:nowrap;background:#1a2940;color:#dce7f5;border:1px solid #30445f;border-radius:22px;padding:9px 13px}.compose{display:flex;gap:9px;padding:14px;border-top:1px solid #263449;background:#0e1828}.compose input{min-width:0;flex:1;background:#17243a;border:1px solid #344761;color:white;border-radius:14px;padding:14px;font-size:14px;outline:none}.compose button{border:0;background:#d6a746;color:#152033;font-weight:bold;border-radius:14px;padding:0 20px}.links{display:flex;gap:14px;flex-wrap:wrap;padding:14px 4px}.links a{color:#b8c9df;text-decoration:none;font-size:12px}.hint{color:#8192aa;font-size:11px;padding:0 18px 14px;line-height:1.8}@media(max-width:500px){.wrap{padding:10px}.chat{height:58vh;min-height:330px}.msg{max-width:94%}.compose button{padding:0 15px}}
</style></head><body><main class="wrap"><header class="top"><div class="logo">د</div><div><div class="brand">ربات هوشمند</div><div class="sub">دستیار کانال دانستنی‌های ایران</div></div></header>
<section class="panel"><div class="bar"><strong>گفت‌وگو با ربات</strong><span class="online">● سامانه آنلاین</span></div><div id="chat" class="chat" aria-live="polite"></div>
<div class="quick"><button data-cmd="وضعیت ربات">وضعیت ربات</button><button data-cmd="موضوع جدید پیشنهاد بده">موضوع جدید</button><button data-cmd="برنامه محتوایی بساز">برنامه محتوا</button><button data-cmd="ویدیوهای اخیر کانال">ویدیوهای کانال</button><button data-cmd="راهنما">راهنما</button></div>
<form id="form" class="compose"><input id="message" maxlength="1000" autocomplete="off" placeholder="دستور خود را بنویسید…" required><button id="send" type="submit">ارسال</button></form>
<div class="hint">چت آزاد هوش مصنوعی پس از تنظیم کلید امن سرویس فعال می‌شود. در صورت پایان سهمیه رایگان، هیچ پرداختی انجام نمی‌شود. دستور انتشار عمومی یا آپلود خودکار از این صفحه اجرا نمی‌شود.</div></section>
<nav class="links"><a href="/channel">اطلاعات کانال</a><a href="/videos">ویدیوهای اخیر</a><a href="/growth">مرکز رشد کانال</a><a href="/brand">مدیریت برند</a><a href="/health">سلامت ربات</a><a href="/auth/google">اتصال گوگل</a></nav></main>
<script>
const chat=document.getElementById('chat'),form=document.getElementById('form'),input=document.getElementById('message'),send=document.getElementById('send');
function add(m){const d=document.createElement('div');d.className='msg '+(m.role==='user'?'user':'bot');const t=document.createElement('div');t.textContent=m.text;d.appendChild(t);chat.appendChild(d);chat.scrollTop=chat.scrollHeight}
async function history(){try{const r=await fetch('/api/chat/history');const j=await r.json();(j.messages||[]).forEach(add)}catch(e){}if(!chat.children.length)add({role:'assistant',text:'سلام! من دستیار ربات هوشمند هستم. دستور خود را بنویسید؛ مثلاً «وضعیت ربات» یا «یک موضوع جدید پیشنهاد بده».'})}
async function ask(text){add({role:'user',text});input.value='';send.disabled=true;send.textContent='…';try{const r=await fetch('/api/chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({message:text})});const j=await r.json();add({role:'assistant',text:j.reply||j.error||'پاسخی دریافت نشد.'});if(j.actionUrl){const a=document.createElement('a');a.href=j.actionUrl;a.textContent='باز کردن خروجی';a.style.color='#f1c76e';a.style.padding='0 18px';chat.appendChild(a)}}catch(e){add({role:'assistant',text:'ارتباط با سرور برقرار نشد. دوباره تلاش کنید.'})}finally{send.disabled=false;send.textContent='ارسال';input.focus()}}
form.addEventListener('submit',e=>{e.preventDefault();const v=input.value.trim();if(v)ask(v)});document.querySelectorAll('[data-cmd]').forEach(b=>b.addEventListener('click',()=>ask(b.dataset.cmd)));history();
const opps=document.getElementById('opps'),scanBtn=document.getElementById('scan');
async function loadOpps(){try{const r=await fetch('/api/growth-opportunities'),j=await r.json();opps.textContent='آخرین بررسی: '+(j.lastScanAt||'هنوز انجام نشده')+' | تعداد: '+(j.count||0);(j.items||[]).slice(0,12).forEach(item=>{const box=document.createElement('div');box.style.cssText='padding:12px;margin:10px 0;background:#0d1727;border-radius:12px';const a=document.createElement('a');a.href=item.url;a.target='_blank';a.rel='noopener';a.textContent=item.title+' — '+item.channelTitle+' | بازدید: '+(item.views||'نامشخص');a.style.color='#e8c879';box.appendChild(a);const b=document.createElement('button');b.textContent='پیشنهاد کامنت مرتبط';b.onclick=async()=>{b.disabled=true;try{const r=await fetch('/api/growth-comment-draft',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({videoId:item.videoId})});const j=await r.json();const p=document.createElement('p');p.textContent=j.draft||j.error||'ناموفق';box.appendChild(p);if(j.draft){const c=document.createElement('button');c.textContent='کپی متن';c.onclick=()=>navigator.clipboard.writeText(j.draft);box.appendChild(c)}}catch(e){}finally{b.disabled=false}};box.appendChild(b);opps.appendChild(box)})}catch(e){opps.textContent='دریافت فرصت‌ها ناموفق بود.'}}
scanBtn.onclick=async()=>{scanBtn.disabled=true;scanBtn.textContent='در حال جست‌وجو…';try{const r=await fetch('/api/growth-opportunities/scan',{method:'POST'});const j=await r.json();opps.textContent=j.error||(j.reason==='interval_not_elapsed'?'فهرست به‌روز است؛ نوبت بررسی خودکار بعدی هنوز نرسیده.':'بررسی انجام شد؛ '+(j.added||0)+' فرصت تازه پیدا شد.');await loadOpps()}catch(e){opps.textContent='ارتباط برقرار نشد.'}finally{scanBtn.disabled=false;scanBtn.textContent='اکنون فرصت‌های جدید را پیدا کن'}};
loadOpps();
</script></body></html>`);
});

app.get("/health", (_req, res) => {
  res.json({
    status: "online",
    googleConfigured: required.every(k => !!process.env[k]),
    connected: !!savedTokens,
    publishingAuthorized: autoUploadAuthorized,
    scheduler: {
      active: true,
      intervalHours: 2,
      categories: topicPool.map(group => group.category),
      lastTopicAddedAt: lastScheduledTopicAt,
      queuedTopics: contentQueue.length,
      lastTrendScanAt,
      uploadCooldownUntil: openUploadCooldownUntil
    },
    videoPipeline: {
      currentFormat: "short-form plus on-demand 16:9 long-form generator",
      longFormGeneratorImplemented: true,
      longFormProductionTested: false,
      tenMinuteLongFormReady: false,
      longFormEndpoint: "/api/long-video",
      longFormAutoPublishing: false,
      note: "The 16:9 long-form generator is implemented, but not yet production-tested. Automatic publishing remains disabled until a real render passes the duration and decode quality gates."
    },
    persistence: { enabled: true, storage: dataDir, stateFile: "bot-state.json", encryptedTokens: !!tokenEncryptionKey }
  });
});

app.get("/auth/google", (_req, res) => {
  if (!required.every(k => !!process.env[k])) {
    return res.status(503).send("Google OAuth environment variables are not configured.");
  }
  pendingState = crypto.randomBytes(24).toString("hex");
  persistState();
  const url = oauth2Client.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    state: pendingState,
    scope: ["https://www.googleapis.com/auth/youtube.force-ssl", "https://www.googleapis.com/auth/youtube.upload", "https://www.googleapis.com/auth/youtube.readonly", "https://www.googleapis.com/auth/yt-analytics.readonly"]
  });
  res.redirect(url);
});

app.get("/oauth2callback", async (req, res) => {
  try {
    if (!pendingState || req.query.state !== pendingState) {
      return res.status(400).send("Invalid or expired OAuth state. Start again at /auth/google.");
    }
    pendingState = null;
    persistState();
    if (req.query.error) return res.status(400).send("Google authorization was not completed.");
    const { tokens } = await oauth2Client.getToken(req.query.code);
    savedTokens = { ...savedTokens, ...tokens };
    oauth2Client.setCredentials(savedTokens);
    persistState();
    res.send("اتصال گوگل موفق بود و اطلاعات اتصال به‌صورت رمزگذاری‌شده ذخیره شد. برای بررسی کانال به /channel بروید.");
  } catch (error) {
    console.error("OAuth callback failed:", error.message);
    res.status(500).send("خطا در اتصال گوگل. تنظیمات OAuth را بررسی کنید.");
  }
});

app.get("/channel", async (_req, res) => {
  try {
    const youtube = getYouTube();
    const result = await youtube.channels.list({
      part: ["snippet", "statistics", "contentDetails"],
      mine: true
    });
    res.json(result.data);
  } catch (error) {
    console.error("Channel request failed:", error.message);
    res.status( savedTokens ? 500 : 401 ).json({ error: error.message });
  }
});

app.get("/videos", async (req, res) => {
  try {
    const youtube = getYouTube();
    const channel = await youtube.channels.list({
      part: ["contentDetails"],
      mine: true
    });
    const uploadsId = channel.data.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
    if (!uploadsId) return res.status(404).json({ error: "No channel or uploads playlist found." });

    const result = await youtube.playlistItems.list({
      part: ["snippet", "contentDetails"],
      playlistId: uploadsId,
      maxResults: Math.min(Math.max(Number(req.query.limit) || 10, 1), 50)
    });
    res.json(result.data);
  } catch (error) {
    console.error("Videos request failed:", error.message);
    res.status(savedTokens ? 500 : 401).json({ error: error.message });
  }
});


function decodeXml(value = "") {
  return value.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'");
}

async function resolveChannelId(handle) {
  const cleanHandle = String(handle || "").trim().replace(/^@/, "");
  if (!cleanHandle) throw new Error("A YouTube handle is required.");
  const response = await fetch("https://www.youtube.com/@" + encodeURIComponent(cleanHandle), {
    headers: { "User-Agent": "Mozilla/5.0 (compatible; YouTubeSmartBot/1.0)" }
  });
  if (!response.ok) throw new Error("Could not open YouTube channel page (HTTP " + response.status + ").");
  const html = await response.text();
  const patterns = [
    /<meta[^>]+itemprop=["']channelId["'][^>]+content=["'](UC[\w-]{20,})["']/i,
    /"externalId"\s*:\s*"(UC[\w-]{20,})"/,
    /"channelId"\s*:\s*"(UC[\w-]{20,})"/
  ];
  for (const pattern of patterns) {
    const match = html.match(pattern);
    if (match) return match[1];
  }
  throw new Error("Could not identify the channel ID. The channel may be unavailable or YouTube changed its page format.");
}

app.get("/public-feed", async (req, res) => {
  try {
    const handle = req.query.handle || "danestaniha_iran";
    const channelId = await resolveChannelId(handle);
    const feedResponse = await fetch("https://www.youtube.com/feeds/videos.xml?channel_id=" + encodeURIComponent(channelId));
    if (!feedResponse.ok) throw new Error("YouTube RSS returned HTTP " + feedResponse.status + ".");
    const xml = await feedResponse.text();
    const entries = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map((match) => {
      const entry = match[1];
      const read = (tag) => {
        const found = entry.match(new RegExp("<" + tag + ">([\\s\\S]*?)</" + tag + ">"));
        return found ? decodeXml(found[1]) : null;
      };
      const videoId = read("yt:videoId");
      return { videoId, title: read("title"), published: read("published"), url: videoId ? "https://www.youtube.com/watch?v=" + videoId : null };
    });
    res.json({ source: "YouTube public RSS", handle: "@" + String(handle).replace(/^@/, ""), channelId, count: entries.length, videos: entries });
  } catch (error) {
    console.error("Public feed request failed:", error.message);
    res.status(502).json({ error: "Could not load the public YouTube feed.", detail: error.message });
  }
});


const topicPool = [
  { category: "رازهای تاریخی ایران", topics: ["راز ساخت تخت جمشید چه بود؟", "شهر سوخته چه رازهایی از زندگی باستانی دارد؟", "قنات‌های ایران چگونه در دل کویر ساخته شدند؟", "چرا پاسارگاد در تاریخ ایران اهمیت دارد؟", "قدیمی‌ترین شواهد تمدن در فلات ایران کجا پیدا شده‌اند؟"] },
  { category: "اسرار جهان", topics: ["چرا بعضی مکان‌های جهان هنوز رازآلود مانده‌اند؟", "شهرهای گمشده چگونه دوباره کشف می‌شوند؟", "چرا قطب‌نمای بعضی مناطق رفتار عجیبی دارد؟", "راز سازه‌های سنگی باستانی چیست؟", "چه پدیده‌هایی باعث شکل‌گیری دریاچه‌های اسرارآمیز می‌شوند؟"] },
  { category: "فضا و سیارات", topics: ["اگر روی مریخ قدم بزنیم آسمان چه شکلی دیده می‌شود؟", "چرا زحل حلقه دارد؟", "سیاره‌های فراخورشیدی چگونه کشف می‌شوند؟", "آیا در قمر اروپا امکان وجود اقیانوس زیرسطحی هست؟", "سیاه‌چاله‌ها چگونه نور را خم می‌کنند؟"] },
  { category: "حیوانات شگفت‌انگیز", topics: ["اختاپوس چگونه رنگ و بافت پوستش را تغییر می‌دهد؟", "خفاش‌ها چگونه در تاریکی مسیرشان را پیدا می‌کنند؟", "کدام جانوران توانایی بازسازی اندام دارند؟", "زنبورها چگونه جای غذا را به هم خبر می‌دهند؟", "چرا مهاجرت بعضی پرندگان هزاران کیلومتر طول می‌کشد؟"] },
  { category: "فناوری و هوش مصنوعی", topics: ["هوش مصنوعی مولد چگونه متن و تصویر می‌سازد؟", "ربات‌های انسان‌نما در چه کارهایی واقعاً مفیدند؟", "رایانش کوانتومی چه تفاوتی با رایانه معمولی دارد؟", "چاپ سه‌بعدی چگونه قطعات پیچیده می‌سازد؟", "فناوری باتری‌های نسل جدید چگونه پیشرفت می‌کند؟"] },
  { category: "عجایب طبیعت", topics: ["شفق قطبی چرا در آسمان رنگ‌های درخشان ایجاد می‌کند؟", "چرا بعضی دریاچه‌ها صورتی‌رنگ هستند؟", "سنگ‌های متحرک بیابان چگونه جابه‌جا می‌شوند؟", "غارهای بلوری چگونه شکل می‌گیرند؟", "چرا بعضی آبشارها در فصل‌های خاص رنگ متفاوت دارند؟"] },
  { category: "دانستنی‌های عجیب و واقعی", topics: ["چرا اثر انگشت هر انسان الگوی منحصربه‌فردی دارد؟", "چگونه بعضی گیاهان حشرات را شکار می‌کنند؟", "چرا زمان در ارتفاعات اندکی متفاوت می‌گذرد؟", "چه چیزی باعث می‌شود رعدوبرق شکل‌های متفاوتی داشته باشد؟", "چگونه دانشمندان سن یک شهاب‌سنگ را تخمین می‌زنند؟"] }
];
const recentTopics = persistentState.recentTopics;
let contentQueue = persistentState.contentQueue || [];
const trendClips = persistentState.trendClips || [];
let lastTrendScanAt = persistentState.lastTrendScanAt || null;
let lastScheduledTopicAt = persistentState.lastScheduledTopicAt || null;
let topicSchedulerBusy = false;
const uploadRequests = persistentState.uploadRequests || {};
const chatHistory = persistentState.chatHistory || [];
const growthOpportunities = persistentState.growthOpportunities || [];
let lastGrowthScanAt = persistentState.lastGrowthScanAt || null;
let growthScanBusy = false;
const growthInsights = persistentState.growthInsights || [];
let lastAnalyticsScanAt = persistentState.lastAnalyticsScanAt || null;
let analyticsScanBusy = false;

// Keep legacy persisted queue entries inside the channel's seven approved categories.
const allowedQueueCategories = new Set(topicPool.map(group => group.category));
const rejectedLegacyTopics = contentQueue.filter(item => !allowedQueueCategories.has(item.category));
if (rejectedLegacyTopics.length) {
  for (const item of rejectedLegacyTopics) {
    if (item.topic) recentTopics.unshift(item.topic);
  }
  contentQueue = contentQueue.filter(item => allowedQueueCategories.has(item.category));
  console.warn("Removed", rejectedLegacyTopics.length, "legacy queue item(s) outside the seven approved categories.");
}
async function researchTopic(topic) {
  const headers = { "User-Agent": "YouTubeSmartBot/1.0 (educational channel; contact: support@example.com)" };
  const searchTerm = String(topic).replace(/[؟?]/g, "").trim();
  try {
    const searchUrl = "https://fa.wikipedia.org/w/api.php?action=query&list=search&srsearch=" +
      encodeURIComponent(searchTerm) + "&format=json&utf8=1&srlimit=1";
    const searchResponse = await fetch(searchUrl, { headers });
    if (searchResponse.ok) {
      const searchData = await searchResponse.json();
      const title = searchData.query?.search?.[0]?.title;
      if (title) {
        const summaryResponse = await fetch("https://fa.wikipedia.org/api/rest_v1/page/summary/" + encodeURIComponent(title), { headers });
        if (summaryResponse.ok) {
          const data = await summaryResponse.json();
          if (data.extract) return { title: data.title, extract: data.extract, url: data.content_urls?.desktop?.page || "https://fa.wikipedia.org/wiki/" + encodeURIComponent(title) };
        }
      }
    }
  } catch (error) {
    console.warn("Wikipedia search fallback:", error.message);
  }
  try {
    const response = await fetch("https://fa.wikipedia.org/api/rest_v1/page/summary/" + encodeURIComponent(searchTerm), { headers });
    if (!response.ok) return null;
    const data = await response.json();
    if (!data.extract) return null;
    return { title: data.title, extract: data.extract, url: data.content_urls?.desktop?.page || null };
  } catch (_) {
    return null;
  }
}

function buildShortScript(topic, research) {
  if (!research?.extract) return null;
  const fact = research.extract.trim();
  return [
    { section: "قلاب", seconds: 5, text: "یک حقیقت جالب درباره «" + topic + "» وجود دارد که شاید نشنیده باشی!" },
    { section: "روایت", seconds: 30, text: fact },
    { section: "پایان", seconds: 7, text: "این هم یک دانستنی دیگر از کانال دانستنی‌های ایران. برای دیدن موضوع‌های بیشتر، کانال را دنبال کن." }
  ];
}

function chooseTopic() {
  const choices = topicPool.flatMap(group => group.topics.map(topic => ({ topic, category: group.category })))
    .filter(item => !recentTopics.includes(item.topic));
  const chosen = choices[Math.floor(Math.random() * choices.length)] || { topic: "شگفتی‌های ایران", category: "دانستنی‌های ایران" };
  recentTopics.unshift(chosen.topic);
  recentTopics.splice(100);
  persistState();
  return chosen;
}

// Automatic topic engine: adds one researched, non-duplicate idea to the persistent queue every two hours.
function normalizeTopic(value) {
  return String(value || "").toLowerCase().replace(/[؟?!.،,:؛\sـ]+/g, "").trim();
}
async function generateFreshTopic() {
  const known = new Set([...recentTopics, ...contentQueue.map(item => item.topic)].map(normalizeTopic));
  const allowedCategories = new Set(topicPool.map(group => group.category));
  if (process.env.GROQ_API_KEY) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: { "Authorization": "Bearer " + process.env.GROQ_API_KEY, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "openai/gpt-oss-120b", temperature: 0.9, max_completion_tokens: 300,
          messages: [
            { role: "system", content: "برای کانال فارسی دانستنی‌های ایران فقط یک ایده ویدیوی تازه، دقیق، جذاب و قابل تحقیق پیشنهاد بده. موضوع نباید کلی یا تکراری باشد. فقط JSON معتبر با کلیدهای topic و category برگردان؛ بدون Markdown. موضوع را به‌صورت چرخشی فقط از این هفت دسته انتخاب کن: رازهای تاریخی ایران، اسرار جهان، فضا و سیارات، حیوانات شگفت‌انگیز، فناوری و هوش مصنوعی، عجایب طبیعت، دانستنی‌های عجیب و واقعی. مقدار category باید دقیقاً یکی از همین هفت نام باشد. برای خبر و سیاست فقط موضوع قابل راستی‌آزمایی و بی‌طرف پیشنهاد بده؛ از شایعه، پیش‌بینی قطعی و تیتر گمراه‌کننده دوری کن." },
            { role: "user", content: "یک موضوع متفاوت و غیرتکراری پیشنهاد بده. موضوعات اخیر/در صف: " + [...recentTopics, ...contentQueue.map(item => item.topic)].slice(0, 50).join(" | ") }
          ]
        }),
        signal: AbortSignal.timeout(25000)
      });
      if (!response.ok) {
        if (response.status === 429) console.warn("Topic AI free quota exhausted; using local topic pool.");
        else console.warn("Topic AI provider returned HTTP", response.status);
        break;
      }
      const data = await response.json();
      const raw = data.choices?.[0]?.message?.content || "";
      try {
        const cleaned = raw.replace(/\`\`\`json/gi, "").replace(/\`\`\`/g, "").trim();
        const parsed = JSON.parse(cleaned);
        const topic = String(parsed.topic || "").trim().slice(0, 180);
        const category = String(parsed.category || "").trim().slice(0, 80);
        if (topic.length >= 8 && allowedCategories.has(category) && !known.has(normalizeTopic(topic))) {
          return { topic, category, source: "AI" };
        }
      } catch (_) {}
    }
  }
  const fallback = topicPool.flatMap(group => group.topics.map(topic => ({ topic, category: group.category })))
    .find(item => !known.has(normalizeTopic(item.topic)));
  return fallback ? { ...fallback, source: "topic_pool" } : null;
}
async function addScheduledTopic() {
  if (topicSchedulerBusy) return { added: false, reason: "busy" };
  topicSchedulerBusy = true;
  try {
    const picked = await generateFreshTopic();
    if (!picked) return { added: false, reason: "no_unique_topic_available" };
    const duplicate = contentQueue.some(item => normalizeTopic(item.topic) === normalizeTopic(picked.topic));
    if (duplicate) return { added: false, reason: "duplicate" };
    let research = null;
    try { research = await researchTopic(picked.topic); } catch (_) {}
    const entry = {
      id: crypto.randomUUID(),
      topic: picked.topic,
      category: picked.category,
      addedAt: new Date().toISOString(),
      status: "queued",
      researchStatus: research?.extract ? "source_found" : "source_pending",
      sourceUrl: research?.url || null,
      sourceTitle: research?.title || null,
      origin: picked.source || "scheduler"
    };
    contentQueue.unshift(entry);
    contentQueue.splice(200);
    recentTopics.unshift(picked.topic);
    recentTopics.splice(100);
    lastScheduledTopicAt = entry.addedAt;
    persistState();
    console.log("Scheduled topic added to content queue:", picked.topic);
    return { added: true, entry };
  } catch (error) {
    console.error("Automatic topic scheduler failed:", error.message);
    return { added: false, reason: "error" };
  } finally {
    topicSchedulerBusy = false;
  }
}
app.get("/api/queue", (_req, res) => {
  res.json({
    channel: "دانستنی‌های ایران",
    categories: topicPool.map(group => group.category),
    intervalHours: 2,
    automaticScheduler: true,
    lastAddedAt: lastScheduledTopicAt,
    count: contentQueue.length,
    items: contentQueue.slice(0, 100),
    trendingClips: trendClips.slice(0, 30),
    lastTrendScanAt
  });
});
function readJsonStringAfter(text, marker) {
  const at = text.indexOf(marker);
  if (at < 0) return null;
  const quote = text.indexOf('"', at + marker.length);
  if (quote < 0) return null;
  let escaped = false;
  for (let i = quote + 1; i < text.length; i++) {
    if (escaped) { escaped = false; continue; }
    if (text[i] === "\\") { escaped = true; continue; }
    if (text[i] === '"') {
      try { return JSON.parse(text.slice(quote, i + 1)); } catch (_) { return null; }
    }
  }
  return null;
}
function readSimpleTextAfter(text, marker) {
  const at = text.indexOf(marker);
  if (at < 0) return null;
  const valueStart = at + marker.length;
  const end = text.indexOf('"', valueStart);
  return end < 0 ? null : text.slice(valueStart, end);
}
let trendScanBusy = false;
async function scanTrendingClips() {
  const intervalMs = 2 * 60 * 60 * 1000;
  const last = lastTrendScanAt ? Date.parse(lastTrendScanAt) : 0;
  if (last && Date.now() - last < intervalMs) return { scanned: false, reason: "interval_not_elapsed" };
  if (trendScanBusy) return { scanned: false, reason: "busy" };
  trendScanBusy = true;
  try {
    const rssResponse = await fetch("https://trends.google.com/trending/rss?geo=IR", {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; YouTubeSmartBot/1.0)" },
      signal: AbortSignal.timeout(20000)
    });
    if (!rssResponse.ok) throw new Error("Google Trends RSS HTTP " + rssResponse.status);
    const rss = await rssResponse.text();
    const trendTerms = rss.split("<item>").slice(1).map(block => {
      const item = block.split("</item>")[0];
      const begin = item.indexOf("<title>");
      const finish = item.indexOf("</title>");
      if (begin < 0 || finish < 0) return "";
      return decodeXml(item.slice(begin + 7, finish).replace("<![CDATA[", "").replace("]]>", "").trim());
    }).filter(Boolean).slice(0, 6);
    const seen = new Set(trendClips.map(item => item.videoId));
    const found = [];
    for (const term of trendTerms) {
      try {
        const searchUrl = "https://www.youtube.com/results?search_query=" + encodeURIComponent(term) + "&sp=CAMSAhAB";
        const response = await fetch(searchUrl, {
          headers: {
            "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
            "Accept-Language": "fa-IR,fa;q=0.9,en;q=0.7"
          },
          signal: AbortSignal.timeout(20000)
        });
        if (!response.ok) continue;
        const html = await response.text();
        let cursor = 0;
        let addedForTerm = 0;
        while (addedForTerm < 12 && found.length < 12) {
          const marker = '"videoId":"';
          const at = html.indexOf(marker, cursor);
          if (at < 0) break;
          cursor = at + marker.length;
          const videoId = html.slice(cursor, cursor + 11);
          const validId = videoId.length === 11 && [...videoId].every(ch =>
            (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") ||
            (ch >= "0" && ch <= "9") || ch === "_" || ch === "-"
          );
          if (!validId || seen.has(videoId)) continue;
          const segment = html.slice(at, at + 6000);
          const title = readJsonStringAfter(segment, '"title":{"runs":[{"text":');
          if (!title) continue;
          const entry = {
            id: crypto.randomUUID(),
            videoId,
            title: String(title).slice(0, 300),
            url: "https://www.youtube.com/watch?v=" + videoId,
            trendTerm: term,
            views: readSimpleTextAfter(segment, '"viewCountText":{"simpleText":"'),
            published: readSimpleTextAfter(segment, '"publishedTimeText":{"simpleText":"'),
            channel: readJsonStringAfter(segment, '"ownerText":{"runs":[{"text":'),
            discoveredAt: new Date().toISOString(),
            status: "rights_check_required",
            rightsStatus: "unknown",
            note: "ترند شناسایی شده؛ مجوز بازنشر هنوز تأیید نشده است."
          };
          found.push(entry);
          seen.add(videoId);
          addedForTerm++;
        }
      } catch (error) {
        console.warn("Trending YouTube search failed for a term:", error.message);
      }
      if (found.length >= 12) break;
    }
    trendClips.unshift(...found);
    trendClips.splice(100);
    lastTrendScanAt = new Date().toISOString();
    persistState();
    console.log("Trending clip scan completed:", found.length, "candidate clips from", trendTerms.length, "Google Trends terms.");
    return { scanned: true, terms: trendTerms.length, added: found.length };
  } catch (error) {
    console.warn("Trending clip scan failed:", error.message);
    lastTrendScanAt = new Date().toISOString();
    try { persistState(); } catch (_) {}
    return { scanned: false, reason: "source_unavailable" };
  } finally {
    trendScanBusy = false;
  }
}

const openMediaBusy = { value: false };
function allowedCommonsLicense(name) {
  const v = String(name || "").toLowerCase().replace(/\s+/g, " ").trim();
  return /^(cc0(?: 1\.0)?|public domain(?: mark 1\.0)?|cc by (?:1\.0|2\.0|2\.5|3\.0|4\.0))$/.test(v);
}
async function scanOpenLicensedVideos() {
  if (openMediaBusy.value) return { scanned: false, reason: "busy" };
  openMediaBusy.value = true;
  try {
    const categories = [
      { category: "رازهای تاریخی ایران", term: "Iran ancient history Persepolis" },
      { category: "اسرار جهان", term: "mysterious places landmarks" },
      { category: "فضا و سیارات", term: "space planets astronomy" },
      { category: "حیوانات شگفت‌انگیز", term: "wildlife animals" },
      { category: "فناوری و هوش مصنوعی", term: "robotics artificial intelligence" },
      { category: "عجایب طبیعت", term: "natural wonders waterfalls volcano" },
      { category: "دانستنی‌های عجیب و واقعی", term: "science unusual facts" }
    ];
    const seen = new Set(trendClips.map(x => x.commonsPageId).filter(Boolean));
    const additions = [];
    for (const entry of categories) {
      const { category, term } = entry;
      const url = "https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrsearch=" +
        encodeURIComponent(term + " filemime:video") +
        "&gsrnamespace=6&gsrlimit=8&prop=imageinfo&iiprop=url|extmetadata|mime&iiurlwidth=640&format=json&origin=*";
      const response = await fetch(url, { headers: { "User-Agent": "YouTubeSmartBot/1.0 (open-license media discovery)" }, signal: AbortSignal.timeout(20000) });
      if (!response.ok) continue;
      const data = await response.json();
      for (const page of Object.values(data.query?.pages || {})) {
        const info = page.imageinfo?.[0], meta = info?.extmetadata || {};
        const license = String(meta.LicenseShortName?.value || "").replace(/<[^>]*>/g, "").trim();
        const mime = String(info?.mime || "").toLowerCase();
        const artistText = String(meta.Artist?.value || "").replace(/<[^>]*>/g, "").trim();
        const licenseUrl = String(meta.LicenseUrl?.value || "").replace(/<[^>]*>/g, "").trim();
        if (!info?.url || !["video/mp4", "video/webm", "video/ogg"].includes(mime) ||
            !allowedCommonsLicense(license) ||
            (license.toLowerCase().startsWith("cc by") && (!artistText || !licenseUrl)) ||
            seen.has(String(page.pageid))) continue;
        additions.push({
          id: crypto.randomUUID(), commonsPageId: String(page.pageid), title: String(page.title || "").replace(/^File:/, ""),
          url: info.descriptionurl || "https://commons.wikimedia.org/wiki/" + encodeURIComponent(page.title),
          downloadUrl: info.url, mime, license,
          licenseUrl: licenseUrl || null,
          artist: (artistText || "نامشخص").slice(0, 500),
          attribution: String(meta.AttributionRequired?.value || "").toLowerCase() === "true",
          trendTerm: term, category, discoveredAt: new Date().toISOString(),
          status: "license_verified", source: "Wikimedia Commons",
          note: "مجوز فایل بررسی شده؛ شرایط انتساب باید در توضیحات ویدیو درج شود."
        });
        seen.add(String(page.pageid));
      }
    }
    trendClips.unshift(...additions);
    trendClips.splice(100);
    persistState();
    console.log("Open-license media scan:", additions.length, "verified Commons videos.");
    return { scanned: true, added: additions.length };
  } catch (e) {
    console.warn("Open-license media scan failed:", e.message);
    return { scanned: false, reason: "source_unavailable" };
  } finally { openMediaBusy.value = false; }
}
async function uploadOneOpenLicensedVideo() {
  if (openUploadCooldownUntil && Date.now() < Date.parse(openUploadCooldownUntil)) {
    return { uploaded: false, reason: "youtube_upload_quota_cooldown", retryAfter: openUploadCooldownUntil };
  }
  if (!autoUploadAuthorized || !savedTokens) {
    console.log("Public trending Short skipped:", autoUploadAuthorized ? "Google account disconnected" : "upload authorization not stored");
    return { uploaded: false, reason: "upload_not_authorized_or_google_disconnected" };
  }
  const item = trendClips.find(x => x.source === "Wikimedia Commons" && x.status === "license_verified" && allowedCommonsLicense(x.license));
  if (!item) return { uploaded: false, reason: "no_verified_media" };
  let filePath = null;
  try {
    const response = await fetch(item.downloadUrl, { headers: { "User-Agent": "YouTubeSmartBot/1.0" }, signal: AbortSignal.timeout(90000) });
    if (!response.ok) throw new Error("Media download HTTP " + response.status);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length < 16 || bytes.length > 100 * 1024 * 1024) throw new Error("Media file is empty, too small, or exceeds 100 MB.");
    const validContainer =
      (item.mime === "video/mp4" && bytes.toString("ascii", 4, 8) === "ftyp") ||
      (item.mime === "video/webm" && bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) ||
      (item.mime === "video/ogg" && bytes.subarray(0, 4).toString("ascii") === "OggS");
    if (!validContainer) throw new Error("Downloaded file failed basic video integrity validation.");
    const ext = item.mime === "video/webm" ? ".webm" : item.mime === "video/ogg" ? ".ogv" : ".mp4";
    filePath = persistentPath.join(dataDir, "commons-" + crypto.randomUUID() + ext);
    persistentFs.writeFileSync(filePath, bytes, { mode: 0o600 });

    // Decode the entire source and require a genuine 8–12 minute video before upload.
    let mediaDurationSeconds;
    try {
      const decoded = await runFile(ffmpegPath, ["-i", filePath, "-f", "null", "-"], {
        timeout: 180000,
        maxBuffer: 4 * 1024 * 1024
      });
      const durationMatch = String(decoded.stderr || "").match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
      if (!durationMatch) throw new Error("Could not read the source video's duration.");
      mediaDurationSeconds = Number(durationMatch[1]) * 3600 + Number(durationMatch[2]) * 60 + Number(durationMatch[3]);
      if (mediaDurationSeconds < 480 || mediaDurationSeconds > 720) {
        item.status = "duration_rejected";
        item.lastError = "Source duration " + Math.round(mediaDurationSeconds) + "s is outside the required 8–12 minute range.";
        item.durationSeconds = Math.round(mediaDurationSeconds);
        persistState();
        return { uploaded: false, reason: "video_duration_out_of_range", durationSeconds: item.durationSeconds };
      }
      item.durationSeconds = Math.round(mediaDurationSeconds);
    } catch (validationError) {
      item.status = "validation_failed";
      item.lastError = String(validationError.message || "Video decode validation failed.").slice(0, 250);
      persistState();
      return { uploaded: false, reason: "video_decode_validation_failed" };
    }

    const youtube = getYouTube();
    const attribution = "Source: " + item.url + "\nCreator: " + item.artist + "\nLicense: " + item.license + (item.licenseUrl ? " (" + item.licenseUrl + ")" : "");
    const result = await youtube.videos.insert({
      part: ["snippet", "status"],
      requestBody: {
        snippet: { title: ((item.category || "دانستنی‌ها") + " | " + item.title + " | دانستنی‌های ایران").slice(0, 100), description: "دسته: " + (item.category || "دانستنی‌ها") + "\n\nویدیوی دارای مجوز بازاستفاده از Wikimedia Commons.\n\n" + attribution + "\n\nبازنشر با رعایت شرایط مجوز انجام شده است.", categoryId: "27", defaultLanguage: "fa", tags: ["دانستنی‌های ایران", item.category || "دانستنی‌ها", "ویدیوی آزاد", "Creative Commons"] },
        status: { privacyStatus: "public", selfDeclaredMadeForKids: false }
      },
      media: { body: persistentFs.createReadStream(filePath), mimeType: item.mime },
      notifySubscribers: false
    });
    item.status = result.data.status?.privacyStatus === "public" ? "uploaded_public" : "uploaded_private";
    item.youtubeVideoId = result.data.id;
    item.uploadedAt = new Date().toISOString();
    persistState();
    return { uploaded: true, videoId: result.data.id, title: item.title };
  } catch (e) {
    item.lastError = String(e.message || "upload failed").slice(0, 250);
    if (/exceeded the number of videos|uploadLimitExceeded/i.test(item.lastError)) {
      openUploadCooldownUntil = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
      item.status = "license_verified";
      persistState();
      console.warn("YouTube upload quota reached; open-license uploads paused until", openUploadCooldownUntil);
      return { uploaded: false, reason: "youtube_upload_quota_cooldown", retryAfter: openUploadCooldownUntil };
    }
    item.status = "upload_failed";
    persistState();
    console.warn("Open-license upload failed:", e.message);
    return { uploaded: false, reason: "upload_failed" };
  } finally {
    if (filePath) try { persistentFs.unlinkSync(filePath); } catch (_) {}
  }
}

app.get("/api/trends", (_req, res) => {
  res.json({
    channel: "دانستنی‌های ایران",
    scanIntervalHours: 2,
    lastScanAt: lastTrendScanAt,
    count: trendClips.length,
    items: trendClips.slice(0, 100),
    publishingPolicy: "YouTube third-party videos are never downloaded. Only Commons MP4/WebM/Ogg files with CC0, Public Domain or CC BY licenses are eligible for public upload with attribution after file-integrity checks."
  });
});
async function uploadOneTrendingOriginalShort() {
  if (!autoUploadAuthorized || !savedTokens) {
    console.log("Private trending Short skipped:", autoUploadAuthorized ? "Google account disconnected" : "private upload approval not stored");
    return { uploaded: false, reason: "upload_not_authorized_or_google_disconnected" };
  }
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const requestId = "trending-original-v2-" + day;
  const previous = uploadRequests[requestId];
  if (previous) {
    console.log("Private trending Short already attempted today:", previous.status, previous.response?.videoId || "");
    if (["uploaded_private", "uploaded_public"].includes(previous.status)) return { uploaded: true, ...(previous.response || {}) };
    return { uploaded: false, reason: "already_attempted_today", previousStatus: previous.status };
  }
  const candidate = trendClips.find(item => item.status === "rights_check_required" && item.trendTerm);
  const trendTerm = candidate?.trendTerm || "تنگه هرمز";
  const topic = candidate
    ? "ماجرای " + trendTerm + "؛ واقعیت چیست؟"
    : "تنگه هرمز چرا برای اقتصاد جهان حیاتی است؟";
  let generated;
  uploadRequests[requestId] = { status: "in_progress", topic, startedAt: new Date().toISOString() };
  persistState();
  try {
    const research = await researchTopic(topic);
    const script = await buildProfessionalVideoScript(topic, research);
    if (!script || !research?.url) throw new Error("No reliable research source found.");
    generated = await createCinematicVideo({ category: "موضوع داغ روز", topic, research, script });
    const creditLines = (generated.credits || []).map(item => [item.title, item.artist, item.license, item.licenseUrl, item.source].filter(Boolean).join(" — "));
    const title = (topic + " | دانستنی‌های ایران #Shorts").slice(0, 100);
    const description = (script.map(part => part.text).join("\\n\\n") + "\\n\\nمنبع پژوهش: " + research.url +
      (creditLines.length ? "\\n\\nاعتبار تصاویر:\\n" + creditLines.join("\\n") : "") +
      "\\n\\nاین ویدیو محتوای مستقل آموزشی درباره موضوع داغ روز است؛ بازنشر کلیپ دیگران نیست.\\n#دانستنی_های_ایران #Shorts").slice(0, 5000);
    const youtube = getYouTube();
    const uploaded = await youtube.videos.insert({
      part: ["snippet", "status"],
      requestBody: {
        snippet: { title, description, categoryId: "27", defaultLanguage: "fa", defaultAudioLanguage: "fa", tags: ["دانستنی‌های ایران", "موضوع داغ", "ایران", "Shorts"] },
        status: { privacyStatus: "public", selfDeclaredMadeForKids: false }
      },
      media: { body: fs.createReadStream(generated.file), mimeType: "video/mp4" },
      notifySubscribers: false
    });
    const response = {
      status: "uploaded_public", videoId: uploaded.data.id, title,
      privacyStatus: uploaded.data.status?.privacyStatus || "public",
      url: uploaded.data.id ? "https://www.youtube.com/watch?v=" + uploaded.data.id : null
    };
    uploadRequests[requestId] = { status: "uploaded_public", topic, response, finishedAt: new Date().toISOString() };
    persistState();
    console.log("Public quality-checked trending original Short uploaded:", uploaded.data.id, title);
    return { uploaded: true, ...response };
  } catch (error) {
    uploadRequests[requestId] = { status: "failed", topic, finishedAt: new Date().toISOString(), reason: String(error.message || "upload failed").slice(0, 250) };
    persistState();
    console.warn("Quality-checked public Short upload failed:", error.message);
    return { uploaded: false, reason: "upload_failed" };
  } finally {
    if (generated?.dir) await fs.promises.rm(generated.dir, { recursive: true, force: true }).catch(() => {});
  }
}

function startTopicScheduler() {
  const intervalMs = 2 * 60 * 60 * 1000;
  const check = async () => {
    const last = lastScheduledTopicAt ? Date.parse(lastScheduledTopicAt) : 0;
    await scanTrendingClips();
    if (!last || Date.now() - last >= intervalMs) await addScheduledTopic();
    await scanGrowthOpportunities(false);
    await scanChannelAnalytics(false);
    const lastOpenScan = trendClips.find(item => item.source === "Wikimedia Commons")?.discoveredAt;
    if (!lastOpenScan || Date.now() - Date.parse(lastOpenScan) >= intervalMs) {
      await scanOpenLicensedVideos();
    }
    const readyUpload = await uploadOneOpenLicensedVideo();
    if (readyUpload.uploaded) {
      console.log("Public open-license video upload confirmed:", readyUpload.videoId, readyUpload.title);
    } else {
      console.log("Open-license upload not completed:", readyUpload.reason || "no_candidate");
    }
  };
  setTimeout(check, 8000);
  setInterval(check, intervalMs);
}

// One-call daily content plan: chooses one topic and returns research plus a reviewable Shorts script.
app.get("/api/plan", async (_req, res) => {
  const picked = chooseTopic();
  try {
    const research = await researchTopic(picked.topic);
    const script = buildShortScript(picked.topic, research);
    res.json({
      channel: "دانستنی‌های ایران",
      format: "YouTube Shorts",
      generatedAt: new Date().toISOString(),
      category: picked.category,
      topic: picked.topic,
      research,
      script,
      durationTargetSeconds: 42,
      status: script ? "ready_for_review" : "research_needed",
      readyForReview: !!script,
      publishingEnabled: false,
      publishingBlocker: script ? "برای انتشار، اتصال Google OAuth و تولید فایل ویدیویی/گویندگی لازم است." : "منبع پژوهشی معتبر خودکار پیدا نشد؛ این موضوع نباید بدون بررسی منتشر شود."
    });
  } catch (error) {
    console.error("Daily plan generation failed:", error.message);
    res.status(502).json({ error: "ساخت برنامه محتوایی انجام نشد؛ دوباره تلاش کنید." });
  }
});

app.get("/api/idea", async (_req, res) => {
  try {
    const picked = chooseTopic();
    const searchTerm = encodeURIComponent(picked.topic.replace(/[؟?]/g, ""));
    const response = await fetch("https://fa.wikipedia.org/api/rest_v1/page/summary/" + searchTerm, {
      headers: { "User-Agent": "YouTubeSmartBot/1.0 (educational channel)" }
    });
    let research = null;
    if (response.ok) {
      const data = await response.json();
      research = { title: data.title, extract: data.extract, url: data.content_urls?.desktop?.page };
    }
    res.json({
      channel: "دانستنی‌های ایران",
      format: "YouTube Shorts",
      category: picked.category,
      topic: picked.topic,
      research,
      status: research?.extract ? "idea_ready" : "topic_selected_research_unavailable",
      note: "موضوع به‌صورت خودکار انتخاب شده؛ پیش از انتشار، صحت متن و منبع باید بازبینی شود."
    });
  } catch (error) {
    console.error("Idea generation failed:", error.message);
    res.status(502).json({ error: "موضوع انتخاب شد اما دریافت منبع پژوهشی ناموفق بود." });
  }
});
app.get("/api/script", async (_req, res) => {
  try {
    const picked = chooseTopic();
    const searchTerm = encodeURIComponent(picked.topic.replace(/[؟?]/g, ""));
    const response = await fetch("https://fa.wikipedia.org/api/rest_v1/page/summary/" + searchTerm, {
      headers: { "User-Agent": "YouTubeSmartBot/1.0 (educational channel)" }
    });
    let research = null;
    if (response.ok) {
      const data = await response.json();
      research = { title: data.title, extract: data.extract, url: data.content_urls?.desktop?.page };
    }
    const fact = research?.extract || "برای این موضوع هنوز منبع پژوهشی خودکار در دسترس نیست؛ متن نباید بدون بررسی ساخته یا منتشر شود.";
    const script = [
      "قلاب آغازین: تا حالا به این فکر کردی که " + picked.topic,
      "بدنه: " + fact,
      "جمع‌بندی: این هم یکی از دانستنی‌های شگفت‌انگیز درباره ایران بود.",
      "دعوت به تعامل: اگر از این دانستنی‌ها خوشت می‌آید، کانال دانستنی‌های ایران را دنبال کن."
    ];
    res.json({
      channel: "دانستنی‌های ایران",
      format: "YouTube Shorts",
      durationTargetSeconds: 45,
      category: picked.category,
      topic: picked.topic,
      script,
      source: research?.url || null,
      readyForReview: !!research?.extract,
      publishingEnabled: false,
      publishingBlocker: "اتصال رسمی Google OAuth و زیرساخت تولید فایل ویدیویی/گویندگی هنوز تنظیم نشده است."
    });
  } catch (error) {
    console.error("Script generation failed:", error.message);
    res.status(502).json({ error: "ساخت متن ناموفق بود." });
  }
});


const fs = require("fs");
const os = require("os");
const path = require("path");
const { promisify } = require("util");
const { execFile } = require("child_process");
const runFile = promisify(execFile);
const { createCanvas, GlobalFonts } = require("@napi-rs/canvas");
const ffmpegPath = require("ffmpeg-static");

function xmlEscape(value) {
  return String(value || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
async function ensurePersianFont() {
  const fontPath = path.join(os.tmpdir(), "NotoNaskhArabic.ttf");
  try {
    await fs.promises.access(fontPath);
  } catch (_) {
    const fontUrl = "https://raw.githubusercontent.com/google/fonts/main/ofl/notonaskharabic/NotoNaskhArabic%5Bwght%5D.ttf";
    const response = await fetch(fontUrl, { headers: { "User-Agent": "YouTubeSmartBot/1.0" } });
    if (!response.ok) throw new Error("Persian font download failed: HTTP " + response.status);
    await fs.promises.writeFile(fontPath, Buffer.from(await response.arrayBuffer()));
  }
  if (!GlobalFonts.registerFromPath(fontPath, "Noto Naskh Arabic")) {
    throw new Error("Persian font could not be registered.");
  }
}
function makeSlideImage(heading, body, index, total, source) {
  const canvas = createCanvas(1080, 1920);
  const ctx = canvas.getContext("2d");
  const gradient = ctx.createLinearGradient(0, 0, 1080, 1920);
  gradient.addColorStop(0, "#102b46");
  gradient.addColorStop(1, "#176b70");
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 1080, 1920);
  // Colorful cartoon landscape illustration, composed from vector shapes.
  const scene = ctx.createLinearGradient(0, 420, 1080, 1390);
  scene.addColorStop(0, "#75c8d6");
  scene.addColorStop(1, "#f5c46b");
  ctx.fillStyle = scene;
  ctx.fillRect(0, 420, 1080, 970);
  // Sun and soft clouds
  ctx.fillStyle = "#ffe08a";
  ctx.beginPath(); ctx.arc(820, 650, 118, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = "rgba(255,255,255,0.82)";
  for (const [x,y,s] of [[230,650,1],[510,560,.72],[900,850,.55]]) {
    ctx.beginPath(); ctx.arc(x,y,48*s,0,Math.PI*2); ctx.arc(x+48*s,y-22*s,58*s,0,Math.PI*2); ctx.arc(x+100*s,y,44*s,0,Math.PI*2); ctx.fill();
  }
  // Layered mountains
  ctx.fillStyle = "#477f82";
  ctx.beginPath(); ctx.moveTo(0,1120); ctx.lineTo(220,760); ctx.lineTo(420,1120); ctx.lineTo(650,800); ctx.lineTo(900,1140); ctx.lineTo(1080,900); ctx.lineTo(1080,1390); ctx.lineTo(0,1390); ctx.fill();
  ctx.fillStyle = "#2d686c";
  ctx.beginPath(); ctx.moveTo(0,1250); ctx.lineTo(260,930); ctx.lineTo(520,1250); ctx.lineTo(780,960); ctx.lineTo(1080,1280); ctx.lineTo(1080,1390); ctx.lineTo(0,1390); ctx.fill();
  // Cartoon landmark / Persian arch
  ctx.fillStyle = "#f4d29a";
  ctx.fillRect(360, 930, 360, 320);
  ctx.fillRect(320, 900, 440, 55);
  ctx.fillStyle = "#b66d45";
  ctx.fillRect(395, 1000, 72, 250);
  ctx.fillRect(613, 1000, 72, 250);
  ctx.beginPath(); ctx.arc(540, 1005, 110, Math.PI, 0); ctx.lineTo(650, 1005); ctx.lineTo(430,1005); ctx.fill();
  ctx.fillStyle = "#1f5260";
  ctx.fillRect(490, 1060, 100, 190);
  // Floating decorative dots
  ctx.fillStyle = "rgba(255,255,255,0.7)";
  for (let i=0;i<18;i++) { const x=35+(i*137)%1010, y=470+(i*83)%830; ctx.beginPath(); ctx.arc(x,y,5+(i%3)*3,0,Math.PI*2); ctx.fill(); }

  ctx.direction = "rtl";
  ctx.textAlign = "right";
  ctx.textBaseline = "alphabetic";
  ctx.fillStyle = "#b9e8dd";
  ctx.font = '42px "Noto Naskh Arabic"';
  ctx.fillText("دانستنی‌های ایران", 900, 190);

  ctx.fillStyle = "#ffd166";
  ctx.font = 'bold 62px "Noto Naskh Arabic"';
  ctx.fillText(String(heading || ""), 900, 340, 820);

  ctx.fillStyle = "#ffffff";
  ctx.font = '46px "Noto Naskh Arabic"';
  const words = String(body || "").split(/\s+/);
  const lines = [];
  let line = "";
  for (const word of words) {
    const candidate = line ? line + " " + word : word;
    if (ctx.measureText(candidate).width > 820 && line) {
      lines.push(line);
      line = word;
    } else line = candidate;
  }
  if (line) lines.push(line);
  lines.slice(0, 6).forEach((item, n) => ctx.fillText(item, 900, 480 + n * 100, 820));

  ctx.fillStyle = "#d7e8ef";
  ctx.font = '32px "Noto Naskh Arabic"';
  ctx.fillText("دانستنی‌های ایران", 900, 1740);
  ctx.fillStyle = "#b9d1d9";
  ctx.font = '26px "Noto Naskh Arabic"';
  ctx.fillText((index + 1) + " / " + total + (source ? "  •  منبع: ویکی‌پدیا" : ""), 900, 1820);
  return canvas.toBuffer("image/jpeg", 88);
}
async function createShortVideo(plan) {
  await ensurePersianFont();
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "yt-smart-"));
  try {
    const sections = plan.script;
    const audioFiles = [];
    // NestAPI documents a Persian neural voice and direct MP3 streaming.
    for (let n = 0; n < sections.length; n++) {
      const textPart = String(sections[n].text || "").slice(0, 450);
      const ttsUrl = new URL("https://open.nestapi.ir/apis-1/text-to-speech");
      ttsUrl.searchParams.set("text", textPart);
      ttsUrl.searchParams.set("voice", "fa-IR-FaridNeural");
      ttsUrl.searchParams.set("stream", "true");
      ttsUrl.searchParams.set("format", "mp3");
      const ttsResponse = await fetch(ttsUrl, { signal: AbortSignal.timeout(60000) });
      if (!ttsResponse.ok) {
        const detail = (await ttsResponse.text()).slice(0, 250);
        throw new Error("Persian voice generation failed (HTTP " + ttsResponse.status + "): " + detail);
      }
      const audioBuffer = Buffer.from(await ttsResponse.arrayBuffer());
      if (audioBuffer.length < 1000) throw new Error("Persian voice service returned an empty audio segment.");
      const audioPath = path.join(dir, "voice" + n + ".mp3");
      await fs.promises.writeFile(audioPath, audioBuffer);
      audioFiles.push(audioPath);
    }
    const slides = [];
    for (let n = 0; n < sections.length; n++) {
      const slidePath = path.join(dir, "slide" + n + ".jpg");
      const imageBuffer = makeSlideImage(n === 0 ? plan.topic : sections[n].section, sections[n].text, n, sections.length, plan.research?.url);
      await fs.promises.writeFile(slidePath, imageBuffer);
      slides.push(slidePath);
    }
    const duration = Math.max(12, sections.reduce((sum, s) => sum + Number(s.seconds || 10), 0));
    const args = [];
    for (let n = 0; n < slides.length; n++) args.push("-loop", "1", "-t", String(Number(sections[n].seconds || 10)), "-i", slides[n]);
    const filter = slides.map((_, n) => {
      const frames = Math.max(30, Math.round(Number(sections[n].seconds || 10) * 30));
      return "[" + n + ":v]scale=1080:1920,zoompan=z='min(zoom+0.0007,1.13)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=" + frames + ":s=1080x1920:fps=30,setsar=1,format=yuv420p[v" + n + "]";
    }).join(";") + ";" +
      slides.map((_, n) => "[v" + n + "]").join("") + "concat=n=" + slides.length + ":v=1:a=0[outv]";
    for (const audioPath of audioFiles) args.push("-i", audioPath);
    const audioInputs = audioFiles.map((_, n) => "[" + (slides.length + n) + ":a]aresample=44100[a" + n + "]").join(";");
    const audioConcat = audioFiles.map((_, n) => "[a" + n + "]").join("") + "concat=n=" + audioFiles.length + ":v=0:a=1[aout]";
    args.push("-filter_complex", filter + ";" + audioInputs + ";" + audioConcat,
      "-map", "[outv]", "-map", "[aout]", "-t", String(duration),
      "-r", "30", "-c:v", "libx264", "-preset", "veryfast", "-crf", "24",
      "-c:a", "aac", "-b:a", "128k");
    args.push("-movflags", "+faststart", path.join(dir, "short.mp4"));
    await runFile(ffmpegPath, args, { timeout: 120000, maxBuffer: 1024 * 1024 * 4 });
    return { dir, file: path.join(dir, "short.mp4"), hasNarration: true, voice: "Persian AI voice" };
  } catch (error) {
    await fs.promises.rm(dir, { recursive: true, force: true });
    throw error;
  }
}

async function researchLongFormTopic(topic) {
  const headers = { "User-Agent": "YouTubeSmartBot/1.0 (educational long-form video)" };
  const url = "https://fa.wikipedia.org/w/api.php?action=query&generator=search&gsrsearch=" +
    encodeURIComponent(String(topic).trim()) +
    "&gsrlimit=1&prop=extracts&explaintext=1&exsectionformat=plain&format=json&utf8=1&origin=*";
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(25000) });
  if (!response.ok) throw new Error("Long-form research source returned HTTP " + response.status);
  const data = await response.json();
  const page = Object.values(data.query?.pages || {})[0];
  const extract = String(page?.extract || "").trim();
  if (!page || extract.length < 2500) throw new Error("Long-form research requires a detailed source article (at least 2,500 characters).");
  return {
    title: page.title,
    extract: extract.slice(0, 10000),
    url: "https://fa.wikipedia.org/?curid=" + page.pageid,
    source: "Wikipedia Persian full article"
  };
}

async function buildLongFormVideoScript(topic, research) {
  if (!process.env.GROQ_API_KEY || !research?.extract || research.extract.length < 2500) return null;
  try {
    const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer " + process.env.GROQ_API_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "openai/gpt-oss-120b",
        temperature: 0.25,
        max_completion_tokens: 6000,
        response_format: { type: "text" },
        reasoning_format: "hidden",
        messages: [
          { role: "system", content: "تو نویسنده مستند بلند فارسی برای کانال دانستنی‌های ایران هستی. فقط یک شیء JSON معتبر با کلید sections برگردان. سناریو دقیقاً ۱۲ بخش پیوسته داشته باشد و هر بخش کلیدهای section و text داشته باشد. متن گفتاری و روان، مجموعاً ۱۴۰۰ تا ۱۵۵۰ کلمه فارسی باشد. هر بخش حدود ۱۱۵ تا ۱۳۰ کلمه باشد. فقط از اطلاعات منبع استفاده کن و هیچ تاریخ، عدد، نام، علت یا نقل‌قولی را نساز. شروع قلاب صادقانه، میانه توضیحی و پایان جمع‌بندی و دعوت طبیعی به دنبال‌کردن کانال داشته باشد. از تکرار و حاشیه‌روی پرهیز کن. JSON را کامل ببند و هیچ متن دیگری خارج از JSON ننویس." },
          { role: "user", content: "موضوع: " + topic + "\nمنبع: " + research.title + "\nمتن منبع:\n" + research.extract + "\nفقط واقعیت‌های پشتیبانی‌شده را در سناریو بیاور." }
        ]
      }),
      signal: AbortSignal.timeout(60000)
    });
    if (!response.ok) {
      const providerError = (await response.text()).slice(0, 1200);
      console.warn("Long-form AI provider returned HTTP", response.status, providerError);
      return null;
    }
    const data = await response.json();
    const choice = data.choices?.[0];
    const raw = choice?.message?.content || "";
    if (!raw.trim() || choice?.finish_reason === "length") {
      console.warn("Long-form AI response was empty or truncated:", choice?.finish_reason || "empty");
      return null;
    }
    const cleaned = raw.replace(/^\s*```(?:json)?/i, "").replace(/```\s*$/, "").trim();
    let parsed;
    try {
      parsed = JSON.parse(cleaned);
    } catch (parseError) {
      console.warn("Long-form AI returned invalid JSON:", parseError.message, "responseChars:", cleaned.length);
      return null;
    }
    if (!Array.isArray(parsed.sections) || parsed.sections.length !== 12) {
      console.warn("Long-form AI returned an unexpected section count:", parsed.sections?.length || 0);
      return null;
    }
    const sections = parsed.sections.map((item, index) => ({
      section: String(item.section || ("بخش " + (index + 1))).slice(0, 55),
      text: String(item.text || "").trim().slice(0, 1600)
    }));
    const wordCount = sections.reduce((sum, item) => sum + item.text.split(/\s+/).filter(Boolean).length, 0);
    if (sections.some(item => item.text.length < 250) || wordCount < 1400 || wordCount > 1700) {
      console.warn("Long-form script rejected by length quality gate:", wordCount);
      return null;
    }
    return sections;
  } catch (error) {
    console.warn("Long-form script generation failed:", error.message);
    return null;
  }
}

async function buildProfessionalVideoScript(topic, research) {
  const fallback = buildShortScript(topic, research);
  if (!process.env.GROQ_API_KEY || !research?.extract) return fallback;
  try {
    // Feed the latest measured channel-learning rules back into the next script.
    const learning = Array.isArray(growthInsights) ? growthInsights.find(x => x && x.type === "ai_learning") : null;
    const learnedRules = learning
      ? [...(learning.productionRules || []), ...(learning.nextExperiments || [])].map(x => String(x).slice(0, 220)).slice(0, 6)
      : [];
    const learningContext = learnedRules.length
      ? "یادگیری‌های قبلی مبتنی بر آمار واقعی کانال؛ فقط در صورت سازگاری با موضوع اجرا کن:\\n- " + learnedRules.join("\\n- ")
      : "هنوز یادگیری معتبر کافی از آمار کانال وجود ندارد؛ از اصول عمومی روایت جذاب و دقیق استفاده کن.";
    const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer " + process.env.GROQ_API_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "openai/gpt-oss-120b", temperature: 0.65, max_completion_tokens: 1800,
        messages: [
          { role: "system", content: "تو نویسنده و کارگردان حرفه‌ای ویدیوهای مستند کوتاه فارسی برای کانال دانستنی‌های ایران هستی. فقط JSON معتبر برگردان، بدون markdown. متن‌ها گفتاری، جذاب و دقیق باشند و هیچ واقعیتی خارج از منبع پژوهش اختراع نکن. دقیقاً 4 بخش به ترتیب قلاب، زمینه، کشف اصلی، پایان بساز. هر بخش دارای section و seconds و text باشد. مجموع زمان حدود 45 تا 55 ثانیه و هر بخش 8 تا 16 ثانیه باشد. پایان دعوت کوتاه به دنبال‌کردن کانال داشته باشد. داده‌های تحلیلی فقط راهنمای آزمایش‌اند و تضمین موفقیت نیستند؛ از ادعاهای گمراه‌کننده، تحریک‌آمیز و اغراق‌آمیز پرهیز کن." },
          { role: "user", content: "موضوع: " + topic + "\\nمنبع پژوهش: " + research.extract.slice(0, 5000) + "\\n" + learningContext + "\\nساختار JSON شامل کلید sections و چهار شیء با کلیدهای section، seconds و text باشد." }
        ]
      }),
      signal: AbortSignal.timeout(25000)
    });
    if (!response.ok) return fallback;
    const data = await response.json();
    const raw = data.choices?.[0]?.message?.content || "";
    const jsonText = raw.replace(/^\s*```(?:json)?/i, "").replace(/```\s*$/, "").trim();
    const parsed = JSON.parse(jsonText);
    if (!Array.isArray(parsed.sections) || parsed.sections.length !== 4) return fallback;
    const sections = parsed.sections.map((item, index) => ({
      section: String(item.section || ["قلاب", "زمینه", "کشف اصلی", "پایان"][index]).slice(0, 40),
      seconds: Math.max(8, Math.min(16, Number(item.seconds) || 12)),
      text: String(item.text || "").trim().slice(0, 650)
    }));
    return sections.some(item => item.text.length < 35) ? fallback : sections;
  } catch (error) {
    console.warn("Professional AI script fallback:", error.message);
    return fallback;
  }
}

// Creates a downloadable vertical MP4. No YouTube login or auto-publishing is required.
app.get("/api/video", async (_req, res) => {
  let generated;
  try {
    if (!allowRequest(_req, res, "short-video", 3, 60 * 60 * 1000, 10)) return;
    const requestedTopic = String(_req.query.topic || "").trim().slice(0, 180);
    const picked = requestedTopic
      ? { category: "درخواست کاربر", topic: requestedTopic }
      : chooseTopic();
    const research = await researchTopic(picked.topic);
    const script = await buildProfessionalVideoScript(picked.topic, research);
    if (!script || !research?.url) return res.status(422).json({ error: "برای این موضوع منبع معتبر پیدا نشد؛ ویدیو ساخته نشد." });
    generated = await createCinematicVideo({ ...picked, research, script });
    res.setHeader("Content-Type", "video/mp4");
    res.setHeader("X-Video-Narration", "Persian AI voice");
    res.setHeader("Content-Disposition", 'attachment; filename="danestaniha-iran-short.mp4"');
    res.setHeader("Cache-Control", "no-store");
    const stream = fs.createReadStream(generated.file);
    stream.on("close", () => fs.promises.rm(generated.dir, { recursive: true, force: true }).catch(() => {}));
    stream.on("error", () => fs.promises.rm(generated.dir, { recursive: true, force: true }).catch(() => {}));
    stream.pipe(res);
  } catch (error) {
    console.error("Video generation failed:", error.message);
    if (generated?.dir) await fs.promises.rm(generated.dir, { recursive: true, force: true }).catch(() => {});
    if (!res.headersSent) res.status(502).json({ error: "ساخت ویدیو ناموفق بود. لطفاً دوباره تلاش کنید.", detail: error.message });
  }
});

// Long-form 16:9 documentary generator. This route creates a downloadable file only; it never uploads.
app.get("/api/long-video", async (req, res) => {
  let generated;
  try {
    if (!allowRequest(req, res, "long-video", 1, 24 * 60 * 60 * 1000, 2)) return;
    const requestedTopic = String(req.query.topic || "").trim().slice(0, 180);
    const picked = requestedTopic ? { category: "درخواست کاربر", topic: requestedTopic } : chooseTopic();
    const research = await researchLongFormTopic(picked.topic);
    const script = await buildLongFormVideoScript(picked.topic, research);
    if (!script) return res.status(422).json({
      error: "سناریوی مستند ۱۰ دقیقه‌ای از کنترل کیفیت عبور نکرد؛ هیچ ویدیویی ساخته یا منتشر نشد.",
      hint: "کلید هوش مصنوعی رایگان، طول منبع پژوهش و سهمیه سرویس را بررسی کن."
    });
    generated = await createCinematicVideo({ ...picked, format: "long-form", research, script });
    res.setHeader("Content-Type", "video/mp4");
    res.setHeader("X-Video-Format", "16:9-long-form");
    res.setHeader("X-Video-Duration-Seconds", String(generated.quality.durationSeconds));
    res.setHeader("Content-Disposition", 'attachment; filename="danestaniha-iran-long.mp4"');
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Research-Source", research.url);
    const stream = fs.createReadStream(generated.file);
    stream.on("close", () => fs.promises.rm(generated.dir, { recursive: true, force: true }).catch(() => {}));
    stream.on("error", () => fs.promises.rm(generated.dir, { recursive: true, force: true }).catch(() => {}));
    stream.pipe(res);
  } catch (error) {
    console.error("Long-form video generation failed:", error.message);
    if (generated?.dir) await fs.promises.rm(generated.dir, { recursive: true, force: true }).catch(() => {});
    if (!res.headersSent) res.status(422).json({ error: "ساخت مستند بلند انجام نشد؛ هیچ ویدیویی منتشر نشد.", detail: error.message });
  }
});

// Protected YouTube upload. Uploads are PRIVATE by default; public publishing is deliberately not exposed.
function isAuthorizedBotRequest(req) {
  const expected = process.env.BOT_ADMIN_TOKEN || "";
  const supplied = String(req.get("x-bot-token") || "");
  if (!expected || !supplied) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(supplied);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

app.post("/api/publish", async (req, res) => {
  let generated;
  let requestId = "";
  try {
    if (!process.env.BOT_ADMIN_TOKEN) return res.status(503).json({ error: "Secure publishing is not configured." });
    if (!isAuthorizedBotRequest(req)) return res.status(401).json({ error: "Unauthorized." });
    if (!autoUploadAuthorized && req.body?.confirmUpload !== true) return res.status(403).json({ error: "First private upload requires explicit approval." });
    requestId = String(req.body.requestId || "");
    if (!/^[a-zA-Z0-9_-]{12,100}$/.test(requestId)) return res.status(400).json({ error: "A valid unique requestId is required." });
    const previous = uploadRequests[requestId];
    if (["uploaded_private", "uploaded_public"].includes(previous?.status)) return res.status(200).json(previous.response);
    if (previous) return res.status(409).json({ error: "This upload request was already started or failed; it will not be repeated.", requestStatus: previous.status });
    uploadRequests[requestId] = { status: "in_progress", startedAt: new Date().toISOString() };
    persistState();

    const requestedTopic = String(req.body.topic || "").trim().slice(0, 180);
    const picked = requestedTopic ? { category: "موضوع داغ", topic: requestedTopic } : chooseTopic();
    const research = await researchTopic(picked.topic);
    const script = await buildProfessionalVideoScript(picked.topic, research);
    if (!script || !research?.url) {
      uploadRequests[requestId] = { status: "failed", reason: "research_unavailable", finishedAt: new Date().toISOString() };
      persistState();
      return res.status(422).json({ error: "No reliable research source was found; nothing was uploaded." });
    }

    generated = await createCinematicVideo({ ...picked, research, script });
    const creditLines = (generated.credits || []).map(item => [item.title, item.artist, item.license, item.licenseUrl, item.source].filter(Boolean).join(" — "));
    const title = String(req.body.title || (picked.topic + " | دانستنی‌های ایران #Shorts")).slice(0, 100);
    const description = String(req.body.description || (script.map(part => part.text).join("\\n\\n") + "\\n\\nمنبع پژوهش: " + research.url + (creditLines.length ? "\\n\\nاعتبار تصاویر:\\n" + creditLines.join("\\n") : "") + "\\n\\n#دانستنی_های_ایران #ایران #Shorts")).slice(0, 5000);
    const youtube = getYouTube();
    const uploaded = await youtube.videos.insert({
      part: ["snippet", "status"],
      requestBody: {
        snippet: { title, description, categoryId: "27", defaultLanguage: "fa", defaultAudioLanguage: "fa", tags: ["دانستنی‌های ایران", "ایران", "دانستنی", "Shorts"] },
        status: { privacyStatus: "public", selfDeclaredMadeForKids: false }
      },
      media: { body: fs.createReadStream(generated.file), mimeType: "video/mp4" },
      notifySubscribers: false
    });
    const responseBody = {
      status: "uploaded_public", videoId: uploaded.data.id, title,
      privacyStatus: uploaded.data.status?.privacyStatus || "public",
      url: uploaded.data.id ? "https://www.youtube.com/watch?v=" + uploaded.data.id : null,
      message: "ویدیو پس از عبور از کنترل کیفیت به‌صورت عمومی منتشر شد."
    };
    uploadRequests[requestId] = { status: "uploaded_public", response: responseBody, finishedAt: new Date().toISOString() };
    autoUploadAuthorized = true;
    persistState();
    res.status(201).json(responseBody);
  } catch (error) {
    if (requestId && uploadRequests[requestId]?.status === "in_progress") {
      uploadRequests[requestId] = { status: "failed_or_unknown", finishedAt: new Date().toISOString() };
      try { persistState(); } catch (_) {}
    }
    console.error("Private YouTube upload failed:", error.message);
    if (!res.headersSent) res.status(502).json({ error: "بارگذاری خصوصی ویدیو ناموفق بود. جزئیات حساس حذف شدند." });
  } finally {
    if (generated?.dir) await fs.promises.rm(generated.dir, { recursive: true, force: true }).catch(() => {});
  }
});

// Ethical audience-growth studio: plans content and discovery tactics; never buys followers or spams.

async function scanGrowthOpportunities(force = false) {
  const intervalMs = 6 * 60 * 60 * 1000;
  if (!savedTokens) return { scanned: false, reason: "google_not_connected" };
  if (growthScanBusy) return { scanned: false, reason: "busy" };
  if (!force && lastGrowthScanAt && Date.now() - Date.parse(lastGrowthScanAt) < intervalMs) return { scanned: false, reason: "interval_not_elapsed" };
  growthScanBusy = true;
  try {
    const yt = getYouTube();
    const own = await yt.channels.list({ part: ["id"], mine: true });
    const ownId = own.data.items?.[0]?.id || "";
    const queries = ["دانستنی‌های جهان", "زندگی در کشورهای جهان", "اقتصاد جهان", "حقایق تاریخی جهان", "شگفتی‌های دنیا"];
    const known = new Set(growthOpportunities.map(x => x.videoId));
    const added = [];
    for (const q of queries) {
      const result = await yt.search.list({
        part: ["snippet"], q, type: ["video"], order: "viewCount",
        publishedAfter: new Date(Date.now() - 30 * 86400000).toISOString(),
        maxResults: 5, safeSearch: "strict", relevanceLanguage: "fa", regionCode: "IR"
      });
      for (const item of result.data.items || []) {
        const videoId = item.id?.videoId;
        const channelId = item.snippet?.channelId || "";
        if (!videoId || known.has(videoId) || channelId === ownId) continue;
        added.push({
          id: crypto.randomUUID(), videoId, title: String(item.snippet?.title || "").slice(0, 250),
          description: String(item.snippet?.description || "").slice(0, 1000),
          channelId, channelTitle: String(item.snippet?.channelTitle || "").slice(0, 150),
          publishedAt: item.snippet?.publishedAt || null,
          url: "https://www.youtube.com/watch?v=" + videoId,
          discoveredAt: new Date().toISOString(), status: "comment_draft_available"
        });
        known.add(videoId);
      }
    }
    const ids = added.map(x => x.videoId);
    if (ids.length) {
      const stats = await yt.videos.list({ part: ["statistics"], id: ids });
      const byId = new Map((stats.data.items || []).map(x => [x.id, x.statistics || {}]));
      for (const item of added) item.views = byId.get(item.videoId)?.viewCount || "0";
    }
    growthOpportunities.unshift(...added);
    growthOpportunities.splice(60);
    lastGrowthScanAt = new Date().toISOString();
    persistState();
    console.log("Organic growth opportunity scan completed:", added.length, "relevant videos.");
    return { scanned: true, added: added.length, lastScanAt: lastGrowthScanAt };
  } catch (error) {
    console.warn("Growth opportunity scan failed:", error.message);
    return { scanned: false, reason: "source_unavailable" };
  } finally { growthScanBusy = false; }
}

async function scanChannelAnalytics(force = false) {
  const intervalMs = 24 * 60 * 60 * 1000;
  if (!savedTokens) return { scanned: false, reason: "google_not_connected" };
  if (analyticsScanBusy) return { scanned: false, reason: "busy" };
  if (!force && lastAnalyticsScanAt && Date.now() - Date.parse(lastAnalyticsScanAt) < intervalMs) {
    return { scanned: false, reason: "interval_not_elapsed" };
  }
  analyticsScanBusy = true;
  try {
    // Restore the persisted OAuth credentials before calling YouTube Analytics.
    oauth2Client.setCredentials(savedTokens);
    const analytics = google.youtubeAnalytics({ version: "v2", auth: oauth2Client });
    const end = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const start = new Date(end.getTime() - 27 * 24 * 60 * 60 * 1000);
    const iso = d => d.toISOString().slice(0, 10);
    const report = await analytics.reports.query({
      ids: "channel==MINE",
      startDate: iso(start),
      endDate: iso(end),
      metrics: "views,estimatedMinutesWatched,averageViewDuration,subscribersGained,likes,comments,shares",
      dimensions: "video",
      sort: "-views",
      maxResults: 30
    });
    const headers = (report.data.columnHeaders || []).map(x => x.name);
    const rows = (report.data.rows || []).map(row => Object.fromEntries(headers.map((key, i) => [key, row[i]])));
    const insights = [];
    const totalViews = rows.reduce((sum, x) => sum + Number(x.views || 0), 0);
    const totalSubs = rows.reduce((sum, x) => sum + Number(x.subscribersGained || 0), 0);
    const totalMinutes = rows.reduce((sum, x) => sum + Number(x.estimatedMinutesWatched || 0), 0);
    if (!rows.length) {
      insights.push({ type: "data", text: "در بازه ۲۸ روزه هنوز داده تحلیلی قابل استفاده‌ای از یوتیوب دریافت نشد؛ بعد از ثبت داده‌های بیشتر دوباره بررسی می‌شود." });
    } else {
      insights.push({ type: "summary", text: "در ۲۸ روز اخیر، " + rows.length + " ویدیو در گزارش بررسی شد؛ مجموع بازدید " + totalViews + "، زمان تماشا " + Math.round(totalMinutes) + " دقیقه و مشترک جذب‌شده " + totalSubs + " نفر." });
      for (const item of rows.slice(0, 5)) {
        insights.push({
          type: "top_video", videoId: item.video, title: item.video,
          views: Number(item.views || 0),
          averageViewDurationSeconds: Number(item.averageViewDuration || 0),
          subscribersGained: Number(item.subscribersGained || 0),
          text: "ویدیوی " + item.video + ": " + Number(item.views || 0) + " بازدید، میانگین تماشا " + Math.round(Number(item.averageViewDuration || 0)) + " ثانیه و " + Number(item.subscribersGained || 0) + " مشترک جذب‌شده."
        });
      }
      const compactRows = rows.slice(0, 20).map(x => ({
        videoId: String(x.video || ""),
        views: Number(x.views || 0),
        watchMinutes: Number(x.estimatedMinutesWatched || 0),
        averageViewDurationSeconds: Number(x.averageViewDuration || 0),
        subscribersGained: Number(x.subscribersGained || 0),
        likes: Number(x.likes || 0),
        comments: Number(x.comments || 0),
        shares: Number(x.shares || 0)
      }));
      let learned = null;
      if (process.env.GROQ_API_KEY) {
        try {
          const ai = await fetch("https://api.groq.com/openai/v1/chat/completions", {
            method: "POST",
            headers: { "Authorization": "Bearer " + process.env.GROQ_API_KEY, "Content-Type": "application/json" },
            body: JSON.stringify({
              model: "openai/gpt-oss-120b",
              temperature: 0.25,
              max_completion_tokens: 1100,
              messages: [
                { role: "system", content: "تو موتور یادگیری و بهینه‌سازی یک کانال فارسی یوتیوب هستی. فقط بر اساس داده‌های واقعی ورودی تحلیل کن؛ هیچ عدد، عنوان، علت یا روندی را جعل نکن. اگر نمونه یا داده کم است صریحاً بگو. خروجی فقط JSON معتبر با کلیدهای summary، strengths، weaknesses، nextExperiments، productionRules و confidence باشد. strengths و weaknesses و nextExperiments و productionRules آرایه‌ای از رشته‌های کوتاه فارسی باشند. حداکثر 3 مورد برای هر آرایه. پیشنهادها باید قابل آزمون باشند: هوک آغازین، طول ویدیو، موضوع، روایت، دعوت به دنبال‌کردن و تعامل. از اسپم، خرید دنبال‌کننده، لایک/سابسکرایب ساختگی و نقض حق نشر دوری کن. این تحلیل فقط توصیه تولید می‌کند و اجازه تغییر کد، انتشار یا هزینه‌کرد ندارد." },
                { role: "user", content: "آمار واقعی ۲۸ روز کامل کانال (ردیف‌ها بر اساس بازدید مرتب‌اند): " + JSON.stringify(compactRows) + "\nبر اساس همین داده‌ها چرخه یادگیری بعدی را بساز." }
              ]
            }),
            signal: AbortSignal.timeout(25000)
          });
          if (ai.ok) {
            const payload = await ai.json();
            const raw = String(payload.choices?.[0]?.message?.content || "").replace(/^\s*```(?:json)?/i, "").replace(/```\s*$/, "").trim();
            const parsed = JSON.parse(raw);
            const arr = key => Array.isArray(parsed[key]) ? parsed[key].map(v => String(v).slice(0, 240)).slice(0, 3) : [];
            learned = {
              type: "ai_learning",
              summary: String(parsed.summary || "تحلیل هوش مصنوعی آماده شد.").slice(0, 500),
              strengths: arr("strengths"),
              weaknesses: arr("weaknesses"),
              nextExperiments: arr("nextExperiments"),
              productionRules: arr("productionRules"),
              confidence: String(parsed.confidence || "نامشخص").slice(0, 40),
              generatedAt: new Date().toISOString()
            };
          } else {
            console.warn("AI analytics learner returned HTTP", ai.status);
          }
        } catch (error) {
          console.warn("AI analytics learning unavailable; retaining measured metrics:", error.message);
        }
      }
      if (learned) insights.push(learned);
      else {
        const conversion = totalViews ? totalSubs / totalViews : 0;
        insights.push({
          type: "recommendation",
          text: conversion < 0.002
            ? "آزمون دعوت کوتاه و طبیعی به دنبال‌کردن را در پایان ویدیوها اجرا کن؛ این پیشنهاد به‌دلیل محدودیت دسترسی هوش مصنوعی از قواعد پایه استفاده می‌کند."
            : "موضوعات و قالب ویدیوهای موفق را با چند آزمایش تازه ادامه بده؛ این پیشنهاد به‌دلیل محدودیت دسترسی هوش مصنوعی از قواعد پایه استفاده می‌کند."
        });
      }
    }
    growthInsights.splice(0, growthInsights.length, ...insights);
    lastAnalyticsScanAt = new Date().toISOString();
    persistState();
    console.log("Channel analytics AI learning cycle completed:", rows.length, "video rows.");
    return { scanned: true, videos: rows.length, aiLearning: insights.some(x => x.type === "ai_learning"), lastScanAt: lastAnalyticsScanAt, insights };
  } catch (error) {
    const message = String(error.message || "");
    // YouTube Analytics API can be disabled at the Google Cloud project level.
    // Keep channel monitoring useful through the already-authorized YouTube Data API.
    if (/youtubeanalytics\.googleapis\.com|YouTube Analytics API has not been used|SERVICE_DISABLED|accessNotConfigured/i.test(message)) {
      try {
        const yt = getYouTube();
        const channel = await yt.channels.list({ part: ["snippet", "statistics"], mine: true, maxResults: 1 });
        const item = (channel.data.items || [])[0];
        if (item) {
          const stats = item.statistics || {};
          const title = item.snippet?.title || "کانال";
          const insights = [{
            type: "summary",
            source: "YouTube Data API",
            fallback: true,
            text: "گزارش تحلیلی جزئی فعلاً در دسترس نیست؛ آمار عمومی کانال «" + title + "»: " +
              Number(stats.viewCount || 0).toLocaleString("fa-IR") + " بازدید کل، " +
              Number(stats.subscriberCount || 0).toLocaleString("fa-IR") + " مشترک و " +
              Number(stats.videoCount || 0).toLocaleString("fa-IR") + " ویدیو."
          }, {
            type: "recommendation",
            fallback: true,
            text: "برای تحلیل بازدید ۲۸ روزه، زمان تماشا و جذب مشترک به تفکیک ویدیو، فعال‌سازی YouTube Analytics API در Google Cloud لازم است. تا آن زمان از آمار عمومی کانال استفاده می‌شود."
          }];
          growthInsights.splice(0, growthInsights.length, ...insights);
          lastAnalyticsScanAt = new Date().toISOString();
          persistState();
          console.warn("YouTube Analytics API disabled; public channel statistics fallback completed.");
          return { scanned: true, fallback: true, videos: 0, lastScanAt: lastAnalyticsScanAt, insights };
        }
      } catch (fallbackError) {
        console.warn("YouTube Data API fallback failed:", fallbackError.message);
      }
    }
    console.warn("Channel analytics scan failed:", message);
    return { scanned: false, reason: /scope|insufficient|forbidden|403/i.test(message) ? "analytics_scope_required" : "analytics_unavailable" };
  } finally {
    analyticsScanBusy = false;
  }
}
app.post("/api/growth-insights/scan", async (_req, res) => {
  if (!allowRequest(_req, res, "analytics-scan", 1, 24 * 60 * 60 * 1000, 2)) return;
  const result = await scanChannelAnalytics(false);
  if (!result.scanned && result.reason === "google_not_connected") return res.status(401).json({ error: "ابتدا اتصال گوگل/یوتیوب را برقرار کن." });
  if (!result.scanned && result.reason === "interval_not_elapsed") return res.json({ ...result, lastScanAt: lastAnalyticsScanAt, note: "برای جلوگیری از مصرف تکراری سهمیه، تحلیل حداکثر هر ۲۴ ساعت تازه می‌شود." });
  if (!result.scanned) return res.status(503).json({ error: result.reason === "analytics_scope_required" ? "دسترسی YouTube Analytics نیاز به تأیید دوباره اتصال گوگل دارد." : "دریافت آمار تحلیلی فعلاً ممکن نشد." , reason: result.reason });
  res.json(result);
});

app.get("/api/growth-insights", (_req, res) => {
  res.json({
    channel: "دانستنی‌های ایران",
    source: "YouTube Analytics API",
    period: "آخرین ۲۸ روز کامل",
    automaticLearning: true,
    scanIntervalHours: 24,
    lastScanAt: lastAnalyticsScanAt,
    count: growthInsights.length,
    items: growthInsights,
    note: "برای دریافت آمار تحلیلی، یک‌بار اتصال گوگل را پس از افزودن دسترسی Analytics دوباره تأیید کن."
  });
});

app.get("/api/growth-opportunities", (_req, res) => {
  res.json({
    channel: "دانستنی‌های ایران",
    automaticDiscovery: true,
    scanIntervalHours: 6,
    lastScanAt: lastGrowthScanAt,
    count: growthOpportunities.length,
    items: growthOpportunities.slice(0, 30),
    policy: "Discovery and relevant comment drafts only. No automated comments, unsolicited messages, subscriptions or artificial engagement."
  });
});
app.post("/api/growth-opportunities/scan", async (_req, res) => {
  if (!allowRequest(_req, res, "growth-opportunity-scan", 1, 6 * 60 * 60 * 1000, 2)) return;
  const result = await scanGrowthOpportunities(false);
  if (!result.scanned && result.reason === "google_not_connected") return res.status(401).json({ error: "ابتدا اتصال گوگل/یوتیوب را برقرار کن." });
  res.status(result.scanned || result.reason === "interval_not_elapsed" ? 200 : 503).json(result);
});
app.post("/api/growth-comment-draft", async (req, res) => {
  const videoId = String(req.body?.videoId || "").trim();
  const item = growthOpportunities.find(x => x.videoId === videoId);
  if (!item) return res.status(404).json({ error: "ویدیوی هدف در فهرست فرصت‌ها پیدا نشد." });
  if (item.commentDraft) return res.json({ videoId, draft: item.commentDraft, publishMode: "manual_only", cached: true, note: "این پیش‌نویس قبلاً ساخته شده است؛ انتشار فقط با اقدام دستی انجام می‌شود." });
  if (!allowRequest(req, res, "growth-comment-draft", 10, 60 * 60 * 1000, 30)) return;
  if (!process.env.GROQ_API_KEY) return res.status(503).json({ error: "هوش مصنوعی رایگان تنظیم نشده؛ هیچ هزینه‌ای انجام نمی‌شود." });
  try {
    const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST", headers: { "Authorization": "Bearer " + process.env.GROQ_API_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "openai/gpt-oss-120b", temperature: 0.65, max_completion_tokens: 220,
        messages: [
          { role: "system", content: "یک کامنت فارسی کوتاه، طبیعی، محترمانه و واقعاً مرتبط با محتوای ویدیوی داده‌شده بنویس. یک نکته یا پرسش ارزشمند اضافه کن. تبلیغ کانال، لینک، درخواست سابسکرایب، تعریف کلیشه‌ای، تکرار یا اسپم نداشته باشد. اگر اطلاعات کافی نیست، یک پرسش صادقانه و مرتبط مطرح کن. فقط متن کامنت." },
          { role: "user", content: "عنوان: " + item.title + "\nتوضیحات: " + item.description.slice(0, 700) }
        ] }),
      signal: AbortSignal.timeout(25000)
    });
    if (!response.ok) return res.status(response.status === 429 ? 429 : 502).json({ error: response.status === 429 ? "سهمیه رایگان هوش مصنوعی تمام شده؛ بعداً تلاش کن." : "ساخت پیش‌نویس ناموفق بود." });
    const data = await response.json();
    const draft = String(data.choices?.[0]?.message?.content || "").trim().replace(/^["'«]|["'»]$/g, "").slice(0, 500);
    if (!draft) throw new Error("empty draft");
    item.commentDraft = draft;
    item.commentDraftAt = new Date().toISOString();
    persistState();
    res.json({ videoId, draft, publishMode: "manual_only", note: "پیش‌نویس را بخوان و فقط در صورت مرتبط بودن، خودت منتشر کن." });
  } catch (error) {
    console.warn("Comment draft generation failed:", error.message);
    res.status(502).json({ error: "ساخت پیش‌نویس فعلاً ناموفق بود." });
  }
});

const growthRate = new Map();
app.get("/growth", (_req, res) => {
  res.type("html").send(`<!doctype html><html lang="fa" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>مرکز رشد کانال</title>
  <style>body{margin:0;background:#0b1220;color:#eef3fb;font:15px Tahoma,Arial;padding:20px}.wrap{max-width:760px;margin:auto}.panel{background:#111c2d;border:1px solid #2b3c55;border-radius:18px;padding:20px}textarea,input,button{width:100%;box-sizing:border-box;border-radius:12px;padding:13px;margin:8px 0;background:#17243a;color:white;border:1px solid #344761;font:inherit}button{background:#d6a746;color:#152033;font-weight:bold;cursor:pointer}pre{white-space:pre-wrap;line-height:2;font:14px Tahoma,Arial;background:#0d1727;padding:15px;border-radius:12px}small{color:#9eacc1;line-height:2}</style>
  <main class="wrap"><h2>مرکز رشد کانال دانستنی‌های ایران</h2><p>برنامه جذب مخاطب واقعی، بدون فالوور جعلی، اسپم یا تعامل ساختگی.</p><section class="panel"><label>موضوع یا هدف این هفته</label><textarea id="topic" rows="3" maxlength="500" placeholder="مثلاً رشد مخاطب علاقه‌مند به تاریخ و دانستنی‌های ایران"></textarea><label>پلتفرم‌های هدف</label><input id="platforms" maxlength="160" value="YouTube Shorts, YouTube Community, Instagram"><button id="go">ساخت برنامه رشد حرفه‌ای</button><small>خروجی شامل ایده‌های محتوا، شروع جذاب، عنوان و توضیحات، زمان‌بندی و شاخص‌های سنجش است.</small><hr><h3>یادگیری از آمار واقعی کانال</h3><p>گزارش ۲۸ روزه یوتیوب، ویدیوهای برتر و آزمایش‌های بعدی بر اساس داده‌های واقعی.</p><button id="refresh-insights" type="button">به‌روزرسانی تحلیل</button><div id="insights">در حال دریافت تحلیل…</div><hr><h3>فرصت‌های تعامل واقعی</h3><p>ربات هر ۶ ساعت ویدیوهای مرتبط و پربازدید را پیدا می‌کند و برایشان کامنت مرتبط پیشنهاد می‌دهد؛ ارسال کامنت فقط با بررسی و اقدام خودت است.</p><button id="scan">اکنون فرصت‌های جدید را پیدا کن</button><div id="opps">در حال دریافت فهرست…</div><pre id="result">موضوعت را وارد کن و روی ساخت برنامه بزن.</pre></section><p><a style="color:#e8c879" href="/">بازگشت به ربات</a></p></main>
  <script>const b=document.getElementById('go'),out=document.getElementById('result');b.onclick=async()=>{b.disabled=true;b.textContent='در حال ساخت…';out.textContent='در حال آماده‌سازی برنامه…';try{const r=await fetch('/api/growth-plan',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({topic:document.getElementById('topic').value,platforms:document.getElementById('platforms').value})});const j=await r.json();out.textContent=j.plan||j.error||'پاسخی دریافت نشد.'}catch(e){out.textContent='ارتباط برقرار نشد؛ دوباره تلاش کن.'}finally{b.disabled=false;b.textContent='ساخت برنامه رشد حرفه‌ای'}};async function loadGrowthInsights(){const box=document.getElementById('insights');if(!box)return;try{const r=await fetch('/api/growth-insights');const j=await r.json();box.textContent='آخرین تحلیل: '+(j.lastScanAt||'هنوز ثبت نشده')+' | تعداد موارد: '+(j.count||0);(j.items||[]).forEach(item=>{const p=document.createElement('p');p.style.cssText='padding:10px;background:#0d1727;border-radius:10px;line-height:1.9';p.textContent=item.text||item.summary||'';box.appendChild(p);for(const [label,values] of [['نقاط قوت',item.strengths],['نیازمند بهبود',item.weaknesses],['آزمایش بعدی',item.nextExperiments],['قواعد تولید',item.productionRules]])if(values?.length){const d=document.createElement('p');d.textContent=label+': '+values.join(' • ');box.appendChild(d)}})}catch(e){box.textContent='دریافت تحلیل ناموفق بود.'}}document.getElementById('refresh-insights')?.addEventListener('click',async()=>{const b=document.getElementById('refresh-insights');b.disabled=true;b.textContent='در حال تحلیل…';try{const r=await fetch('/api/growth-insights/scan',{method:'POST'});const j=await r.json();if(j.error)document.getElementById('insights').textContent=j.error;await loadGrowthInsights()}catch(e){document.getElementById('insights').textContent='تحلیل در دسترس نیست.'}finally{b.disabled=false;b.textContent='به‌روزرسانی تحلیل'}});loadGrowthInsights();
</script></html>`);
});

app.post("/api/growth-plan", async (req, res) => {
  const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "unknown").split(",")[0].trim();
  const now = Date.now();
  const recent = (growthRate.get(ip) || []).filter(t => now - t < 60 * 60 * 1000);
  if (recent.length >= 6) return res.status(429).json({ error: "سقف درخواست رایگان این ابزار در هر ساعت پر شده است؛ بعداً دوباره تلاش کن." });
  recent.push(now); growthRate.set(ip, recent);
  const topic = String(req.body?.topic || "رشد کانال دانستنی‌های ایران").trim().slice(0, 500);
  const platforms = String(req.body?.platforms || "YouTube Shorts, YouTube Community").trim().slice(0, 160);
  if (!process.env.GROQ_API_KEY) return res.status(503).json({ error: "کلید هوش مصنوعی رایگان تنظیم نشده است؛ هیچ هزینه‌ای انجام نمی‌شود." });
  try {
    const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer " + process.env.GROQ_API_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "openai/gpt-oss-120b", temperature: 0.7, max_completion_tokens: 2200,
        messages: [
          { role: "system", content: "تو مدیر ارشد رشد ارگانیک یک رسانه آموزشی فارسی هستی. برای کانال «دانستنی‌های ایران» برنامه‌ای عملی، خلاق، واقع‌گرایانه و قابل اجرا بساز. هدف رشد سریع اما پایدار جامعه مخاطب واقعی است. هرگز خرید فالوور، ربات، اسپم، کامنت انبوه، تعامل ساختگی، فریب مخاطب یا نقض قوانین پلتفرم را پیشنهاد نکن. هیچ رشد یا درآمدی را تضمین نکن. پاسخ فارسی و با تیترهای روشن باشد. شامل: جایگاه‌سازی و مخاطب هدف، 10 ایده محتوای کوتاه با هوک 3 ثانیه‌ای، 5 عنوان و ایده تصویر بندانگشتی، تقویم اجرایی 14 روزه، متن دعوت به دنبال‌کردن بدون التماس، روش بازنشر بومی‌شده در پلتفرم‌های انتخابی، روش همکاری با سازندگان هم‌موضوع، آزمون A/B، شاخص‌های هفتگی (نگهداشت، نرخ کلیک، تماشای کامل، بازگشت مخاطب و تبدیل به دنبال‌کننده) و معیار تصمیم‌گیری برای اصلاح برنامه. محتوا باید اصیل و ارزش‌افزا باشد؛ صرفاً تکرار کلیپ دیگران نباشد. انتشار و پیام‌رسانی خودکار انجام نده." },
          { role: "user", content: "هدف/موضوع: " + topic + "\\nپلتفرم‌ها: " + platforms + "\\nبرای کانال «دانستنی‌های ایران» برنامه‌ای دقیق و اجرایی بده." }
        ]
      }),
      signal: AbortSignal.timeout(30000)
    });
    if (!response.ok) {
      if (response.status === 429) return res.status(429).json({ error: "سهمیه رایگان هوش مصنوعی موقتاً تمام شده؛ هیچ پرداختی انجام نمی‌شود." });
      throw new Error("AI provider HTTP " + response.status);
    }
    const data = await response.json();
    const plan = data.choices?.[0]?.message?.content?.trim();
    if (!plan) throw new Error("Empty AI response");
    res.json({ plan, generatedAt: new Date().toISOString(), publishing: "manual_approval_required" });
  } catch (error) {
    console.error("Growth plan generation failed:", error.message);
    res.status(502).json({ error: "ساخت برنامه رشد فعلاً ناموفق بود. بعداً دوباره تلاش کن؛ هیچ هزینه‌ای انجام نشده." });
  }
});

// In-app command chat. Only read-only account actions and content planning are exposed here.
app.get("/api/chat/history", (_req, res) => {
  res.json({ messages: chatHistory.slice(-40) });
});
app.post("/api/chat", async (req, res) => {
  if (!allowRequest(req, res, "chat", 30, 60 * 60 * 1000, 120)) return;
  const message = String(req.body?.message || "").trim().slice(0, 1000);
  if (!message) return res.status(400).json({ error: "پیام خالی است." });
  const normalized = message.toLowerCase();
  let reply = "";
  let actionUrl = null;
  try {
    if (/جذب (?:ممبر|فالوور|دنبال.?کننده)|رشد کانال|مخاطب بیشتر|جامعه بزرگ/.test(normalized)) {
      reply = "مرکز رشد کانال آماده است. برنامه جذب مخاطب واقعی، ایده‌های وایرال‌پذیر و تقویم انتشار را از اینجا بساز. از فالوور جعلی و اسپم استفاده نمی‌کنیم.";
      actionUrl = "/growth";
    } else if (/ویدیو|کلیپ|انیمیشن/.test(normalized) && /بساز|تولید|درست کن|آماده کن|ساخت/.test(normalized)) {
      const topicMatch = message.match(/(?:درباره|راجع به|در مورد|از موضوع)\s+(.+)/i);
      const requestedTopic = topicMatch ? topicMatch[1].replace(/[.!؟?]+$/, "").trim().slice(0, 180) : "";
      const topic = requestedTopic || chooseTopic().topic;
      reply = "درخواست ساخت ویدیو ثبت شد. برای ساخت فایل MP4 روی لینک زیر بزن؛ ویدیو با گویندگی فارسی و تصویرهای مستند/صحنه‌های متحرک آماده می‌شود. هیچ آپلودی در یوتیوب انجام نمی‌شود.";
      actionUrl = "/api/video?topic=" + encodeURIComponent(topic);
    } else if (process.env.GROQ_API_KEY) {
      const messages = [
        { role: "system", content: "تو دستیار هوشمند فارسی‌زبان برنامه «ربات هوشمند» برای کانال «دانستنی‌های ایران» هستی. طبیعی، دقیق، مفید و شفاف پاسخ بده. می‌توانی درباره موضوعات عمومی گفتگو کنی، ایده و سناریو بسازی و درباره مدیریت کانال راهنمایی بدهی. هیچ‌گاه ادعا نکن کاری را در یوتیوب، Railway یا سرویس دیگری انجام داده‌ای مگر اینکه ابزار مربوطه واقعاً اجرا شده باشد. تو اجازه اجرای ابزار، انتشار، آپلود، خرید، پرداخت یا تغییر تنظیمات را نداری؛ برای چنین کارهایی فقط راهنمایی بده و تأیید صریح کاربر را لازم بدان. اگر مطمئن نیستی، صادقانه بگو. پاسخ را به فارسی و متناسب با پرسش کاربر بنویس." },
        ...chatHistory.slice(-12).map(item => ({ role: item.role === "assistant" ? "assistant" : "user", content: String(item.text || "").slice(0, 3000) })),
        { role: "user", content: message }
      ];
      const aiResponse = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: { "Authorization": "Bearer " + process.env.GROQ_API_KEY, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "openai/gpt-oss-120b", messages, temperature: 0.6, max_completion_tokens: 1200 }),
        signal: AbortSignal.timeout(30000)
      });
      if (!aiResponse.ok) {
        const status = aiResponse.status;
        if (status === 429) throw new Error("AI_FREE_QUOTA");
        throw new Error("AI_PROVIDER_HTTP_" + status);
      }
      const aiData = await aiResponse.json();
      reply = aiData.choices?.[0]?.message?.content?.trim() || "پاسخی از هوش مصنوعی دریافت نشد؛ دوباره تلاش کن.";
    } else if (/راهنما|کمک|چه کار|دستور/.test(normalized)) {
      reply = "می‌توانی این دستورها را بنویسی:\\n• وضعیت ربات\\n• اطلاعات کانال\\n• ویدیوهای اخیر کانال\\n• موضوع جدید پیشنهاد بده\\n• برنامه محتوایی بساز\\n\\nانتشار عمومی و آپلود از این چت عمداً قفل است تا بدون تأیید تو ویدیویی منتشر نشود.";
    } else if (/وضعیت|آنلاین|سلامت/.test(normalized)) {
      reply = "وضعیت ربات: آنلاین\\nاتصال گوگل: " + (savedTokens ? "متصل" : "متصل نیست") + "\\nذخیره‌سازی پایدار: فعال\\nتأیید انتشار عمومی: لازم است.";
    } else if (/اطلاعات کانال|کانال من|مشخصات کانال/.test(normalized)) {
      const yt = getYouTube();
      const result = await yt.channels.list({ part: ["snippet", "statistics"], mine: true });
      const c = result.data.items?.[0];
      if (!c) reply = "کانال متصل‌شده پیدا نشد.";
      else reply = "کانال متصل است: " + c.snippet.title + "\\nشناسه: " + c.id + "\\nتعداد ویدیوها: " + (c.statistics?.videoCount || "نامشخص") + "\\nبازدید کل: " + (c.statistics?.viewCount || "نامشخص");
    } else if (/ویدیو بساز|ویدیو تولید کن|فایل ویدیو/.test(normalized)) {
      reply = "برای ساخت فایل ویدیویی از مسیر تولید ویدیو استفاده کن. این نسخه چت هنوز تولید ویدیو را مستقیماً اجرا نمی‌کند؛ هیچ ویدیویی بدون بررسی کیفیت به کانال فرستاده نمی‌شود.";
      actionUrl = "/api/video";
    } else if (/ویدیوهای اخیر|آخرین ویدیو|آپلودها|بارگذاری‌های کانال/.test(normalized)) {
      const yt = getYouTube();
      const ch = await yt.channels.list({ part: ["contentDetails"], mine: true });
      const playlistId = ch.data.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
      if (!playlistId) reply = "فهرست ویدیوهای کانال پیدا نشد.";
      else {
        const result = await yt.playlistItems.list({ part: ["snippet","contentDetails"], playlistId, maxResults: 5 });
        const items = result.data.items || [];
        reply = items.length ? "آخرین ویدیوهای کانال:\\n" + items.map((v,i)=>(i+1)+". "+v.snippet.title).join("\\n") : "هنوز ویدیویی در فهرست کانال نیست.";
        actionUrl = "/videos";
      }
    } else if (/موضوع|ایده/.test(normalized)) {
      const picked = chooseTopic();
      const research = await researchTopic(picked.topic);
      reply = "موضوع پیشنهادی: " + picked.topic + "\\nدسته: " + picked.category + (research?.url ? "\\nمنبع پژوهش: " + research.url : "\\nبرای این موضوع منبع خودکار پیدا نشد؛ قبل از ساخت باید بررسی شود.");
    } else if (/برنامه|متن|سناریو|اسکریپت/.test(normalized)) {
      const picked = chooseTopic();
      const research = await researchTopic(picked.topic);
      const script = buildShortScript(picked.topic, research);
      reply = script ? "برنامه محتوایی آماده بازبینی است.\\nموضوع: " + picked.topic + "\\n\\n" + script.map(x=>x.section + ": " + x.text).join("\\n\\n") + "\\n\\nمنبع: " + research.url : "برای موضوع انتخاب‌شده منبع پژوهشی قابل اتکا پیدا نشد؛ متن ساخته یا منتشر نشد.";
    } else if (/منتشر|عمومی|آپلود کن/.test(normalized)) {
      reply = "برای امنیت کانال، دستور انتشار از چت عمومی اجرا نمی‌شود. ابتدا باید ویدیو را بررسی کنی و انتشار را جداگانه و صریح تأیید کنی.";
    } else {
      reply = "پیامت دریافت شد. برای اجرای مطمئن، لطفاً دستور را مشخص‌تر بنویس؛ مثلاً «وضعیت ربات»، «اطلاعات کانال»، «موضوع جدید پیشنهاد بده» یا «برنامه محتوایی بساز».";
    }
  } catch (error) {
    console.error("In-app chat failed:", error.message);
    if (error.message === "AI_FREE_QUOTA") reply = "سهمیه رایگان هوش مصنوعی فعلاً تمام شده است. هیچ هزینه‌ای انجام نمی‌شود؛ بعداً دوباره تلاش کن.";
    else if (process.env.GROQ_API_KEY) reply = "اتصال هوش مصنوعی فعلاً پاسخ نداد. هیچ هزینه‌ای انجام نشده؛ کمی بعد دوباره تلاش کن.";
    else reply = savedTokens ? "اجرای این دستور ناموفق بود. اتصال یا دسترسی کانال را بررسی می‌کنم." : "ابتدا حساب گوگل را از بخش اتصال گوگل متصل کن.";
  }
  chatHistory.push({ role: "user", text: message, at: new Date().toISOString() });
  chatHistory.push({ role: "assistant", text: reply, at: new Date().toISOString() });
  if (chatHistory.length > 40) chatHistory.splice(0, chatHistory.length - 40);
  try { persistState(); } catch (error) { console.error("Chat history persistence failed:", error.message); }
  res.json({ reply, actionUrl });
});


app.get("/brand", (_req, res) => {
  res.type("html").send(`<!doctype html><html lang="fa" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>مدیریت برند | ربات هوشمند</title>
  <style>body{margin:0;background:#0b1220;color:#eef3fb;font-family:Tahoma,Arial,sans-serif}.wrap{max-width:760px;margin:32px auto;padding:18px}.card{background:#111c2d;border:1px solid #2b3c55;border-radius:18px;padding:22px;margin:14px 0}.muted{color:#9eafc7;line-height:1.9}.tag{color:#e8c879}a{color:#e8c879}h1{font-size:23px}</style></head><body><main class="wrap">
  <p><a href="/">← بازگشت به داشبورد</a></p><h1>مدیریت برند کانال</h1><p class="muted">پیشنهاد آماده برای بازطراحی هویت کانال</p>
  <section class="card"><h2 class="tag">دانستنی‌های ایران</h2><p>شعار: دانستنی‌های شگفت‌انگیز، واقعی و دیدنی</p><p class="muted">هویت کانال برای کشف رازهای تاریخی ایران، اسرار جهان، فضا و سیارات، حیوانات شگفت‌انگیز، فناوری و هوش مصنوعی، عجایب طبیعت و دانستنی‌های عجیب و واقعی.</p></section>
  <section class="card"><h3>توضیحات پیشنهادی کانال</h3><p class="muted">به کانال دانستنی‌های ایران خوش آمدید؛ جایی برای کشف رازهای تاریخی ایران، اسرار جهان، فضا و سیارات، حیوانات شگفت‌انگیز، فناوری و هوش مصنوعی، عجایب طبیعت و دانستنی‌های عجیب و واقعی. هر ویدئو فرصتی برای یادگیری یک حقیقت تازه است.</p></section>
  <section class="card"><h3>اعمال تغییرات در یوتیوب</h3><p class="muted">این صفحه هویت پیشنهادی را آماده و متمرکز می‌کند. YouTube Data API امکان تغییر تصویر پروفایل کانال را ارائه نمی‌کند؛ بنابراین ربات نمی‌تواند ادعا کند عکس یا نام را در کانال تغییر داده است.</p><p><a href="https://studio.youtube.com/channel/" target="_blank" rel="noopener">باز کردن YouTube Studio برای اعمال تغییرات</a></p></section>
  <section class="card"><h3>وضعیت اتصال</h3><p class="muted">اتصال گوگل: ${savedTokens ? "متصل" : "نیازمند اتصال"}</p><p class="muted">شناسه کانال از مسیر <a href="/channel">/channel</a> قابل بررسی است.</p></section>
  </main></body></html>`);
});

// Create the state file immediately so storage readiness is visible after startup.
persistState();

app.listen(process.env.PORT || 3000, () => {
  console.log(`YouTube Smart Bot listening on port ${process.env.PORT || 3000}`);
  startTopicScheduler();
});