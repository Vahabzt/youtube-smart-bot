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


const fs = require("fs");
const os = require("os");
const path = require("path");
const { promisify } = require("util");
const { execFile } = require("child_process");
const runFile = promisify(execFile);
const sharp = require("sharp");
const ffmpegPath = require("ffmpeg-static");

function xmlEscape(value) {
  return String(value || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
async function ensurePersianFont() {
  const fontDir = path.join(os.homedir(), ".local", "share", "fonts");
  const fontPath = path.join(fontDir, "NotoNaskhArabic.ttf");
  await fs.promises.mkdir(fontDir, { recursive: true });
  try {
    await fs.promises.access(fontPath);
  } catch (_) {
    const fontUrl = "https://raw.githubusercontent.com/google/fonts/main/ofl/notonaskharabic/NotoNaskhArabic%5Bwght%5D.ttf";
    const response = await fetch(fontUrl, { headers: { "User-Agent": "YouTubeSmartBot/1.0" } });
    if (!response.ok) throw new Error("Persian font download failed: HTTP " + response.status);
    await fs.promises.writeFile(fontPath, Buffer.from(await response.arrayBuffer()));
  }
  await runFile("fc-cache", ["-f", fontDir], { timeout: 20000 });
}
function makeSlideSvg(heading, body, index, total, source) {
  const lines = [];
  const words = String(body || "").split(/\s+/);
  let line = "";
  for (const word of words) {
    if ((line + " " + word).trim().length > 27 && line) { lines.push(line); line = word; }
    else line = (line + " " + word).trim();
  }
  if (line) lines.push(line);
  const visible = lines.slice(0, 5);
  const bodySvg = visible.map((item, n) =>
    '<text x="900" y="' + (470 + n * 82) + '" text-anchor="end" font-size="43" font-family="Noto Naskh Arabic" direction="rtl" unicode-bidi="plaintext" fill="#ffffff">' + xmlEscape(item) + '</text>'
  ).join("");
  return '<svg width="1080" height="1920" xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#102b46"/><stop offset="1" stop-color="#176b70"/></linearGradient></defs><rect width="1080" height="1920" fill="url(#g)"/><circle cx="890" cy="240" r="260" fill="#ffffff" opacity=".06"/><circle cx="120" cy="1650" r="360" fill="#ffffff" opacity=".05"/><text x="900" y="190" text-anchor="end" font-size="42" font-family="Noto Naskh Arabic" direction="rtl" unicode-bidi="plaintext" fill="#b9e8dd">دانستنی‌های ایران</text><text x="900" y="340" text-anchor="end" font-size="58" font-family="Noto Naskh Arabic" direction="rtl" unicode-bidi="plaintext" font-weight="bold" fill="#ffd166">' + xmlEscape(heading) + '</text>' + bodySvg + '<text x="900" y="1740" text-anchor="end" font-size="30" font-family="Noto Naskh Arabic" direction="rtl" unicode-bidi="plaintext" fill="#d7e8ef">وهاب طرهان | ربات هوشمند</text><text x="900" y="1820" text-anchor="end" font-size="24" font-family="Noto Naskh Arabic" direction="rtl" unicode-bidi="plaintext" fill="#b9d1d9">' + (index + 1) + ' / ' + total + (source ? '  •  منبع: ویکی‌پدیا' : '') + '</text></svg>';
}
async function createShortVideo(plan) {
  await ensurePersianFont();
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "yt-smart-"));
  try {
    const sections = plan.script;
    const audioParts = [];
    let narrationAvailable = true;
    for (const section of sections) {
      const textPart = String(section.text || "").slice(0, 190);
      const ttsUrl = "https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=fa&ttsspeed=1&q=" + encodeURIComponent(textPart);
      try {
        const ttsResponse = await fetch(ttsUrl, { headers: { "User-Agent": "Mozilla/5.0" } });
        if (!ttsResponse.ok) throw new Error("Persian voice service returned HTTP " + ttsResponse.status);
        audioParts.push(Buffer.from(await ttsResponse.arrayBuffer()));
      } catch (voiceError) {
        console.warn("Persian narration unavailable; creating caption-only video:", voiceError.message);
        narrationAvailable = false;
        audioParts.length = 0;
        break;
      }
    }
    const audioPath = path.join(dir, "voice.mp3");
    if (narrationAvailable && audioParts.length) await fs.promises.writeFile(audioPath, Buffer.concat(audioParts));
    const slides = [];
    for (let n = 0; n < sections.length; n++) {
      const slidePath = path.join(dir, "slide" + n + ".jpg");
      const svg = makeSlideSvg(n === 0 ? plan.topic : sections[n].section, sections[n].text, n, sections.length, plan.research?.url);
      await sharp(Buffer.from(svg)).jpeg({ quality: 88 }).toFile(slidePath);
      slides.push(slidePath);
    }
    const duration = Math.max(12, sections.reduce((sum, s) => sum + Number(s.seconds || 10), 0));
    const args = [];
    for (let n = 0; n < slides.length; n++) args.push("-loop", "1", "-t", String(Number(sections[n].seconds || 10)), "-i", slides[n]);
    const filter = slides.map((_, n) => "[" + n + ":v]scale=1080:1920,setsar=1,format=yuv420p[v" + n + "]").join(";") + ";" +
      slides.map((_, n) => "[v" + n + "]").join("") + "concat=n=" + slides.length + ":v=1:a=0[outv]";
    if (narrationAvailable && audioParts.length) args.push("-i", audioPath);
    args.push("-filter_complex", filter, "-map", "[outv]", "-t", String(duration),
      "-r", "30", "-c:v", "libx264", "-preset", "veryfast", "-crf", "24");
    if (narrationAvailable && audioParts.length) args.push("-map", slides.length + ":a", "-c:a", "aac", "-b:a", "128k");
    args.push("-movflags", "+faststart", path.join(dir, "short.mp4"));
    await runFile(ffmpegPath, args, { timeout: 120000, maxBuffer: 1024 * 1024 * 4 });
    return { dir, file: path.join(dir, "short.mp4") };
  } catch (error) {
    await fs.promises.rm(dir, { recursive: true, force: true });
    throw error;
  }
}

// Creates a downloadable vertical MP4. No YouTube login or auto-publishing is required.
app.get("/api/video", async (_req, res) => {
  let generated;
  try {
    const picked = chooseTopic();
    const research = await researchTopic(picked.topic);
    const script = buildShortScript(picked.topic, research);
    if (!script || !research?.url) return res.status(422).json({ error: "برای این موضوع منبع معتبر پیدا نشد؛ ویدیو ساخته نشد." });
    generated = await createShortVideo({ ...picked, research, script });
    res.setHeader("Content-Type", "video/mp4");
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

app.listen(process.env.PORT || 3000, () => {
  console.log(`YouTube Smart Bot listening on port ${process.env.PORT || 3000}`);
});
