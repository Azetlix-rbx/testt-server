// Сервер для игры: загрузка PNG, автообрезка до SIZE x SIZE, отдача скина по нику.
const express = require("express");
const sharp = require("sharp");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 3000;
const SIZE = parseInt(process.env.SKIN_SIZE || "128", 10); // размер скина в пикселях
const SUPABASE_URL = (process.env.SUPABASE_URL || "").replace(/\/$/, "");
const SUPABASE_KEY = process.env.SUPABASE_KEY || "";
const BUCKET = process.env.SUPABASE_BUCKET || "skins";
const USE_SUPABASE = !!(SUPABASE_URL && SUPABASE_KEY);
const LOCAL_DIR = path.join(__dirname, "skins_local"); // только для проверки без Supabase

if (!USE_SUPABASE) fs.mkdirSync(LOCAL_DIR, { recursive: true });

const app = express();
app.use(express.json({ limit: "4mb" })); // картинка приходит в base64 внутри JSON

// Простая защита от спама: не больше 10 загрузок в минуту с одного IP
const hits = new Map();
function rateLimit(req, res, next) {
  const ip = req.headers["x-forwarded-for"] || req.ip;
  const now = Date.now();
  const list = (hits.get(ip) || []).filter((t) => now - t < 60000);
  if (list.length >= 10) return res.status(429).json({ error: "too_many_requests" });
  list.push(now);
  hits.set(ip, list);
  next();
}

function cleanName(raw) {
  const name = String(raw || "").toLowerCase();
  return /^[a-z0-9_-]{1,20}$/.test(name) ? name : null;
}

// Новые ключи Supabase (sb_secret_...) передаются только в заголовке apikey,
// старые (service_role, JWT) ещё и в Authorization.
function authHeaders(extra) {
  const h = { apikey: SUPABASE_KEY, ...extra };
  if (!SUPABASE_KEY.startsWith("sb_")) h.Authorization = `Bearer ${SUPABASE_KEY}`;
  return h;
}

async function saveSkin(name, buf) {
  if (!USE_SUPABASE) {
    fs.writeFileSync(path.join(LOCAL_DIR, name + ".png"), buf);
    return;
  }
  const r = await fetch(`${SUPABASE_URL}/storage/v1/object/${BUCKET}/${name}.png`, {
    method: "POST",
    headers: authHeaders({
      "Content-Type": "image/png",
      "x-upsert": "true",
    }),
    body: buf,
  });
  if (!r.ok) throw new Error("storage_failed " + r.status + " " + (await r.text()));
}

async function loadSkin(name) {
  if (!USE_SUPABASE) {
    const p = path.join(LOCAL_DIR, name + ".png");
    return fs.existsSync(p) ? fs.readFileSync(p) : null;
  }
  const r = await fetch(`${SUPABASE_URL}/storage/v1/object/public/${BUCKET}/${name}.png`);
  if (!r.ok) return null;
  return Buffer.from(await r.arrayBuffer());
}

app.get("/", (req, res) => res.send("testt server ok"));
app.get("/health", (req, res) => res.json({ ok: true, size: SIZE, storage: USE_SUPABASE ? "supabase" : "local" }));

// Загрузка: {"name":"ник","image":"<base64 PNG/JPG>"}
app.post("/skin", rateLimit, async (req, res) => {
  try {
    const name = cleanName(req.body && req.body.name);
    if (!name) return res.status(400).json({ error: "bad_name" });
    if (!req.body.image || typeof req.body.image !== "string")
      return res.status(400).json({ error: "no_image" });

    const input = Buffer.from(req.body.image, "base64");
    if (input.length < 50) return res.status(400).json({ error: "bad_image" });

    // Обрезка по центру до квадрата SIZE x SIZE, формат PNG
    const out = await sharp(input, { limitInputPixels: 25_000_000 })
      .rotate() // учитывает поворот из фото телефона
      .resize(SIZE, SIZE, { fit: "cover", position: "centre" })
      .png({ compressionLevel: 9 })
      .toBuffer();

    await saveSkin(name, out);
    res.json({ ok: true, name, url: `/skin/${name}.png`, size: SIZE });
  } catch (e) {
    console.error(e.message);
    res.status(400).json({ error: "process_failed" });
  }
});

// Скачивание скина: /skin/ник.png
app.get("/skin/:file", async (req, res) => {
  const name = cleanName(String(req.params.file).replace(/\.png$/i, ""));
  if (!name) return res.status(400).json({ error: "bad_name" });
  try {
    const buf = await loadSkin(name);
    if (!buf) return res.status(404).json({ error: "not_found" });
    res.set("Content-Type", "image/png");
    res.set("Cache-Control", "public, max-age=60");
    res.send(buf);
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: "server_error" });
  }
});

app.listen(PORT, () => console.log(`Server on :${PORT}, storage=${USE_SUPABASE ? "supabase" : "local"}, size=${SIZE}`));
