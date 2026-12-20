const express = require("express");
const crypto = require("crypto");
const { google } = require("googleapis");
require("dotenv").config();

const app = express();
app.use(express.json());

const required = ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_REDIRECT_URI"];
for (const key of required) {
  if (!process.env[key]) console.warn(`Missing environment variable: ${key}`);
}

const oauth2Client = new google.auth.OAuth2(
  process.env.GOOGLE_CLIENT_ID,
  process.env.GOOGLE_CLIENT_SECRET,
  process.env.GOOGLE_REDIRECT_URI
);

// Temporary in-memory session. Configure persistent encrypted storage before production.
let savedTokens = null;
let pendingState = null;

function getYouTube() {
  if (!savedTokens) throw new Error("Google account is not connected. Visit /auth/google first.");
  oauth2Client.setCredentials(savedTokens);
  return google.youtube({ version: "v3", auth: oauth2Client });
}

app.get("/", (_req, res) => {
  res.type("html").send(`
    <h1>YouTube Smart Bot</h1>
    <p>Service is running.</p>
    <ul>
      <li><a href="/auth/google">Connect Google / YouTube</a></li>
      <li><a href="/channel">Channel information</a></li>
      <li><a href="/videos">Recent uploads (private OAuth)</a></li>
      <li><a href="/public-feed">Public channel feed (no Google login)</a></li>
      <li><a href="/health">Health check</a></li>
    </ul>
  `);
});

app.get("/health", (_req, res) => {
  res.json({ status: "online", googleConfigured: required.every(k => !!process.env[k]), connected: !!savedTokens });
});

app.get("/auth/google", (_req, res) => {
  if (!required.every(k => !!process.env[k])) {
    return res.status(503).send("Google OAuth environment variables are not configured.");
  }
  pendingState = crypto.randomBytes(24).toString("hex");
  const url = oauth2Client.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    state: pendingState,
    scope: ["https://www.googleapis.com/auth/youtube.upload", "https://www.googleapis.com/auth/youtube.readonly"]
  });
  res.redirect(url);
});

app.get("/oauth2callback", async (req, res) => {
  try {
    if (!pendingState || req.query.state !== pendingState) {
      return res.status(400).send("Invalid or expired OAuth state. Start again at /auth/google.");
    }
    pendingState = null;
    if (req.query.error) return res.status(400).send("Google authorization was not completed.");
    const { tokens } = await oauth2Client.getToken(req.query.code);
    savedTokens = { ...savedTokens, ...tokens };
    oauth2Client.setCredentials(savedTokens);
    res.send("اتصال گوگل موفق بود. برای بررسی کانال به /channel بروید.");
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
  { category: "تاریخ ایران", topics: ["چرا تخت جمشید ساخته شد؟", "راه ابریشم چه نقشی در ایران داشت؟", "زندگی روزمره در ایران باستان چگونه بود؟", "قدیمی‌ترین شهرهای ایران کدام‌اند؟"] },
  { category: "دانستنی‌های ایران", topics: ["قنات چگونه آب را به دل کویر می‌رساند؟", "بادگیرهای ایرانی چطور خانه را خنک می‌کردند؟", "دریاچه ارومیه چرا اهمیت دارد؟", "جنگل‌های هیرکانی چه ویژگی خاصی دارند؟"] },
  { category: "فرهنگ و معماری", topics: ["راز معماری خانه‌های کویری چیست؟", "چرا گنبدهای ایرانی کاشی‌کاری می‌شوند؟", "قدمت نوروز به کجا می‌رسد؟", "چرا بازارهای قدیمی ایران سرپوشیده‌اند؟"] },
  { category: "طبیعت و جغرافیا", topics: ["چرا ایران چهار فصل متفاوت دارد؟", "بلندترین قله‌های ایران چه ویژگی‌هایی دارند؟", "غارهای نمکی ایران چگونه شکل می‌گیرند؟", "جزیره هرمز چرا رنگارنگ است؟"] }
];
const recentTopics = [];
async function researchTopic(topic) {
  const searchTerm = encodeURIComponent(String(topic).replace(/[؟?]/g, ""));
  const response = await fetch("https://fa.wikipedia.org/api/rest_v1/page/summary/" + searchTerm, {
    headers: { "User-Agent": "YouTubeSmartBot/1.0 (educational channel)" }
  });
  if (!response.ok) return null;
  const data = await response.json();
  if (!data.extract) return null;
  return { title: data.title, extract: data.extract, url: data.content_urls?.desktop?.page || null };
}

function buildShortScript(topic, research) {
  if (!research?.extract) return null;
  const fact = research.extract.trim();
  return [
    { section: "قلاب", seconds: 5, text: "یک حقیقت جالب درباره «" + topic + "» وجود دارد که شاید نشنیده باشی!" },
    { section: "روایت", seconds: 30, text: fact },
    { section: "پایان", seconds: 7, text: "این هم یک دانستنی دیگر از ایران. برای دیدن موضوع‌های بیشتر، کانال دانستنی‌های ایران را دنبال کن." }
  ];
}

function chooseTopic() {
  const choices = topicPool.flatMap(group => group.topics.map(topic => ({ topic, category: group.category })))
    .filter(item => !recentTopics.includes(item.topic));
  const chosen = choices[Math.floor(Math.random() * choices.length)] || { topic: "شگفتی‌های ایران", category: "دانستنی‌های ایران" };
  recentTopics.unshift(chosen.topic);
  recentTopics.splice(20);
  return chosen;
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

app.listen(process.env.PORT || 3000, () => {
  console.log(`YouTube Smart Bot listening on port ${process.env.PORT || 3000}`);
});
