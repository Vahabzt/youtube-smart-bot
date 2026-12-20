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
    scope: ["https://www.googleapis.com/auth/youtube"]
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

app.listen(process.env.PORT || 3000, () => {
  console.log(`YouTube Smart Bot listening on port ${process.env.PORT || 3000}`);
});
