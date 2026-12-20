const fs = require("fs");
const os = require("os");
const path = require("path");
const { promisify } = require("util");
const { execFile } = require("child_process");
const { createCanvas, GlobalFonts, loadImage } = require("@napi-rs/canvas");
const ffmpeg = require("ffmpeg-static");
const run = promisify(execFile);

const W = 720, H = 1280, FPS = 30;
const UA = "YouTubeSmartBot/3.0 (educational video; Wikimedia Commons attribution)";
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
function allowedCommonsImageLicense(name) {
  const value = String(name || "").toLowerCase().replace(/\s+/g, " ").trim();
  return /^(cc0(?: 1\.0)?|public domain(?: mark 1\.0)?|cc by (?:1\.0|2\.0|2\.5|3\.0|4\.0))$/.test(value);
}

async function commonsImages(term, limit = 5) {
  try {
    const url = new URL("https://commons.wikimedia.org/w/api.php");
    url.search = new URLSearchParams({
      action: "query", generator: "search", gsrsearch: term, gsrnamespace: "6",
      gsrlimit: String(limit), prop: "imageinfo", iiprop: "url|extmetadata",
      iiurlwidth: "1200", format: "json", origin: "*"
    }).toString();
    const response = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(20000) });
    if (!response.ok) return [];
    const data = await response.json();
    return Object.values(data.query?.pages || {}).map(p => {
      const info = p.imageinfo?.[0] || {}, meta = info.extmetadata || {};
      const plain = v => String(v?.value || "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
      return {
        url: info.thumburl || info.url, title: p.title || "",
        artist: plain(meta.Artist),
        license: plain(meta.LicenseShortName),
        licenseUrl: plain(meta.LicenseUrl),
        source: info.descriptionurl || ""
      };
    }).filter(x => x.url && /\.(jpe?g|png|webp)(\?|$)/i.test(x.url) && allowedCommonsImageLicense(x.license) && (!/^cc by\b/i.test(x.license) || !!x.artist));
  } catch (_) { return []; }
}

async function fetchImage(item, destination) {
  try {
    const response = await fetch(item.url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(25000) });
    if (!response.ok) return false;
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length < 20000 || bytes.length > 22 * 1024 * 1024) return false;
    await fs.promises.writeFile(destination, bytes);
    await loadImage(destination);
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

function wrapRtl(ctx, text, maxWidth, font, maxLines = 3) {
  ctx.font = font;
  const words = String(text || "").split(/\s+/);
  const rows = []; let line = "";
  for (const word of words) {
    const next = line ? line + " " + word : word;
    if (ctx.measureText(next).width > maxWidth && line) { rows.push(line); line = word; }
    else line = next;
  }
  if (line) rows.push(line);
  return rows.slice(0, maxLines);
}

function makeOverlay(plan, section, index, total, credit) {
  const canvas = createCanvas(W, H), ctx = canvas.getContext("2d");
  const shade = ctx.createLinearGradient(0, 0, 0, H);
  shade.addColorStop(0, "rgba(3,10,20,.78)");
  shade.addColorStop(.28, "rgba(3,10,20,.05)");
  shade.addColorStop(.57, "rgba(3,10,20,.08)");
  shade.addColorStop(1, "rgba(3,10,20,.88)");
  ctx.fillStyle = shade; ctx.fillRect(0, 0, W, H);
  ctx.direction = "rtl"; ctx.textAlign = "right";
  ctx.fillStyle = "#f4d28a"; ctx.font = 'bold 27px "Noto Naskh Arabic"';
  ctx.fillText("دانستنی‌های ایران", W - 42, 72);
  ctx.fillStyle = "rgba(244,210,138,.95)";
  ctx.beginPath(); ctx.roundRect(W - 190, 100, 145, 5, 3); ctx.fill();
  const heading = index === 0 ? (plan.topic || section.section) : section.section;
  ctx.fillStyle = "#fff";
  const headingRows = wrapRtl(ctx, heading, W - 92, 'bold 50px "Noto Naskh Arabic"', 3);
  headingRows.forEach((row, i) => ctx.fillText(row, W - 48, 188 + i * 64));
  // Short, readable subtitle card; kept clear of the Shorts UI safe areas.
  ctx.fillStyle = "rgba(5,13,25,.80)";
  ctx.beginPath(); ctx.roundRect(34, H - 390, W - 68, 282, 28); ctx.fill();
  ctx.strokeStyle = "rgba(244,210,138,.72)"; ctx.lineWidth = 2;
  ctx.beginPath(); ctx.roundRect(34, H - 390, W - 68, 282, 28); ctx.stroke();
  ctx.fillStyle = "#f4d28a"; ctx.font = 'bold 25px "Noto Naskh Arabic"';
  ctx.fillText("نکته مهم", W - 58, H - 342);
  ctx.fillStyle = "#fff";
  const bodyRows = wrapRtl(ctx, section.text, W - 105, 'bold 34px "Noto Naskh Arabic"', 4);
  bodyRows.forEach((row, i) => ctx.fillText(row, W - 58, H - 286 + i * 54));
  // Progress bar and channel identity.
  ctx.fillStyle = "rgba(255,255,255,.25)"; ctx.fillRect(42, H - 72, W - 84, 5);
  ctx.fillStyle = "#f4d28a"; ctx.fillRect(42, H - 72, (W - 84) * ((index + 1) / total), 5);
  ctx.textAlign = "left"; ctx.fillStyle = "rgba(255,255,255,.84)";
  ctx.font = '17px sans-serif';
  ctx.fillText(String(index + 1) + " / " + total, 44, H - 34);
  ctx.textAlign = "right"; ctx.fillStyle = "#f4d28a";
  ctx.font = 'bold 22px "Noto Naskh Arabic"';
  ctx.fillText("دانستنی‌های ایران", W - 44, H - 31);
  if (credit) {
    ctx.textAlign = "left"; ctx.fillStyle = "rgba(255,255,255,.82)";
    ctx.font = "12px sans-serif";
    const attribution = [credit.artist || "Wikimedia Commons", credit.license, credit.licenseUrl, credit.source].filter(Boolean).join(" | ");
    ctx.fillText(attribution.slice(0, 150), 44, 112);
  }
  return canvas.toBuffer("image/png");
}

function makeLandscapeOverlay(plan, section, index, total, credit) {
  const width = 1280, height = 720;
  const canvas = createCanvas(width, height), ctx = canvas.getContext("2d");
  const shade = ctx.createLinearGradient(0, 0, 0, height);
  shade.addColorStop(0, "rgba(3,10,20,.78)");
  shade.addColorStop(.42, "rgba(3,10,20,.08)");
  shade.addColorStop(1, "rgba(3,10,20,.88)");
  ctx.fillStyle = shade; ctx.fillRect(0, 0, width, height);
  ctx.direction = "rtl"; ctx.textAlign = "right";
  ctx.fillStyle = "#f4d28a"; ctx.font = 'bold 30px "Noto Naskh Arabic"';
  ctx.fillText("دانستنی‌های ایران", width - 58, 62);
  ctx.fillStyle = "#fff";
  const heading = index === 0 ? (plan.topic || section.section) : section.section;
  const headingRows = wrapRtl(ctx, heading, width - 116, 'bold 48px "Noto Naskh Arabic"', 2);
  headingRows.forEach((row, i) => ctx.fillText(row, width - 58, 145 + i * 58));
  ctx.fillStyle = "rgba(5,13,25,.82)";
  ctx.beginPath(); ctx.roundRect(44, height - 220, width - 88, 150, 22); ctx.fill();
  ctx.strokeStyle = "rgba(244,210,138,.72)"; ctx.lineWidth = 2;
  ctx.beginPath(); ctx.roundRect(44, height - 220, width - 88, 150, 22); ctx.stroke();
  ctx.fillStyle = "#fff";
  const bodyRows = wrapRtl(ctx, section.text, width - 150, 'bold 29px "Noto Naskh Arabic"', 3);
  bodyRows.forEach((row, i) => ctx.fillText(row, width - 78, height - 169 + i * 42));
  if (credit) {
    ctx.direction = "ltr"; ctx.textAlign = "left";
    ctx.fillStyle = "rgba(255,255,255,.82)";
    ctx.font = "12px sans-serif";
    const attribution = [credit.artist || "Wikimedia Commons", credit.license, credit.licenseUrl, credit.source].filter(Boolean).join(" | ");
    ctx.fillText(attribution.slice(0, 150), 54, height - 48);
  }
  ctx.fillStyle = "rgba(255,255,255,.25)"; ctx.fillRect(54, height - 34, width - 108, 5);
  ctx.fillStyle = "#f4d28a"; ctx.fillRect(54, height - 34, (width - 108) * ((index + 1) / total), 5);
  return canvas.toBuffer("image/png");
}

async function getMediaDuration(file) {
  const result = await run(ffmpeg, ["-i", file, "-f", "null", "-"], { timeout: 90000, maxBuffer: 2 * 1024 * 1024 });
  const match = String(result.stderr || "").match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (!match) throw new Error("Quality gate: could not read media duration.");
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
}

async function validateVideo(file, durationLimits = null) {
  const stat = await fs.promises.stat(file);
  if (stat.size < 180000) throw new Error("Quality gate: rendered video is unexpectedly small.");
  await run(ffmpeg, ["-v", "error", "-i", file, "-f", "null", "-"], { timeout: 90000, maxBuffer: 2 * 1024 * 1024 });
  const duration = await getMediaDuration(file);
  if (durationLimits && (duration < durationLimits.min || duration > durationLimits.max)) {
    throw new Error("Quality gate: long-form video duration is " + Math.round(duration) + " seconds; expected 510-690 seconds.");
  }
  return { bytes: stat.size, decoded: true, durationSeconds: Math.round(duration) };
}

async function createCinematicVideo(plan) {
  await ensureFont();
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "yt-cinematic-"));
  try {
    const landscape = plan.format === "long-form";
    const width = landscape ? 1280 : W;
    const height = landscape ? 720 : H;
    const sections = (plan.script || []).filter(s => String(s.text || "").trim());
    if (sections.length < (landscape ? 10 : 3)) throw new Error("Quality gate: long-form needs at least 10 scenes; short-form needs 3.");
    const segments = [], credits = [], used = new Set();
    for (let i = 0; i < sections.length; i++) {
      const section = sections[i];
      const searchTerm = [plan.topic, section.section].filter(Boolean).join(" ");
      let candidates = await commonsImages(searchTerm, 6);
      if (candidates.length < 1) candidates = await commonsImages(plan.topic, 6);
      const item = candidates.find(x => x.url && !used.has(x.url));
      if (!item) throw new Error("Quality gate: no distinct, relevant licensed visual found for scene " + (i + 1));
      used.add(item.url);
      const imagePath = path.join(dir, "scene-" + i + ".jpg");
      if (!await fetchImage(item, imagePath)) throw new Error("Could not download a valid visual for scene " + (i + 1));
      credits.push(item);

      const audioPath = path.join(dir, "voice-" + i + ".mp3");
      const narrationText = String(section.text).slice(0, 1100);
      let voice;
      if (process.env.FISH_API_KEY) {
        voice = await fetch("https://api.fish.audio/v1/tts", {
          method: "POST",
          headers: { "Authorization": "Bearer " + process.env.FISH_API_KEY, "Content-Type": "application/json", "model": "s3-pro-free" },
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
      if (!voice.ok) throw new Error("Persian narration failed with HTTP " + voice.status);
      const audioBytes = Buffer.from(await voice.arrayBuffer());
      if (audioBytes.length < 5000) throw new Error("Persian narration returned an empty or invalid audio file.");
      await fs.promises.writeFile(audioPath, audioBytes);

      const overlayPath = path.join(dir, "overlay-" + i + ".png");
      await fs.promises.writeFile(overlayPath, landscape
        ? makeLandscapeOverlay(plan, section, i, sections.length, item)
        : makeOverlay(plan, section, i, sections.length, item));
      const audioDuration = landscape ? await getMediaDuration(audioPath) : null;
      if (landscape && (audioDuration < 8 || audioDuration > 100)) {
        throw new Error("Quality gate: narration scene duration is outside the safe 8-100 second range.");
      }
      const duration = landscape
        ? audioDuration
        : clamp(Number(section.seconds) || (i === 0 ? 6 : 12), 6, 22);
      const output = path.join(dir, "scene-" + i + ".mp4");
      const drift = i % 2 === 0
        ? "x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)'"
        : "x='iw/2-(iw/zoom/2)+12*sin(on/35)':y='ih/2-(ih/zoom/2)-10*sin(on/48)'";
      const filter = "[0:v]scale=" + width + ":" + height + ":force_original_aspect_ratio=increase,crop=" + width + ":" + height +
        ",zoompan=z='min(zoom+0.0009,1.18)':" + drift + ":d=1:s=" + width + "x" + height + ":fps=" + FPS +
        ",eq=contrast=1.06:saturation=1.12:brightness=0.01,setsar=1,format=yuv420p[bg];" +
        "[bg][1:v]overlay=0:0:format=auto,fade=t=in:st=0:d=0.45,fade=t=out:st=" + Math.max(0.5, duration - 0.55) + ":d=0.5[v];" +
        "[2:a]loudnorm=I=-16:TP=-1.5:LRA=11,afade=t=in:st=0:d=0.15,afade=t=out:st=" + Math.max(0.5, duration - 0.35) + ":d=0.3[a]";
      await run(ffmpeg, [
        "-y", "-loop", "1", "-t", String(duration), "-i", imagePath,
        "-loop", "1", "-t", String(duration), "-i", overlayPath,
        "-i", audioPath, "-filter_complex", filter,
        "-map", "[v]", "-map", "[a]", "-t", String(duration),
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "21",
        "-c:a", "aac", "-b:a", "160k", "-r", String(FPS), "-pix_fmt", "yuv420p",
        "-movflags", "+faststart", output
      ], { timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
      segments.push(output);
    }
    if (credits.length < 3) throw new Error("Quality gate: at least three distinct documentary visuals are required.");
    const list = path.join(dir, "concat.txt");
    await fs.promises.writeFile(list, segments.map(p => "file '" + p.replace(/'/g, "'\\''") + "'").join("\n"));
    const finalFile = path.join(dir, landscape ? "danestaniha-iran-long.mp4" : "danestaniha-iran-short.mp4");
    await run(ffmpeg, ["-y", "-f", "concat", "-safe", "0", "-i", list, "-c", "copy", "-movflags", "+faststart", finalFile],
      { timeout: 90000, maxBuffer: 4 * 1024 * 1024 });
    const quality = await validateVideo(finalFile, landscape ? { min: 510, max: 690 } : null);
    return {
      dir, file: finalFile, hasNarration: true, voice: "fa-IR-FaridNeural",
      visualStyle: landscape
        ? "16:9 horizontal documentary with distinct Wikimedia Commons visuals, cinematic camera motion, Persian title cards, normalized narration and fades"
        : "Vertical documentary edit with distinct Commons photos, cinematic camera motion, color grading, Persian title cards, narration normalization and fades",
      quality, credits
    };
  } catch (error) {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

module.exports = { createCinematicVideo };
