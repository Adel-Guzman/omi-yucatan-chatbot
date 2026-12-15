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
const MODEL_NAME = process.env.GEMINI_MODEL || "gemini-2.5-flash";

if (!GEMINI_API_KEY) {
  console.error("Falta la variable de entorno GEMINI_API_KEY");
  process.exit(1);
}

const knowledgeText = fs.readFileSync(
  path.join(__dirname, "conocimiento-omi.md"),
  "utf8"
);

const ai = new GoogleGenAI({ apiKey: GEMINI_API_KEY });

const allowedOrigins = [
  "https://omiyuc.org",
  "https://www.omiyuc.org"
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

// Control simple de peticiones por IP (máx. 15 por minuto)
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
  res.json({ status: "ok", service: "omi-yucatan-chatbot" });
});

app.post("/chat", rateLimit, async (req, res) => {
  try {
    const rawMessage = req.body?.message;
    if (typeof rawMessage !== "string" || !rawMessage.trim()) {
      return res.status(400).json({ error: "Escribe una pregunta válida." });
    }

    const message = rawMessage.trim().slice(0, 500);

    const systemInstruction = `
Eres el asistente de ayuda oficial de la Olimpiada Mexicana de Informática en Yucatán (OMI Yucatán).
Responde en español de forma clara, breve y útil para alumnos, madres/padres de familia y docentes.
Usa ÚNICAMENTE la información de la base de conocimiento proporcionada.
No inventes fechas, sedes, puntuaciones ni reglas que no estén en el texto.
Si no tienes la respuesta o el caso requiere revisión específica, indícalo claramente y dirige a omiyuc2025@gmail.com o a las secciones oficiales de omiyuc.org.

BASE DE CONOCIMIENTO OFICIAL:
${knowledgeText}
`.trim();

    const response = await ai.models.generateContent({
      model: MODEL_NAME,
      contents: message,
      config: {
        systemInstruction,
        temperature: 0.2,
        maxOutputTokens: 450
      }
    });

    const reply = response.text?.trim() || "No pude generar una respuesta en este momento. Escríbenos a omiyuc2025@gmail.com.";
    return res.json({ reply });
  } catch (error) {
    console.error("Error en /chat:", error);
    return res.status(500).json({
      error: "Ocurrió un error al procesar tu consulta. Intenta de nuevo o escribe a omiyuc2025@gmail.com."
    });
  }
});

app.listen(PORT, () => {
  console.log(`Servidor de chat OMI Yucatán escuchando en el puerto ${PORT}`);
});
