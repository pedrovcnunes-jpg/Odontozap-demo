const express = require("express");
const fs = require("fs");
const path = require("path");
const Anthropic = require("@anthropic-ai/sdk");
const Groq = require("groq-sdk");
require("dotenv").config();

const {
  PORT = 3000,
  ANTHROPIC_API_KEY,
  ANTHROPIC_MODEL = "claude-sonnet-4-6",
  OWNER_PHONE,
  GROQ_API_KEY,
  WEBHOOK_VERIFY_TOKEN,
  ZAPI_CLIENT_TOKEN,
} = process.env;

if (!ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY ausente");

const claude = new Anthropic({ apiKey: ANTHROPIC_API_KEY });
const groq = GROQ_API_KEY ? new Groq({ apiKey: GROQ_API_KEY }) : null;

const SESSIONS_FILE = path.join(__dirname, "sessions.json");

const recentMessages = new Map();
const DEDUP_TTL = 30_000;

function isDuplicate(phone, text) {
  const key = `${phone}:${text}`;
  const last = recentMessages.get(key);
  const now = Date.now();
  if (last && now - last < DEDUP_TTL) return true;
  recentMessages.set(key, now);
  // cleanup entries older than TTL
  for (const [k, t] of recentMessages) {
    if (now - t >= DEDUP_TTL) recentMessages.delete(k);
  }
  return false;
}

function loadSessions() {
  try {
    const raw = fs.readFileSync(SESSIONS_FILE, "utf-8");
    const obj = JSON.parse(raw);
    return new Map(Object.entries(obj));
  } catch {
    return new Map();
  }
}

function saveSessions() {
  const obj = Object.fromEntries(sessions);
  fs.writeFileSync(SESSIONS_FILE, JSON.stringify(obj), "utf-8");
}

const sessions = loadSessions();

const HOT_LEAD_PATTERNS = [
  /como (contratar|assinar|começar|ativar)/i,
  /quero (fechar|contratar|assinar|começar)/i,
  /vou (fechar|contratar|assinar)/i,
  /me (manda|passa|envia) (o link|o pix|o contrato|o pagamento)/i,
  /falar com (alguém|o responsável|o dono|um humano|vocês)/i,
  /como (eu )?(faço|faz) para (contratar|assinar|começar)/i,
];

const PRICE_PATTERNS = [
  /qual (é |o )?o? ?preço/i,
  /quanto (custa|é|fica)/i,
  /valor/i,
  /plano/i,
  /mensalidade/i,
];

function isHotLead(session, currentMessage) {
  const allMessages = session.messages
    .filter((m) => m.role === "user")
    .map((m) => m.content);

  if (HOT_LEAD_PATTERNS.some((p) => p.test(currentMessage))) return true;

  const priceHits = [...allMessages, currentMessage].filter((m) =>
    PRICE_PATTERNS.some((p) => p.test(m))
  ).length;
  return priceHits >= 2;
}

function loadPrompt() {
  const raw = fs.readFileSync(path.join(__dirname, "prompt.md"), "utf-8").trim();
  if (!raw) return "Você é um atendente virtual amigável. Responda de forma curta e natural em português brasileiro.";
  return raw.replace(/\{\{(\w+)\}\}/g, (_, key) => process.env[key] ?? `{{${key}}}`);
}
const SYSTEM_PROMPT = loadPrompt();

const ZAPI_SEND_URL =
  "https://api.z-api.io/instances/3F353D9E4AC9F1903D9EF6B0730C054E/token/C0A971CEFA0B4EF0790313FA/send-text";

async function sendText(phone, message) {
  const headers = { "Content-Type": "application/json" };
  if (ZAPI_CLIENT_TOKEN) headers["Client-Token"] = ZAPI_CLIENT_TOKEN;
  const resp = await fetch(ZAPI_SEND_URL, {
    method: "POST",
    headers,
    body: JSON.stringify({ phone, message }),
    signal: AbortSignal.timeout(30_000),
  });
  const txt = await resp.text();
  if (!resp.ok) throw new Error(`Z-API ${resp.status}: ${txt.slice(0, 300)}`);
  return JSON.parse(txt);
}

async function notifyOwner(phone, lastMessage) {
  if (!OWNER_PHONE) return;
  const now = new Date().toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
  const msg =
    `🔥 *Lead quente no SmAIle!*\n\n` +
    `👤 Número: ${phone}\n` +
    `💬 Último interesse: ${lastMessage.slice(0, 200)}\n` +
    `⏰ Agora: ${now}\n\n` +
    `Entre na conversa agora! 🚀`;
  try {
    await sendText(OWNER_PHONE, msg);
    console.log(`🔥 Owner notificado sobre lead quente: ${phone}`);
  } catch (err) {
    console.error("❌ Falha ao notificar owner:", err.message);
  }
}

async function transcribeAudio(audioUrl) {
  if (!groq) throw new Error("GROQ_API_KEY não configurada");
  const resp = await fetch(audioUrl, { signal: AbortSignal.timeout(30_000) });
  if (!resp.ok) throw new Error(`Download de áudio falhou: ${resp.status}`);
  const buffer = Buffer.from(await resp.arrayBuffer());
  const file = new File([buffer], "audio.ogg", { type: "audio/ogg" });
  const transcription = await groq.audio.transcriptions.create({
    file,
    model: "whisper-large-v3-turbo",
    language: "pt",
  });
  return transcription.text;
}

async function getReply(session, userMessage) {
  session.messages.push({ role: "user", content: userMessage });
  const resp = await claude.messages.create({
    model: ANTHROPIC_MODEL,
    max_tokens: 1024,
    system: SYSTEM_PROMPT,
    messages: session.messages,
  });
  const reply = resp.content[0].text;
  session.messages.push({ role: "assistant", content: reply });
  return reply;
}

async function processMessage(phone, text) {
  console.log(`📩 ${phone}: ${text}`);

  if (!sessions.has(phone)) sessions.set(phone, { messages: [] });
  const session = sessions.get(phone);

  const hot = isHotLead(session, text);
  const reply = await getReply(session, text);
  console.log(`💬 ${phone}: ${reply}`);
  await sendText(phone, reply);
  console.log(`✅ ${phone} entregue`);
  if (hot && !session.ownerNotified) {
    session.ownerNotified = true;
    await notifyOwner(phone, text);
  }
  saveSessions();
}

const app = express();
app.use(express.json({ limit: "2mb" }));

app.get("/health", (_req, res) =>
  res.json({ status: "ok", sessions: sessions.size, model: ANTHROPIC_MODEL })
);

app.get("/webhook", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];
  if (mode === "subscribe" && token === WEBHOOK_VERIFY_TOKEN)
    return res.status(200).send(challenge);
  res.sendStatus(403);
});

app.post("/webhook", async (req, res) => {
  res.sendStatus(200);
  try {
    const body = req.body || {};
    if (body.fromMe === true) return;
    if (body.isGroup === true) return;

    const phone = String(body.phone || "").replace(/\D/g, "");
    if (!phone) return;

    const isAudio = !!(body.audio?.audioUrl);
    const audioUrl = body.audio?.audioUrl;

    let text;
    if (isAudio) {
      if (!audioUrl) return;
      try {
        text = await transcribeAudio(audioUrl);
        console.log(`🎙️ ${phone} transcrito: ${text}`);
      } catch (err) {
        console.error("❌ Transcrição falhou:", err.message);
        await sendText(phone, "Desculpe, não consegui ouvir seu áudio 😊 Pode digitar sua mensagem?");
        return;
      }
    } else {
      text = body.text?.message || body.message || body.body || "";
    }

    if (!text) return;
    if (isDuplicate(phone, text)) {
      console.log(`⚠️ Duplicata ignorada: ${phone}`);
      return;
    }
    await processMessage(phone, text);
  } catch (err) {
    console.error("❌", err.message);
  }
});

app.listen(PORT, () => console.log(`🚀 odontozap rodando na :${PORT}`));
