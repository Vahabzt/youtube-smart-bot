const fs = require("fs");
const os = require("os");
const path = require("path");
const { promisify } = require("util");
const { execFile } = require("child_process");
const { createCanvas, GlobalFonts, loadImage } = require("@napi-rs/canvas");
const ffmpeg = require("ffmpeg-static");
const run = promisify(execFile);

const W = 720, H = 1280;
const UA = "YouTubeSmartBot/2.0 (educational video; Wikimedia Commons media attribution included)";

async function commonsImages(topic, title, limit = 3) {
  const terms = [title, topic].filter(Boolean);
  for (const term of terms) {
    try {
      const url = new URL("https://commons.wikimedia.org/w/api.php");
      url.search = new URLSearchParams({
        action: "query", generator: "search", gsrsearch: term, gsrnamespace: "6",
        gsrlimit: String(limit), prop: "imageinfo", iiprop: "url|extmetadata",
        iiurlwidth: "1080", format: "json", origin: "*"
      }).toString();
      const response = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(18000) });
      if (!response.ok) continue;
      const data = await response.json();
      const pages = Object.values(data.query?.pages || {});
      const found = pages.map(p => {
        const info = p.imageinfo?.[0] || {};
        const meta = info.extmetadata || {};
        const plain = v => String(v?.value || "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
        return {
          url: info.thumburl || info.url,
          title: p.title || "",
          artist: plain(meta.Artist) || "Wikimedia Commons contributor",
          license: plain(meta.LicenseShortName) || "See source page",
          source: info.descriptionurl || ""
        };
      }).filter(x => x.url && /\.(jpe?g|png|webp)(\?|$)/i.test(x.url));
      if (found.length) return found.slice(0, limit);
    } catch (_) {}
  }
  return [];
}

async function fetchImage(item, destination) {
  try {
    const response = await fetch(item.url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(25000) });
    if (!response.ok) return false;
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length < 12000 || bytes.length > 18 * 1024 * 1024) return false;
    await fs.promises.writeFile(destination, bytes);
    return true;
  } catch (_) { return false; }
}

async function ensureFont() {
  const font = path.join(os.tmpdir(), "NotoNaskhArabic.ttf");
  try { await fs.promises.access(font); }
  catch {
    const r = await fetch("https://raw.githubusercontent.com/google/fonts/main/ofl/notonaskharabic/NotoNaskhArabic%5Bwght%5D.ttf", { signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error("Persian font download failed");
    await fs.promises.writeFile(font, Buffer.from(await r.arrayBuffer()));
  }
  GlobalFonts.registerFromPath(font, "Noto Naskh Arabic");
}

function makeOverlay(topic, section, index, total, credit) {
  const c = createCanvas(W, H), x = c.getContext("2d");
  const shade = x.createLinearGradient(0, 0, 0, H);
  shade.addColorStop(0, "rgba(4,14,28,0.68)");
  shade.addColorStop(0.35, "rgba(4,14,28,0.02)");
  shade.addColorStop(0.58, "rgba(4,14,28,0.04)");
  shade.addColorStop(1, "rgba(4,14,28,0.88)");
  x.fillStyle = shade; x.fillRect(0, 0, W, H);
  x.direction = "rtl"; x.textAlign = "right";
  x.fillStyle = "#f4d28a"; x.font = 'bold 27px "Noto Naskh Arabic"';
  x.fillText("دانستنی‌های ایران", W - 44, 72);
  x.fillStyle = "#ffffff"; x.font = 'bold 49px "Noto Naskh Arabic"';
  const heading = index === 0 ? topic : section.section;
  const words = String(heading || "").split(/\s+/); let line = "", y = 175;
  for (const word of words) {
    const next = line ? line + " " + word : word;
    if (x.measureText(next).width > W - 90 && line) { x.fillText(line, W - 48, y); y += 62; line = word; }
    else line = next;
  }
  if (line) x.fillText(line, W - 48, y);
  x.fillStyle = "rgba(5,15,28,0.76)";
  x.beginPath(); x.roundRect(34, H - 365, W - 68, 265, 26); x.fill();
  x.fillStyle = "#ffffff"; x.font = '36px "Noto Naskh Arabic"';
  const bodyWords = String(section.text || "").split(/\s+/);
  let bodyLine = "", rows = [], maxWidth = W - 100;
  for (const word of bodyWords) {
    const next = bodyLine ? bodyLine + " " + word : word;
    if (x.measureText(next).width > maxWidth && bodyLine) { rows.push(bodyLine); bodyLine = word; }
    else bodyLine = next;
  }
  if (bodyLine) rows.push(bodyLine);
  rows.slice(0, 4).forEach((row, i) => x.fillText(row, W - 55, H - 300 + i * 55));
  // Subtle, persistent channel watermark in the lower-right corner.
  x.fillStyle = "rgba(4,14,28,0.58)";
  x.beginPath(); x.roundRect(W - 270, H - 78, 226, 48, 14); x.fill();
  x.fillStyle = "#f4d28a"; x.font = 'bold 23px "Noto Naskh Arabic"';
  x.fillText("دانستنی‌های ایران", W - 58, H - 45);
  x.textAlign = "left"; x.fillStyle = "rgba(255,255,255,0.78)";
  x.font = '16px sans-serif'; x.fillText((index + 1) + " / " + total + (credit ? "  •  " + credit.slice(0, 48) : ""), 44, H - 35);
  return c.toBuffer("image/png");
}

async function createCinematicVideo(plan) {
  await ensureFont();
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "yt-cinematic-"));
  try {
    const sections = plan.script || [];
    if (!sections.length) throw new Error("No narration sections supplied");
    const media = await commonsImages(plan.topic, plan.research?.title, Math.min(4, sections.length));
    const segments = [];
    const credits = [];
    for (let i = 0; i < sections.length; i++) {
      const section = sections[i];
      const audioPath = path.join(dir, "voice-" + i + ".mp3");
      const narrationText = String(section.text || "").slice(0, 450);
      let voice;
      // Fish Audio's free S3 Pro endpoint is preferred when the user has configured
      // a free-tier key. Explicitly pin the free model; never fall back to a paid model.
      if (process.env.FISH_API_KEY) {
        voice = await fetch("https://api.fish.audio/v1/tts", {
          method: "POST",
          headers: {
            "Authorization": "Bearer " + process.env.FISH_API_KEY,
            "Content-Type": "application/json",
            "model": "s3-pro-free"
          },
          body: JSON.stringify({ text: narrationText, format: "mp3" }),
          signal: AbortSignal.timeout(60000)
        });
      } else {
        const audioUrl = new URL("https://open.nestapi.ir/apis-1/text-to-speech");
        audioUrl.searchParams.set("text", narrationText);
        audioUrl.searchParams.set("voice", "fa-IR-FaridNeural");
        audioUrl.searchParams.set("stream", "true");
        audioUrl.searchParams.set("format", "mp3");
        voice = await fetch(audioUrl, { signal: AbortSignal.timeout(60000) });
      }
      if (!voice.ok) throw new Error("Narration service returned HTTP " + voice.status);
      await fs.promises.writeFile(audioPath, Buffer.from(await voice.arrayBuffer()));
      const item = media[i % Math.max(1, media.length)];
      const imagePath = path.join(dir, "background-" + i + ".jpg");
      let hasPhoto = item ? await fetchImage(item, imagePath) : false;
      if (!hasPhoto) {
        const c = createCanvas(W, H), x = c.getContext("2d");
        const g = x.createLinearGradient(0, 0, W, H); g.addColorStop(0, "#102b46"); g.addColorStop(1, "#176b70");
        x.fillStyle = g; x.fillRect(0, 0, W, H);
        x.fillStyle = "#e9c78e"; x.beginPath(); x.arc(540, 310, 95, 0, Math.PI * 2); x.fill();
        x.fillStyle = "#397b7c"; x.beginPath(); x.moveTo(0, 850); x.lineTo(220, 480); x.lineTo(420, 850); x.lineTo(590, 550); x.lineTo(W, 880); x.lineTo(W, H); x.lineTo(0, H); x.fill();
        x.fillStyle = "#d8b27b"; x.fillRect(250, 680, 230, 260); x.fillRect(220, 650, 290, 40);
        x.fillStyle = "#174b5a"; x.fillRect(325, 760, 80, 180);
        await fs.promises.writeFile(imagePath, c.toBuffer("image/jpeg", 88));
      } else {
        credits.push(item);
      }
      const overlayPath = path.join(dir, "overlay-" + i + ".png");
      await fs.promises.writeFile(overlayPath, makeOverlay(plan.topic, section, i, sections.length, item?.license || ""));
      const duration = Math.max(5, Math.min(18, Number(section.seconds) || 10));
      const output = path.join(dir, "segment-" + i + ".mp4");
      const filter = "[0:v]scale=" + W + ":" + H + ":force_original_aspect_ratio=increase,crop=" + W + ":" + H +
        ",zoompan=z='min(zoom+0.00055,1.12)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=" + 1 +
        ":s=" + W + "x" + H + ":fps=24,setsar=1,format=yuv420p[bg];[bg][1:v]overlay=0:0:format=auto,fade=t=in:st=0:d=0.35,fade=t=out:st=" + Math.max(0, duration - 0.4) + ":d=0.4[v]";
      await run(ffmpeg, [
        "-y", "-loop", "1", "-t", String(duration), "-i", imagePath,
        "-loop", "1", "-t", String(duration), "-i", overlayPath,
        "-i", audioPath, "-filter_complex", filter,
        "-map", "[v]", "-map", "2:a", "-t", String(duration),
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
        "-c:a", "aac", "-b:a", "128k", "-r", "24", "-pix_fmt", "yuv420p",
        "-movflags", "+faststart", output
      ], { timeout: 90000, maxBuffer: 4 * 1024 * 1024 });
      segments.push(output);
    }
    const list = path.join(dir, "concat.txt");
    await fs.promises.writeFile(list, segments.map(p => "file '" + p.replace(/'/g, "'\\''") + "'").join("\n"));
    const finalFile = path.join(dir, "danestaniha-iran-short.mp4");
    await run(ffmpeg, ["-y", "-f", "concat", "-safe", "0", "-i", list, "-c", "copy", "-movflags", "+faststart", finalFile],
      { timeout: 60000, maxBuffer: 4 * 1024 * 1024 });
    return { dir, file: finalFile, hasNarration: true, voice: "fa-IR-FaridNeural", visualStyle: credits.length ? "Wikimedia documentary photos with animated camera motion and Persian titles" : "Animated illustrated scenes with Persian narration", credits };
  } catch (error) {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

module.exports = { createCinematicVideo };
