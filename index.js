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

app.get("/", (req, res) => {
  res.send("YouTube Smart Bot is ready!");
});

app.get("/auth/google", (req, res) => {
  const url = oauth2Client.generateAuthUrl({
    access_type: "offline",
    scope: [
      "https://www.googleapis.com/auth/youtube.readonly"
    ]
  });
  res.redirect(url);
});

app.get("/oauth2callback", async (req, res) => {
  try {
    const { tokens } = await oauth2Client.getToken(req.query.code);
    res.send("اتصال گوگل با موفقیت انجام شد. توکن‌ها را در سرور امن ذخیره کن.");
  } catch (error) {
    res.status(500).send("خطا در اتصال گوگل");
  }
});

app.get("/health", (req, res) => {
  res.json({ status: "online" });
});

app.listen(process.env.PORT || 3000, () => {
  console.log("YouTube Smart Bot started");
});
