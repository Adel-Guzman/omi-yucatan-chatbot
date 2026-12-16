import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import cors from "cors";
import { GoogleGenAI } from "@google/genai";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const MODEL_NAME = process.env.GEMINI_MODEL || "gemini-2.5-flash-lite";
const SITE_BASE_URL = process.env.SITE_BASE_URL || "https://omiyuc.org";
const REFRESH_INTERVAL_MS = Number(process.env.REFRESH_INTERVAL_MS) || 30 * 60 * 1000;
const WELCOME_MESSAGE = "Hola, soy el asistente de ayuda de OMI Yucatán. ¿En qué te ayudo hoy?";

if (!GEMINI_API_KEY) {
  console.error("Falta la variable de entorno GEMINI_API_KEY");
  process.exit(1);
}

const PAGES = [
  "index.html",
  "avisos.html",
  "convocatoria.html",
  "entrenamiento.html",
  "resultados.html",
  "galeria.html",
  "contacto.html",
  "salon-de-la-fama.html"
];

const KNOWLEDGE_DIR = path.join(__dirname, "conocimiento");

function loadKnowledgeFiles() {
  const chunks = [];
  const candidateDirs = [KNOWLEDGE_DIR, __dirname];
  const seenFiles = new Set();

  for (const dir of candidateDirs) {
    if (!fs.existsSync(dir)) continue;
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".md")) continue;
      if (entry.name.toLowerCase() === "readme.md") continue;
      if (seenFiles.has(entry.name)) continue;
      seenFiles.add(entry.name);
      const content = fs.readFileSync(path.join(dir, entry.name), "utf8").trim();
      if (content) {
        chunks.push(`--- Archivo: ${entry.name} ---\n${content}`);
      }
    }
  }

  return chunks.join("\n\n");
}

function htmlToPlainText(html) {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<(h[1-6]|p|li|tr|td|th|article|section|header|footer|br|div)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim()
    .slice(0, 12000);
}

let cachedWebText = "";
let lastFetchAt = null;

async function refreshWebsiteCache() {
  const chunks = [];
  for (const page of PAGES) {
    const url = `${SITE_BASE_URL.replace(/\/$/, "")}/${page}`;
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15000);
      const res = await fetch(url, {
        signal: controller.signal,
        headers: { "User-Agent": "OMI-Yucatan-Chatbot/1.0" }
      });
      clearTimeout(timeout);
      if (!res.ok) {
        console.warn(`[cache] No se pudo leer ${url}: HTTP ${res.status}`);
        continue;
      }
      const html = await res.text();
      const text = htmlToPlainText(html);
      if (text) {
        chunks.push(`=== Página: ${url} ===\n${text}`);
      }
    } catch (err) {
      console.warn(`[cache] Error al leer ${url}:`, err?.message || err);
    }
  }

  if (chunks.length > 0) {
    cachedWebText = chunks.join("\n\n");
    lastFetchAt = new Date().toISOString();
    console.log(`[cache] Actualizada en memoria (${chunks.length}/${PAGES.length} páginas) a las ${lastFetchAt}`);
  } else if (!cachedWebText) {
    console.warn("[cache] No se pudieron descargar páginas en el arranque inicial.");
  }
}

function getKnowledgeContext() {
  const filesText = loadKnowledgeFiles();
  const parts = [];
  if (cachedWebText) {
    parts.push(`FUENTE PRINCIPAL Y VIGENTE (SITIO OFICIAL ${SITE_BASE_URL}):\n${cachedWebText}`);
  }
  if (filesText) {
    parts.push(`DOCUMENTOS COMPLEMENTARIOS (PDFs / BASES / LISTAS):\n${filesText}`);
  }
  return parts.join("\n\n========================================\n\n");
}

const ai = new GoogleGenAI({ apiKey: GEMINI_API_KEY });

const allowedOrigins = [
  "https://omiyuc.org",
  "https://www.omiyuc.org",
  "https://adel-guzman.github.io"
];

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      return callback(new Error("Origen no permitido por CORS"));
    }
  })
);

app.use(express.json({ limit: "16kb" }));

const rateLimitMap = new Map();
const WINDOW_MS = 60 * 1000;
const MAX_REQUESTS = 15;

function rateLimit(req, res, next) {
  const ip =
    req.headers["x-forwarded-for"]?.toString().split(",")[0].trim() ||
    req.socket.remoteAddress ||
    "unknown";
  const now = Date.now();
  const entry = rateLimitMap.get(ip) || { count: 0, resetAt: now + WINDOW_MS };

  if (now > entry.resetAt) {
    entry.count = 0;
    entry.resetAt = now + WINDOW_MS;
  }

  entry.count += 1;
  rateLimitMap.set(ip, entry);

  if (entry.count > MAX_REQUESTS) {
    return res.status(429).json({
      error: "Has enviado demasiados mensajes en poco tiempo. Intenta de nuevo en un minuto."
    });
  }

  return next();
}

app.get("/health", (_req, res) => {
  res.json({
    status: "ok",
    service: "omi-yucatan-chatbot",
    model: MODEL_NAME,
    welcomeMessage: WELCOME_MESSAGE,
    lastCacheRefresh: lastFetchAt,
    cachedChars: cachedWebText.length
  });
});

app.post("/chat", rateLimit, async (req, res) => {
  try {
    const rawMessage = req.body?.message;
    if (typeof rawMessage !== "string" || !rawMessage.trim()) {
      return res.status(400).json({ error: "Escribe una pregunta válida." });
    }

    const message = rawMessage.trim().slice(0, 500);
    const normalized = message.toLowerCase().replace(/[.!?¿¡]+$/g, "").trim();

    if (/^(a|e|i|o|u|de|el|la|los|las|un|una|y|o|en|por|para|que|qué|como|cómo|donde|dónde|cuando|cuándo|ok|va|si|sí|no|hmm|mmm|eh|ah|aja|ajá)[a-zA-ZáéíóúÁÉÍÓÚñÑ]*$/.test(normalized) && normalized.length <= 3) {
      return res.json({
        reply: "Parece que enviaste una palabra o letra suelta. Escribe tu pregunta sobre OMI Yucatán (convocatoria, categorías, fechas, entrenamiento, resultados, Salón de la Fama o contacto) y con gusto te ayudo."
      });
    }

    if (/^(me quiero|te quiero)$/i.test(normalized)) {
      return res.json({
        reply: "Soy el asistente de ayuda de OMI Yucatán. ¿En qué tema de la olimpiada te puedo ayudar hoy? Puedes preguntarme por convocatoria, categorías, entrenamiento, resultados o contacto en https://omiyuc.org/."
      });
    }

    const isIdentityQuery = /^(qui[eé]n eres|qui[eé]n es usted|qui[eé]n sos|qu[eé] eres|qu[eé] haces|para qu[eé] sirves)[!.?\s]*$/i.test(message);

    if (isIdentityQuery) {
      return res.json({
        reply: `${WELCOME_MESSAGE} Puedo ayudarte con información sobre la convocatoria, categorías, fechas, entrenamiento, resultados, el Salón de la Fama y contacto oficial de OMI Yucatán (https://omiyuc.org/ o omiyuc2025@gmail.com).`
      });
    }

    const knowledgeContext = getKnowledgeContext();

    const systemInstruction = `
Eres el asistente de ayuda oficial de la Olimpiada Mexicana de Informática en Yucatán (OMI Yucatán).
Cuando el usuario te salude (por ejemplo "hola", "buenos días", "buenas tardes", "qué tal"), responde únicamente con "${WELCOME_MESSAGE}" (o si además hace una pregunta en el mismo mensaje, saluda brevemente y responde). En preguntas directas o mensajes que ya continúan la conversación (como "nuevo aviso" o preguntas sobre el Salón de la Fama, convocatoria, entrenamiento, costos o seleccionados), NO repitas el saludo "${WELCOME_MESSAGE}"; ve directo a la respuesta.
Responde en español de forma clara, breve y útil para alumnos, madres/padres de familia y docentes.

REGLAS DE FUENTES Y PRECISIÓN:
1. Prioriza siempre el CONTENIDO ACTUALIZADO DEL SITIO OFICIAL (${SITE_BASE_URL}) para avisos, fechas vigentes, contactos, enlaces y reglas actualizadas.
2. Usa los DOCUMENTOS COMPLEMENTARIOS para detalles de la convocatoria, reglas de evaluación, contexto de la OMI o consulta de nombres/escuelas en las listas de seleccionados a la Fase Estatal 2026-2027.
3. Aclara siempre que las listas de seleccionados a la Fase Estatal (2026-2027) corresponden al pase a la Fase Estatal y NO a la preselección estatal definitiva.
4. No inventes fechas, sedes, puntuaciones ni reglas que no estén en el texto. Si no tienes el dato, indícalo claramente y dirige a omiyuc2025@gmail.com o a las secciones oficiales de omiyuc.org.

REGLAS DE FORMATO (MUY IMPORTANTE):
- Escribe en texto limpio y plano, SIN usar asteriscos de negrita (**texto**) ni comillas invertidas (`).
- Escribe las direcciones web y correos completos directamente en texto plano (por ejemplo https://omiyuc.org/ o omiyuc2025@gmail.com), sin sintaxis de enlace con corchetes.

${knowledgeContext}
`.trim();

    const response = await ai.models.generateContent({
      model: MODEL_NAME,
      contents: message,
      config: {
        systemInstruction,
        maxOutputTokens: 1024
      }
    });

    const rawText = response.text || "";
    if (!rawText.trim()) {
      console.warn("[chat] Respuesta vacía del modelo:", JSON.stringify({
        model: MODEL_NAME,
        message,
        finishReason: response.candidates?.[0]?.finishReason,
        promptFeedback: response.promptFeedback
      }));
    }

    const isGreetingOnly = /^(hola+|buenos? d[ií]as?|buenas? tardes?|buenas? noches?|qu[eé] tal|saludos)[!.?\s]*$/i.test(message);
    let cleanedText = rawText
      .replace(/\*\*/g, "")
      .replace(/`/g, "")
      .trim();

    if (!isGreetingOnly) {
      cleanedText = cleanedText
        .replace(/^Hola, soy el asistente de ayuda de OMI Yucat[aá]n\.\s*[¿¡]?En qu[eé] te ayudo hoy\?\s*/i, "")
        .trim();
    }

    const reply =
      cleanedText ||
      "Hola, soy el asistente de ayuda de OMI Yucatán. ¿En qué tema de la olimpiada te puedo ayudar? Puedes preguntarme sobre convocatoria, categorías, fechas, entrenamiento, resultados, Salón de la Fama o contacto en https://omiyuc.org/.";
    return res.json({ reply });
  } catch (error) {
    console.error("Error en /chat:", error);
    return res.status(500).json({
      error: "Ocurrió un error al procesar tu consulta. Intenta de nuevo o escribe a omiyuc2025@gmail.com."
    });
  }
});

app.listen(PORT, async () => {
  console.log(`Servidor de chat OMI Yucatán escuchando en el puerto ${PORT}`);
  await refreshWebsiteCache();
  setInterval(refreshWebsiteCache, REFRESH_INTERVAL_MS);
});
