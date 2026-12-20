
const express = require("express");
const { google } = require("googleapis");
require("dotenv").config();

const app = express();
app.use(express.json());

const oauth2Client = new google.auth.OAuth2(
  process.env.GOOGLE_CLIENT_ID,
  process.env.GOOGLE_CLIENT_SECRET,
  process.env.GOOGLE_REDIRECT_URI
);

let savedTokens = null;

app.get("/", (req, res) => {
  res.send("YouTube Smart Bot is ready!");
});

app.get("/auth/google", (req, res) => {
  const url = oauth2Client.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope: [
      "https://www.googleapis.com/auth/youtube.readonly"
    ]
  });
  res.redirect(url);
});

app.get("/oauth2callback", async (req, res) => {
  try {
    const { tokens } = await oauth2Client.getToken(req.query.code);
    savedTokens = tokens;
    oauth2Client.setCredentials(tokens);
    res.send("اتصال گوگل موفق بود. ربات آماده بررسی کانال است.");
  } catch (error) {
    console.error(error);
    res.status(500).send("خطا در اتصال گوگل");
  }
});

app.get("/channel", async (req, res) => {
  if (!savedTokens) {
    return res.status(401).send("ابتدا گوگل را متصل کنید: /auth/google");
  }

  try {
    const youtube = google.youtube({
      version: "v3",
      auth: oauth2Client
    });

    const result = await youtube.channels.list({
      part: ["snippet", "statistics"],
      mine: true
    });

    res.json(result.data);
  } catch (error) {
    console.error(error);
    res.status(500).send("خطا در دریافت اطلاعات کانال");
  }
});

app.get("/health", (req, res) => {
  res.json({ status: "online" });
});

app.listen(process.env.PORT || 3000, () => {
  console.log("YouTube Smart Bot started");
});
