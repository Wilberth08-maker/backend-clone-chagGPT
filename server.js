// 1. Cargar las variables de entorno desde .env
require("dotenv").config();

// 2. Importar módulos necesarios
const express = require("express");
const cors = require("cors");
// const OpenAI = require('openai');
const { GoogleGenerativeAI } = require("@google/generative-ai");
const fs = require("fs").promises;
const path = require("path");
// const { PrismaClient } = require("@prisma/client");
const colors = require("colors");
const getChatsByUser = require("./services/chatService").getChatsByUser;
const getChatById = require("./services/chatService").getChatById;
const createChat = require("./services/chatService").createChat;
const updateChat = require("./services/chatService").updateChat;
const deleteChat = require("./services/chatService").deleteChat;
const createChatWithMessages =
  require("./services/chatService").createChatWithMessages;
const { runSeed } = require("./prisma/seed");

// 3. Inicializar Express y configurar el puerto
const app = express();
// const prisma = new PrismaClient();
const port = process.env.PORT || 5000;

// Middleware (configuraciones para tu servidor)
app.use(cors()); // Permite peticiones de orígenes diferentes (tu frontend React)
app.use(express.json()); // Permite que el servidor entienda el JSON que le envías

// Importar rutas y middlewares personalizados
const authRoutes = require("./routes/authRoutes");
const authenticateToken = require("./middlewares/authMiddleware");
const optionalAuth = require("./middlewares/authOpcionalMiddleware");

app.use("/api/auth", authRoutes); // Rutas de autenticación

const genAI = new GoogleGenerativeAI(process.env.GOOGLE_API_KEY);
const model = genAI.getGenerativeModel({ model: "gemini-2.5-flash" });

// Límites de salida: gemini-2.5-flash genera respuestas largas (LaTeX, código),
// con límites bajos Gemini corta la respuesta con finishReason = MAX_TOKENS.
const MAX_OUTPUT_TOKENS_GUEST = 2048;
const MAX_OUTPUT_TOKENS_AUTH = 8192;

// Convierte el historial del frontend al formato de Gemini
const toGeminiHistory = (messages) =>
  messages.map((msg) => ({
    role: msg.role === "user" ? "user" : "model",
    parts: [{ text: msg.content }],
  }));

const TRUNCATED_NOTICE =
  "\n\n> ⚠️ *La respuesta se cortó por alcanzar el límite de longitud. Escribe «continúa» para seguir.*";
const EMPTY_REPLY = "Lo siento, no pude generar una respuesta para esta solicitud.";
const ERROR_REPLY =
  "Lo siento, hubo un error al obtener la respuesta. Por favor, inténtalo de nuevo.";

const startGeminiChat = (messages, maxOutputTokens) =>
  model.startChat({
    history: toGeminiHistory(messages.slice(0, -1)),
    generationConfig: { temperature: 0.7, maxOutputTokens },
  });

// Registra finishReason/uso de tokens y devuelve el texto extra a añadir (aviso de corte o respuesta vacía)
const finishNotice = (response, text, maxOutputTokens) => {
  const finishReason = response.candidates?.[0]?.finishReason;
  const usage = response.usageMetadata;

  console.log(
    `[Gemini] finishReason=${finishReason} | prompt=${usage?.promptTokenCount} | respuesta=${usage?.candidatesTokenCount} | pensamiento=${usage?.thoughtsTokenCount ?? 0} | límite=${maxOutputTokens}`
  );

  if (finishReason === "MAX_TOKENS") {
    console.warn("[Gemini] Respuesta truncada por límite de tokens".yellow);
    return TRUNCATED_NOTICE;
  }
  if (!text.trim()) {
    console.warn(`[Gemini] Respuesta vacía (finishReason=${finishReason})`.yellow);
    return EMPTY_REPLY;
  }
  return "";
};

// Modo clásico: respuesta completa en un solo JSON
const generateReply = async (messages, maxOutputTokens) => {
  const chat = startGeminiChat(messages, maxOutputTokens);
  const result = await chat.sendMessage(messages.at(-1).content);
  const text = result.response.text();
  return text + finishNotice(result.response, text, maxOutputTokens);
};

// Modo streaming (SSE): envía cada fragmento al cliente en cuanto Gemini lo genera.
// Eventos: { type: "meta" | "delta" | "done" }. Devuelve el texto completo para guardarlo.
const streamReply = async (res, messages, maxOutputTokens, meta) => {
  res.status(200).set({
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no", // evita que un proxy acumule la respuesta
  });
  res.flushHeaders();

  const send = (data) => {
    if (!res.writableEnded) res.write(`data: ${JSON.stringify(data)}\n\n`);
  };

  // Si el usuario pulsa "detener" o cierra la pestaña, cancelamos la llamada a Gemini
  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) controller.abort();
  });

  send({ type: "meta", ...meta });

  let text = "";
  try {
    // generateContentStream (sin ChatSession) para que cancelar no imprima errores internos del SDK
    const result = await model.generateContentStream(
      {
        contents: toGeminiHistory(messages),
        generationConfig: { temperature: 0.7, maxOutputTokens },
      },
      { signal: controller.signal }
    );
    // Evita un "unhandled rejection" si el stream se cancela antes de leer la respuesta final
    result.response.catch(() => {});

    for await (const chunk of result.stream) {
      let piece = "";
      try {
        piece = chunk.text();
      } catch {
        // fragmento sin texto (p. ej. bloqueado por seguridad): se ignora
      }
      if (piece) {
        text += piece;
        send({ type: "delta", text: piece });
      }
    }

    const extra = finishNotice(await result.response, text, maxOutputTokens);
    if (extra) {
      text += extra;
      send({ type: "delta", text: extra });
    }
  } catch (error) {
    if (controller.signal.aborted) {
      console.warn("[Gemini] Stream cancelado por el cliente".yellow);
      return text;
    }
    console.error("Error en el streaming de Gemini:", error);
    const extra = text
      ? "\n\n> ⚠️ *Se interrumpió la respuesta. Inténtalo de nuevo.*"
      : ERROR_REPLY;
    text += extra;
    send({ type: "delta", text: extra });
  }

  return text;
};

// --- Rutas de la API para la gestión de chats ---

// GET
app.get("/api/chats", authenticateToken, async (req, res) => {
  try {
    const chats = await getChatsByUser(req.userId);
    // const userChats = chats.filter((chat) => chat.userId === req.userId);
    res.json(chats);
  } catch (error) {
    console.error("Error al obtener los chats:", error);
    res.status(500).json({ error: "Hubo un error al recuperar los chats." });
  }
});

// POST
app.post("/api/chats", authenticateToken, async (req, res) => {
  if (!req.userId) {
    return res.status(401).json({ error: "Usuario no autenticado" });
  }
  try {
    const newChat = await createChat({
      title: req.body.title,
      userId: req.userId,
    });
    res.status(201).json(newChat);
  } catch (error) {
    console.error("Error al crear un nuevo chat:", error);
    res.status(500).json({ error: "Hubo un error al crear el chat." });
  }
});

// GET por ID
app.get("/api/chats/:id", authenticateToken, async (req, res) => {
  try {
    const chat = await getChatById(req.params.id, req.userId);
    if (chat) {
      res.json(chat);
    } else {
      res.status(404).json({ error: "Chat no encontrado." });
    }
  } catch (error) {
    console.error("Error al obtener chat por ID:", error);
    res.status(500).json({ error: "Hubo un error al recuperar el chat." });
  }
});

// PUT
app.put("/api/chats/:id", authenticateToken, async (req, res) => {
  const { messages } = req.body;
  if (!messages || !Array.isArray(messages)) {
    return res.status(400).json({ error: "Se requiere un array de mensajes." });
  }
  try {
    const chat = await getChatById(req.params.id, req.userId);
    if (!chat) return res.status(404).json({ error: "Chat no encontrado." });

    let title = chat.title;
    if (messages.length === 1 && title.startsWith("Nuevo Chat")) {
      const firstUserMessage = messages.find((msg) => msg.role === "user");
      if (firstUserMessage) {
        title =
          firstUserMessage.content.substring(0, 30) +
          (firstUserMessage.content.length > 30 ? "..." : "");
      }
    }

    const updatedChat = await updateChat({
      id: req.params.id,
      messages,
      title,
    });
    res.json(updatedChat);
  } catch (error) {
    console.error("Error al actualizar el chat:", error);
    res.status(500).json({ error: "Hubo un error al actualizar el chat." });
  }
});

// DELETE
app.delete("/api/chats/:id", authenticateToken, async (req, res) => {
  try {
    const chat = await getChatById(req.params.id, req.userId);
    if (!chat) return res.status(404).json({ error: "Chat no encontrado." });
    await deleteChat(req.params.id, req.userId);
    res.status(204).send();
  } catch (error) {
    console.error("Error al eliminar el chat:", error);
    res.status(500).json({ error: "Hubo un error al eliminar el chat." });
  }
});

app.post("/api/chat", optionalAuth, async (req, res) => {
  const { chatId, messages: frontendMessages, stream = false } = req.body;

  if (
    !frontendMessages ||
    !Array.isArray(frontendMessages) ||
    frontendMessages.length === 0
  ) {
    return res
      .status(400)
      .json({ error: "Se requiere un array de mensajes no vacío." });
  }

  const isAuth = Boolean(req.userId);
  const maxOutputTokens = isAuth
    ? MAX_OUTPUT_TOKENS_AUTH
    : MAX_OUTPUT_TOKENS_GUEST;
  let currentChat = null;
  let isNewChat = !isAuth;

  // 1. Usuario autenticado: obtener o crear el chat y guardar el mensaje del usuario
  if (isAuth) {
    try {
      if (chatId) currentChat = await getChatById(chatId, req.userId);

      if (!currentChat) {
        isNewChat = true;
        currentChat = await createChatWithMessages({
          title: frontendMessages[0]?.content?.substring(0, 30) || "Nuevo Chat",
          messages: frontendMessages,
          userId: req.userId,
        });
      } else {
        await updateChat({ id: currentChat.id, messages: frontendMessages });
      }
    } catch (error) {
      console.error("Error al preparar el chat:", error);
      return res
        .status(500)
        .json({ error: "Hubo un error al procesar tu solicitud." });
    }
  }

  const meta = { chatId: currentChat?.id ?? null, isNewChat };

  // 2. Generar la respuesta (streaming SSE o JSON clásico)
  let botReply;
  if (stream) {
    botReply = await streamReply(res, frontendMessages, maxOutputTokens, meta);
  } else {
    try {
      botReply = await generateReply(frontendMessages, maxOutputTokens);
    } catch (error) {
      console.error("Error al llamar a la API de Gemini:", error);
      botReply = ERROR_REPLY;
    }
  }

  // 3. Guardar la respuesta del asistente (aunque el usuario la haya detenido a medias)
  if (currentChat && botReply) {
    try {
      await updateChat({
        id: currentChat.id,
        messages: [
          ...frontendMessages,
          { role: "assistant", content: botReply },
        ],
      });
    } catch (error) {
      console.error("Error al guardar la respuesta del asistente:", error);
    }
  }

  // 4. Cerrar la respuesta
  if (stream) {
    if (!res.writableEnded) {
      res.write(`data: ${JSON.stringify({ type: "done" })}\n\n`);
      res.end();
    }
  } else {
    res.json({ reply: botReply, ...meta });
  }
});

app.post("/seed", async (req, res) => {
  if (process.env.NODE_ENV !== "development") {
    return res.status(403).json({
      error: "Esta ruta solo está disponible en el entorno de desarrollo.",
    });
  }
  try {
    await runSeed();
    res.json({
      message: "Seed ejecutado exitosamente, usuarios creados.",
    });
  } catch (error) {
    console.error("Error al insertar los datos:", error);
    res.status(500).json({ error: "Algo salió mal al insertar los datos." });
  }
});

// 7. Iniciar el servidor
app.listen(port, "0.0.0.0", () => {
  console.log(`Servidor backend escuchando en el puerto ${port}`.rainbow);
});
