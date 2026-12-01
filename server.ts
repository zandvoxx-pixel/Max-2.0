import "dotenv/config";
import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Server as HttpServer } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import {
  Content,
  EndSensitivity,
  FunctionDeclaration,
  FunctionResponse,
  GoogleGenAI,
  LiveServerMessage,
  Modality,
  Session,
  StartSensitivity,
  ThinkingLevel,
  Type,
} from "@google/genai";

interface ChatMsg {
  fromUser: boolean;
  text: string;
}

interface TaskSummary {
  id: string;
  title: string;
  done: boolean;
  due?: string;
}

interface NoteSummary {
  id: string;
  title: string;
  content: string;
}

interface AssistantAction {
  type: "add_task" | "complete_task" | "save_note" | "start_timer";
  title?: string;
  due?: string;
  content?: string;
  minutes?: number;
  label?: string;
}

interface GroundingSource {
  title: string;
  uri: string;
}

const BASE_SYSTEM_INSTRUCTION =
  "You are MAX, a calm, sharp personal AI voice assistant for Ansar. " +
  "Keep replies crisp, natural, and concise (1 to 2 short sentences, plain text, no markdown or asterisks). " +
  "Use the provided tools immediately when Ansar asks to add or complete a task, save a note, start a timer, or search live web info.";

const MODELS = ["gemini-3.1-flash-lite", "gemini-4-hydrogen"] as const;

function getThinkingConfig(model: string) {
  return {
    thinkingLevel:
      model === "gemini-3.1-flash-lite"
        ? ThinkingLevel.MINIMAL
        : ThinkingLevel.LOW,
  };
}

const addTaskDeclaration: FunctionDeclaration = {
  name: "addTask",
  description: "Add a new task or reminder to Ansar's personal task list.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      title: {
        type: Type.STRING,
        description: "Short clear title of the task or reminder.",
      },
      due: {
        type: Type.STRING,
        description: "Optional due time or date label, e.g. 'Today 6:00 PM'.",
      },
    },
    required: ["title"],
  },
};

const completeTaskDeclaration: FunctionDeclaration = {
  name: "completeTask",
  description: "Mark an existing task as completed by matching its title.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      title: {
        type: Type.STRING,
        description: "The title or keyword of the task to mark complete.",
      },
    },
    required: ["title"],
  },
};

const saveNoteDeclaration: FunctionDeclaration = {
  name: "saveNote",
  description: "Save a personal note for Ansar.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      title: {
        type: Type.STRING,
        description: "Short title for the note.",
      },
      content: {
        type: Type.STRING,
        description: "Body content of the note.",
      },
    },
    required: ["title", "content"],
  },
};

const startTimerDeclaration: FunctionDeclaration = {
  name: "startTimer",
  description: "Start a countdown timer in minutes.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      minutes: {
        type: Type.NUMBER,
        description: "Duration of the timer in minutes (e.g. 5, 10, 25).",
      },
      label: {
        type: Type.STRING,
        description: "Optional label for the timer, e.g. 'Focus' or 'Break'.",
      },
    },
    required: ["minutes"],
  },
};

const webSearchDeclaration: FunctionDeclaration = {
  name: "webSearch",
  description:
    "Search the live web for real-time or current information such as today's weather, breaking news, live scores, or recent events.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      query: {
        type: Type.STRING,
        description: "Clear search query for live web information.",
      },
    },
    required: ["query"],
  },
};

const TOOLS_FULL = [
  { googleSearch: {} },
];

const TOOLS_FUNCTIONS_ONLY = [
  {
    functionDeclarations: [
      addTaskDeclaration,
      completeTaskDeclaration,
      saveNoteDeclaration,
      startTimerDeclaration,
      webSearchDeclaration,
    ],
  },
];

const app = express();
app.use(express.json({ limit: "10mb" }));

function formatGeminiError(err: unknown): { status: number; message: string } {
  let raw = "";
  if (err instanceof Error) {
    raw = err.message;
  } else if (err && typeof err === "object") {
    const obj = err as {
      message?: unknown;
      reason?: unknown;
      error?: { message?: unknown };
    };
    if (typeof obj.message === "string" && obj.message) {
      raw = obj.message;
    } else if (typeof obj.error?.message === "string" && obj.error.message) {
      raw = obj.error.message;
    } else if (typeof obj.reason === "string" && obj.reason) {
      raw = obj.reason;
    } else {
      try {
        raw = JSON.stringify(err);
      } catch {
        raw = String(err);
      }
    }
  } else {
    raw = String(err);
  }
  if (raw.includes("429") || raw.includes("RESOURCE_EXHAUSTED")) {
    return {
      status: 429,
      message:
        "Gemini API quota limit reached (429). Wait a moment and try again, or select a billing-enabled API key in Settings > Secrets.",
    };
  }
  if (
    raw.includes("403") ||
    raw.includes("PERMISSION_DENIED") ||
    raw.includes("API_KEY_INVALID")
  ) {
    return {
      status: 401,
      message:
        "Gemini API key was rejected. Please check or update GEMINI_API_KEY in Settings > Secrets.",
    };
  }
  return {
    status: 502,
    message: `Gemini API error: ${raw}`,
  };
}

let searchCooldownUntil = 0;
let preferredLiveApiVersion: "v1alpha" | "v1beta" | null = null;

function getApiKey(): string {
  return (process.env.GEMINI_API_KEY || process.env.API_KEY || "").trim();
}

function buildSystemInstruction(state?: {
  localTime?: string;
  tasks?: TaskSummary[];
  notes?: NoteSummary[];
}): string {
  const contextLines: string[] = [];
  if (state?.localTime) {
    contextLines.push(`Current local time: ${state.localTime}`);
  }
  if (Array.isArray(state?.tasks) && state.tasks.length > 0) {
    const activeTasks = state.tasks
      .filter((t) => !t.done)
      .slice(0, 10)
      .map((t) => (t.due ? `${t.title} (${t.due})` : t.title));
    if (activeTasks.length > 0) {
      contextLines.push(`Active tasks: ${activeTasks.join("; ")}`);
    }
  }
  if (Array.isArray(state?.notes) && state.notes.length > 0) {
    const recentNotes = state.notes
      .slice(0, 5)
      .map((n) => `${n.title}: ${n.content.slice(0, 80)}`);
    contextLines.push(`Saved notes: ${recentNotes.join(" | ")}`);
  }

  return contextLines.length > 0
    ? `${BASE_SYSTEM_INSTRUCTION}\n\nAssistant context:\n${contextLines.join("\n")}`
    : BASE_SYSTEM_INSTRUCTION;
}

function sanitizeHistory(rawHistory: unknown): ChatMsg[] {
  if (!Array.isArray(rawHistory)) return [];
  const sanitized: ChatMsg[] = rawHistory
    .filter(
      (item): item is ChatMsg =>
        item !== null &&
        typeof item === "object" &&
        typeof item.fromUser === "boolean" &&
        typeof item.text === "string" &&
        item.text.trim().length > 0
    )
    .slice(-10)
    .map((item) => ({
      fromUser: item.fromUser,
      text: item.text.trim(),
    }));
  const firstUserIdx = sanitized.findIndex((m) => m.fromUser);
  return firstUserIdx >= 0 ? sanitized.slice(firstUserIdx) : [];
}

async function generateWithFastFallback(
  ai: GoogleGenAI,
  buildParams: (
    model: string
  ) => Parameters<typeof ai.models.generateContent>[0]
) {
  let lastError: unknown;
  for (const model of MODELS) {
    try {
      return await ai.models.generateContent(buildParams(model));
    } catch (err) {
      lastError = err;
      const msg = err instanceof Error ? err.message : String(err);
      const isTransient =
        msg.includes("503") ||
        msg.includes("429") ||
        msg.includes("RESOURCE_EXHAUSTED") ||
        msg.includes("UNAVAILABLE");
      if (!isTransient) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("Failed to get response from Gemini");
}

function extractSources(
  response: Awaited<ReturnType<GoogleGenAI["models"]["generateContent"]>>
): GroundingSource[] {
  const chunks =
    response.candidates?.[0]?.groundingMetadata?.groundingChunks ?? [];
  const seen = new Set<string>();
  const sources: GroundingSource[] = [];
  for (const chunk of chunks) {
    const uri = chunk.web?.uri;
    const title = chunk.web?.title;
    if (uri && title && !seen.has(uri)) {
      seen.add(uri);
      sources.push({ title, uri });
    }
  }
  return sources.slice(0, 4);
}

function summarizeActionsReply(actions: AssistantAction[]): string {
  const parts: string[] = [];
  for (const action of actions) {
    if (action.type === "add_task" && action.title) {
      parts.push(
        `Added ${action.title} to your tasks${action.due ? ` for ${action.due}` : ""}.`
      );
    } else if (action.type === "complete_task" && action.title) {
      parts.push(`Marked ${action.title} as complete.`);
    } else if (action.type === "save_note") {
      parts.push(
        action.title && action.title !== "Quick note"
          ? `Saved your note on ${action.title}.`
          : "Saved that note for you."
      );
    } else if (action.type === "start_timer" && action.minutes) {
      const label = action.label ? ` ${action.label.toLowerCase()}` : "";
      parts.push(`Started a ${action.minutes}-minute${label} timer.`);
    }
  }
  return parts.join(" ") || "Done, Ansar.";
}

async function runAssistantTurn(
  ai: GoogleGenAI,
  contents: Content[],
  systemInstruction: string
): Promise<{
  reply: string;
  actions: AssistantAction[];
  sources: GroundingSource[];
}> {
  const firstResponse = await generateWithFastFallback(ai, (model) => ({
    model,
    contents,
    config: {
      thinkingConfig: getThinkingConfig(model),
      systemInstruction,
      tools: TOOLS_FUNCTIONS_ONLY,
    },
  }));

  const actions: AssistantAction[] = [];
  const functionCalls = firstResponse.functionCalls;

  if (functionCalls && functionCalls.length > 0) {
    let searchQuery: string | null = null;

    for (const fc of functionCalls) {
      const args = (fc.args ?? {}) as Record<string, unknown>;
      if (fc.name === "addTask") {
        const title = String(args.title ?? "").trim();
        const due = args.due ? String(args.due).trim() : undefined;
        if (title) {
          actions.push({ type: "add_task", title, due });
        }
      } else if (fc.name === "completeTask") {
        const title = String(args.title ?? "").trim();
        if (title) {
          actions.push({ type: "complete_task", title });
        }
      } else if (fc.name === "saveNote") {
        const title = String(args.title ?? "Quick note").trim();
        const content = String(args.content ?? "").trim();
        if (content) {
          actions.push({ type: "save_note", title, content });
        }
      } else if (fc.name === "startTimer") {
        const minutes = Math.max(1, Math.min(180, Number(args.minutes) || 5));
        const label = args.label ? String(args.label).trim() : "Timer";
        actions.push({ type: "start_timer", minutes, label });
      } else if (fc.name === "webSearch") {
        const q = String(args.query ?? "").trim();
        if (q) searchQuery = q;
      }
    }

    if (searchQuery && Date.now() >= searchCooldownUntil) {
      try {
        const grounded = await ai.models.generateContent({
          model: MODELS[0],
          contents: [
            ...contents,
            {
              role: "user",
              parts: [{ text: `Answer concisely using web search for: ${searchQuery}` }],
            },
          ],
          config: {
            thinkingConfig: getThinkingConfig(MODELS[0]),
            systemInstruction,
            tools: TOOLS_FULL,
            toolConfig: { includeServerSideToolInvocations: true },
          },
        });
        const groundedText = (grounded.text ?? "").trim();
        if (groundedText) {
          return {
            reply: groundedText,
            actions,
            sources: extractSources(grounded),
          };
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("429") || msg.includes("RESOURCE_EXHAUSTED")) {
          searchCooldownUntil = Date.now() + 60_000;
        }
      }
    }

    const inlineReply = (firstResponse.text ?? "").trim();
    return {
      reply: inlineReply || summarizeActionsReply(actions),
      actions,
      sources: extractSources(firstResponse),
    };
  }

  return {
    reply: (firstResponse.text ?? "").trim(),
    actions,
    sources: extractSources(firstResponse),
  };
}

async function generateSpeechBase64(
  apiKey: string,
  text: string,
  requestedVoice: "Charon" | "Fenrir"
): Promise<string | null> {
  const aiAlpha = new GoogleGenAI({
    apiKey,
    apiVersion: "v1alpha",
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });

  let response;
  try {
    response = await aiAlpha.models.generateContent({
      model: "gemini-3.8-flash-lite-tts",
      contents: [
        {
          role: "user",
          parts: [
            {
              text,
              speechMetadata: {
                style:
                  "Deep, rich, resonant baritone male voice speaking smoothly, calmly, and effortlessly with warm conversational pacing",
              },
            },
          ],
        },
      ],
      config: {
        responseModalities: ["AUDIO"],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName: requestedVoice },
          },
        },
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (
      msg.includes("429") ||
      msg.includes("RESOURCE_EXHAUSTED") ||
      msg.includes("403") ||
      msg.includes("API_KEY_INVALID")
    ) {
      throw err;
    }
    const aiDefault = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          "User-Agent": "aistudio-build",
        },
      },
    });
    response = await aiDefault.models.generateContent({
      model: "gemini-3.8-flash-lite-tts",
      contents: [
        {
          role: "user",
          parts: [
            {
              text: `Speak in a deep, smooth, calm baritone male voice: ${text}`,
            },
          ],
        },
      ],
      config: {
        responseModalities: ["AUDIO"],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName: requestedVoice },
          },
        },
      },
    });
  }

  return (
    response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data ?? null
  );
}

async function streamSpeechPcmChunks(
  apiKey: string,
  text: string,
  requestedVoice: "Charon" | "Fenrir",
  onChunk: (pcmBase64: string) => void,
  isAborted: () => boolean
): Promise<boolean> {
  const aiAlpha = new GoogleGenAI({
    apiKey,
    apiVersion: "v1alpha",
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });

  const responseStream = await aiAlpha.models.generateContentStream({
    model: "gemini-3.8-flash-lite-tts",
    contents: [
      {
        role: "user",
        parts: [
          {
            text,
            speechMetadata: {
              style:
                "Deep, rich, resonant baritone male voice speaking smoothly, calmly, and effortlessly with warm conversational pacing",
            },
          },
        ],
      },
    ],
    config: {
      responseModalities: ["AUDIO"],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: { voiceName: requestedVoice },
        },
      },
    },
  });

  let emittedAny = false;
  for await (const chunk of responseStream) {
    if (isAborted()) break;
    const data = chunk.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
    if (data) {
      emittedAny = true;
      onChunk(data);
    }
  }
  return emittedAny;
}

app.post("/api/chat", async (req, res) => {
  const apiKey = getApiKey();
  if (!apiKey) {
    res.status(503).json({
      code: "MISSING_API_KEY",
      error:
        "GEMINI_API_KEY is not configured yet. Add it in Settings > Secrets.",
    });
    return;
  }

  const history = sanitizeHistory(req.body?.history);
  if (history.length === 0) {
    res.status(400).json({ error: "No valid user message provided." });
    return;
  }

  const state = req.body?.assistantState as
    | {
        localTime?: string;
        tasks?: TaskSummary[];
        notes?: NoteSummary[];
      }
    | undefined;
  const systemInstruction = buildSystemInstruction(state);

  try {
    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          "User-Agent": "aistudio-build",
        },
      },
    });

    const contents: Content[] = history.map((m) => ({
      role: m.fromUser ? "user" : "model",
      parts: [{ text: m.text }],
    }));

    const result = await runAssistantTurn(ai, contents, systemInstruction);
    res.json(result);
  } catch (err) {
    const formatted = formatGeminiError(err);
    res.status(formatted.status).json({ error: formatted.message });
  }
});

app.post("/api/voice-chat", async (req, res) => {
  const apiKey = getApiKey();
  if (!apiKey) {
    res.status(503).json({
      code: "MISSING_API_KEY",
      error:
        "GEMINI_API_KEY is not configured yet. Add it in Settings > Secrets.",
    });
    return;
  }

  const audioBase64 =
    typeof req.body?.audioBase64 === "string" ? req.body.audioBase64.trim() : "";
  const rawMime =
    typeof req.body?.mimeType === "string" ? req.body.mimeType : "audio/webm";
  const mimeType = rawMime.split(";")[0]?.trim() || "audio/webm";

  if (!audioBase64) {
    res.status(400).json({ error: "No audio provided." });
    return;
  }

  const history = sanitizeHistory(req.body?.history);
  const state = req.body?.assistantState as
    | {
        localTime?: string;
        tasks?: TaskSummary[];
        notes?: NoteSummary[];
      }
    | undefined;
  const systemInstruction = buildSystemInstruction(state);
  const requestedVoice =
    req.body?.voice === "Fenrir" || req.body?.voice === "Charon"
      ? req.body.voice
      : "Charon";

  try {
    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          "User-Agent": "aistudio-build",
        },
      },
    });

    const priorTurns: Content[] = history.map((m) => ({
      role: m.fromUser ? "user" : "model",
      parts: [{ text: m.text }],
    }));

    const contents: Content[] = [
      ...priorTurns,
      {
        role: "user",
        parts: [
          {
            inlineData: {
              mimeType,
              data: audioBase64,
            },
          },
          {
            text:
              "Listen carefully to the audio above. If there are spoken words from Ansar, respond directly as MAX. " +
              "If the audio contains only silence, static, or no clear human speech, never guess or invent words—reply strictly with [SILENCE].",
          },
        ],
      },
    ];

    const result = await runAssistantTurn(ai, contents, systemInstruction);
    const cleanedReply = result.reply.trim();

    if (
      !cleanedReply ||
      cleanedReply === "[SILENCE]" ||
      cleanedReply.toUpperCase() === "[SILENCE]"
    ) {
      res.json({ silent: true, reply: "", actions: [], sources: [] });
      return;
    }

    let ttsBase64: string | null = null;
    try {
      ttsBase64 = await generateSpeechBase64(
        apiKey,
        cleanedReply.replace(/\*/g, "").trim(),
        requestedVoice
      );
    } catch {
      ttsBase64 = null;
    }

    res.json({
      silent: false,
      reply: cleanedReply,
      actions: result.actions,
      sources: result.sources,
      audioBase64: ttsBase64,
      mimeType: "audio/wav",
    });
  } catch (err) {
    const formatted = formatGeminiError(err);
    res.status(formatted.status).json({ error: formatted.message });
  }
});

app.post("/api/voice-stream", async (req, res) => {
  const apiKey = getApiKey();
  if (!apiKey) {
    res.status(503).json({
      code: "MISSING_API_KEY",
      error:
        "GEMINI_API_KEY is not configured yet. Add it in Settings > Secrets.",
    });
    return;
  }

  const audioBase64 =
    typeof req.body?.audioBase64 === "string" ? req.body.audioBase64.trim() : "";
  const rawMime =
    typeof req.body?.mimeType === "string" ? req.body.mimeType : "audio/webm";
  const mimeType = rawMime.split(";")[0]?.trim() || "audio/webm";

  if (!audioBase64) {
    res.status(400).json({ error: "No audio provided." });
    return;
  }

  const history = sanitizeHistory(req.body?.history);
  const state = req.body?.assistantState as
    | {
        localTime?: string;
        tasks?: TaskSummary[];
        notes?: NoteSummary[];
      }
    | undefined;
  const systemInstruction = buildSystemInstruction(state);
  const requestedVoice =
    req.body?.voice === "Fenrir" || req.body?.voice === "Charon"
      ? req.body.voice
      : "Charon";

  let clientClosed = false;
  res.on("close", () => {
    if (!res.writableEnded) {
      clientClosed = true;
    }
  });

  res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");

  const writeEvent = (payload: Record<string, unknown>) => {
    if (!clientClosed && !res.writableEnded) {
      res.write(JSON.stringify(payload) + "\n");
    }
  };

  try {
    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          "User-Agent": "aistudio-build",
        },
      },
    });

    const priorTurns: Content[] = history.map((m) => ({
      role: m.fromUser ? "user" : "model",
      parts: [{ text: m.text }],
    }));

    const contents: Content[] = [
      ...priorTurns,
      {
        role: "user",
        parts: [
          {
            inlineData: {
              mimeType,
              data: audioBase64,
            },
          },
          {
            text:
              "Listen carefully to the audio above. If there are spoken words from Ansar, respond directly as MAX. " +
              "If the audio contains only silence, static, or no clear human speech, never guess or invent words—reply strictly with [SILENCE].",
          },
        ],
      },
    ];

    const result = await runAssistantTurn(ai, contents, systemInstruction);
    if (clientClosed) {
      res.end();
      return;
    }

    const cleanedReply = result.reply.trim();
    if (
      !cleanedReply ||
      cleanedReply === "[SILENCE]" ||
      cleanedReply.toUpperCase() === "[SILENCE]"
    ) {
      writeEvent({ type: "silence" });
      res.end();
      return;
    }

    writeEvent({
      type: "reply",
      reply: cleanedReply,
      actions: result.actions,
      sources: result.sources,
    });

    const spokenText = cleanedReply.replace(/\*/g, "").trim();
    if (spokenText && !clientClosed) {
      try {
        const streamed = await streamSpeechPcmChunks(
          apiKey,
          spokenText,
          requestedVoice,
          (pcmBase64) => writeEvent({ type: "audio", pcmBase64 }),
          () => clientClosed
        );
        if (!streamed && !clientClosed) {
          const wav = await generateSpeechBase64(
            apiKey,
            spokenText,
            requestedVoice
          );
          if (wav) {
            writeEvent({ type: "audio_wav", audioBase64: wav });
          } else {
            writeEvent({ type: "tts_fallback" });
          }
        }
      } catch {
        if (!clientClosed) {
          writeEvent({ type: "tts_fallback" });
        }
      }
    }

    writeEvent({ type: "done" });
    res.end();
  } catch (err) {
    const formatted = formatGeminiError(err);
    writeEvent({ type: "error", error: formatted.message, status: formatted.status });
    res.end();
  }
});

app.post("/api/tts", async (req, res) => {
  const apiKey = getApiKey();
  if (!apiKey) {
    res.status(503).json({
      code: "MISSING_API_KEY",
      error:
        "GEMINI_API_KEY is not configured yet. Add it in Settings > Secrets.",
    });
    return;
  }

  const rawText = typeof req.body?.text === "string" ? req.body.text : "";
  const text = rawText.replace(/\*/g, "").trim();
  if (!text) {
    res.status(400).json({ error: "No text provided for speech." });
    return;
  }

  const requestedVoice =
    req.body?.voice === "Fenrir" || req.body?.voice === "Charon"
      ? req.body.voice
      : "Charon";

  try {
    const base64Audio = await generateSpeechBase64(
      apiKey,
      text,
      requestedVoice
    );
    if (!base64Audio) {
      res.status(502).json({ error: "No audio returned by TTS model." });
      return;
    }

    res.json({ audioBase64: base64Audio, mimeType: "audio/wav" });
  } catch (err) {
    const formatted = formatGeminiError(err);
    res.status(formatted.status).json({ error: formatted.message });
  }
});

app.post("/api/transcribe", async (req, res) => {
  const apiKey = getApiKey();
  if (!apiKey) {
    res.status(503).json({
      code: "MISSING_API_KEY",
      error:
        "GEMINI_API_KEY is not configured yet. Add it in Settings > Secrets.",
    });
    return;
  }

  const audioBase64 =
    typeof req.body?.audioBase64 === "string" ? req.body.audioBase64.trim() : "";
  const rawMime =
    typeof req.body?.mimeType === "string" ? req.body.mimeType : "audio/webm";
  const mimeType = rawMime.split(";")[0]?.trim() || "audio/webm";

  if (!audioBase64) {
    res.status(400).json({ error: "No audio provided." });
    return;
  }

  try {
    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          "User-Agent": "aistudio-build",
        },
      },
    });

    const response = await generateWithFastFallback(ai, (model) => ({
      model,
      contents: {
        parts: [
          {
            inlineData: {
              mimeType,
              data: audioBase64,
            },
          },
          {
            text: "Transcribe the spoken words accurately. Return only the spoken transcript text with no quotes or extra commentary. If there is only silence or background noise, return an empty string.",
          },
        ],
      },
      config: {
        thinkingConfig: getThinkingConfig(model),
      },
    }));

    const transcript = (response.text ?? "").trim();
    res.json({ transcript });
  } catch (err) {
    const formatted = formatGeminiError(err);
    res.status(formatted.status).json({ error: formatted.message });
  }
});

app.use("/api", (_req, res) => {
  res.status(404).json({ error: "API route not found." });
});

app.use(
  (
    err: unknown,
    _req: express.Request,
    res: express.Response,
    _next: express.NextFunction
  ) => {
    const message =
      err instanceof Error ? err.message : "Internal server error.";
    res.status(500).json({ error: message });
  }
);

function attachLiveWebSocket(httpServer: HttpServer) {
  const wss = new WebSocketServer({ server: httpServer, path: "/api/live" });

  wss.on("connection", (clientWs) => {
    const apiKey = getApiKey();
    const sendJson = (payload: Record<string, unknown>) => {
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(JSON.stringify(payload));
      }
    };

    if (!apiKey) {
      sendJson({
        type: "error",
        code: "MISSING_API_KEY",
        error:
          "GEMINI_API_KEY is not configured yet. Add it in Settings > Secrets.",
      });
      clientWs.close();
      return;
    }

    let liveSession: Session | null = null;
    let sessionStarted = false;
    let closed = false;
    const pendingAudioChunks: string[] = [];

    const connectLiveWithVersion = async (
      apiVersion: "v1beta" | "v1alpha" | undefined,
      requestedVoice: "Charon" | "Fenrir",
      systemInstruction: string
    ): Promise<Session> => {
      const client = new GoogleGenAI({
        apiKey,
        ...(apiVersion ? { apiVersion } : {}),
        httpOptions: {
          headers: {
            "User-Agent": "aistudio-build",
          },
        },
      });
      return await client.live.connect({
        model: "gemini-3.8-live",
        config: {
          responseModalities: [Modality.AUDIO],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: requestedVoice },
            },
          },
          outputAudioTranscription: {},
          inputAudioTranscription: {},
          realtimeInputConfig: {
            automaticActivityDetection: {
              disabled: false,
              startOfSpeechSensitivity: StartSensitivity.START_SENSITIVITY_HIGH,
              endOfSpeechSensitivity: EndSensitivity.END_SENSITIVITY_HIGH,
              prefixPaddingMs: 120,
              silenceDurationMs: 320,
            },
          },
          systemInstruction,
          tools: TOOLS_FUNCTIONS_ONLY,
        },
        callbacks: {
          onmessage: async (message: LiveServerMessage) => {
              if (closed) return;
              const content = message.serverContent;

              if (content?.inputTranscription?.text) {
                sendJson({
                  type: "user_transcript",
                  text: content.inputTranscription.text,
                });
              }

              if (content?.outputTranscription?.text) {
                sendJson({
                  type: "subtitle_delta",
                  text: content.outputTranscription.text,
                });
              }

              for (const part of content?.modelTurn?.parts ?? []) {
                if (part.inlineData?.data) {
                  sendJson({
                    type: "audio",
                    data: part.inlineData.data,
                  });
                }
              }

              if (content?.interrupted) {
                sendJson({ type: "interrupted" });
              }

              if (content?.turnComplete) {
                sendJson({ type: "turn_complete" });
              }

              const toolCalls = message.toolCall?.functionCalls;
              if (toolCalls && toolCalls.length > 0) {
                const actions: AssistantAction[] = [];
                const functionResponses: FunctionResponse[] = [];

                for (const fc of toolCalls) {
                  const args = (fc.args ?? {}) as Record<string, unknown>;
                  if (fc.name === "addTask") {
                    const title = String(args.title ?? "").trim();
                    const due = args.due ? String(args.due).trim() : undefined;
                    if (title) {
                      actions.push({ type: "add_task", title, due });
                    }
                    functionResponses.push({
                      id: fc.id,
                      name: fc.name,
                      response: { ok: true, title, due },
                    });
                  } else if (fc.name === "completeTask") {
                    const title = String(args.title ?? "").trim();
                    if (title) {
                      actions.push({ type: "complete_task", title });
                    }
                    functionResponses.push({
                      id: fc.id,
                      name: fc.name,
                      response: { ok: true, title },
                    });
                  } else if (fc.name === "saveNote") {
                    const title = String(args.title ?? "Quick note").trim();
                    const contentText = String(args.content ?? "").trim();
                    if (contentText) {
                      actions.push({
                        type: "save_note",
                        title,
                        content: contentText,
                      });
                    }
                    functionResponses.push({
                      id: fc.id,
                      name: fc.name,
                      response: { ok: true, title },
                    });
                  } else if (fc.name === "startTimer") {
                    const minutes = Math.max(
                      1,
                      Math.min(180, Number(args.minutes) || 5)
                    );
                    const label = args.label
                      ? String(args.label).trim()
                      : "Timer";
                    actions.push({ type: "start_timer", minutes, label });
                    functionResponses.push({
                      id: fc.id,
                      name: fc.name,
                      response: { ok: true, minutes, label },
                    });
                  } else if (fc.name === "webSearch") {
                    const query = String(args.query ?? "").trim();
                    let summary = "No web results found.";
                    if (query && Date.now() >= searchCooldownUntil) {
                      try {
                        const searchAi = new GoogleGenAI({
                          apiKey,
                          httpOptions: {
                            headers: {
                              "User-Agent": "aistudio-build",
                            },
                          },
                        });
                        const grounded = await searchAi.models.generateContent({
                          model: MODELS[0],
                          contents: [
                            {
                              role: "user",
                              parts: [
                                {
                                  text: `Answer in 1 to 2 short spoken sentences using web search: ${query}`,
                                },
                              ],
                            },
                          ],
                          config: {
                            thinkingConfig: getThinkingConfig(MODELS[0]),
                            tools: TOOLS_FULL,
                            toolConfig: {
                              includeServerSideToolInvocations: true,
                            },
                          },
                        });
                        summary = (grounded.text ?? "").trim() || summary;
                      } catch (err) {
                        const msg =
                          err instanceof Error ? err.message : String(err);
                        if (
                          msg.includes("429") ||
                          msg.includes("RESOURCE_EXHAUSTED")
                        ) {
                          searchCooldownUntil = Date.now() + 60_000;
                        }
                      }
                    }
                    functionResponses.push({
                      id: fc.id,
                      name: fc.name,
                      response: { summary },
                    });
                  }
                }

                if (actions.length > 0) {
                  sendJson({ type: "actions", actions });
                }
                if (functionResponses.length > 0 && !closed) {
                  liveSession?.sendToolResponse({ functionResponses });
                }
              }
            },
          onerror: (err: unknown) => {
            if (closed || !liveSession) return;
            const formatted = formatGeminiError(err);
            sendJson({
              type: "error",
              error: formatted.message,
              status: formatted.status,
            });
          },
          onclose: (ev: { code?: number; reason?: string }) => {
            if (!closed && liveSession) {
              sendJson({
                type: "session_closed",
                code: ev?.code,
                reason: ev?.reason,
              });
            }
          },
        },
      });
    };

    const startLiveSession = async (
      requestedVoice: "Charon" | "Fenrir" = "Charon",
      state?: {
        localTime?: string;
        tasks?: TaskSummary[];
        notes?: NoteSummary[];
      }
    ) => {
      if (sessionStarted || closed) return;
      sessionStarted = true;

      const systemInstruction =
        buildSystemInstruction(state) +
        "\nYou are in a real-time spoken voice session with Ansar. Respond immediately, smoothly, and naturally in 1 to 2 short plain-text sentences.";

      try {
        let session: Session;
        if (preferredLiveApiVersion) {
          session = await connectLiveWithVersion(
            preferredLiveApiVersion,
            requestedVoice,
            systemInstruction
          );
        } else {
          try {
            session = await connectLiveWithVersion(
              "v1alpha",
              requestedVoice,
              systemInstruction
            );
            preferredLiveApiVersion = "v1alpha";
          } catch (firstErr) {
            const msg =
              firstErr instanceof Error ? firstErr.message : String(firstErr);
            if (!msg.includes("404") && !msg.includes("setup completed")) {
              throw firstErr;
            }
            session = await connectLiveWithVersion(
              "v1beta",
              requestedVoice,
              systemInstruction
            );
            preferredLiveApiVersion = "v1beta";
          }
        }

        if (closed) {
          session.close();
          return;
        }

        liveSession = session;
        sendJson({ type: "ready" });

        while (pendingAudioChunks.length > 0 && !closed) {
          const chunk = pendingAudioChunks.shift();
          if (chunk) {
            liveSession.sendRealtimeInput({
              audio: { data: chunk, mimeType: "audio/pcm;rate=16000" },
            });
          }
        }
      } catch (err) {
        if (!closed) {
          const baseEnv = process.env.GOOGLE_GEMINI_BASE_URL || "default";
          const formatted = formatGeminiError(err);
          sendJson({
            type: "error",
            error: `${formatted.message} (base=${baseEnv})`,
            status: formatted.status,
          });
          clientWs.close();
        }
      }
    };

    clientWs.on("message", (raw) => {
      if (closed) return;
      let msg: {
        type?: string;
        voice?: string;
        assistantState?: {
          localTime?: string;
          tasks?: TaskSummary[];
          notes?: NoteSummary[];
        };
        data?: string;
      };
      try {
        msg = JSON.parse(raw.toString()) as typeof msg;
      } catch {
        return;
      }

      if (msg.type === "start") {
        const requestedVoice =
          msg.voice === "Fenrir" || msg.voice === "Charon"
            ? msg.voice
            : "Charon";
        void startLiveSession(requestedVoice, msg.assistantState);
        return;
      }

      if (msg.type === "audio" && typeof msg.data === "string" && msg.data) {
        if (liveSession) {
          liveSession.sendRealtimeInput({
            audio: { data: msg.data, mimeType: "audio/pcm;rate=16000" },
          });
        } else {
          if (pendingAudioChunks.length < 40) {
            pendingAudioChunks.push(msg.data);
          }
          if (!sessionStarted) {
            void startLiveSession("Charon");
          }
        }
        return;
      }

      if (msg.type === "text" && typeof msg.data === "string" && msg.data.trim() && liveSession) {
        liveSession.sendRealtimeInput({ text: msg.data.trim() });
        return;
      }

      if (msg.type === "audio_end" && liveSession) {
        liveSession.sendRealtimeInput({ audioStreamEnd: true });
      }
    });

    const cleanup = () => {
      if (closed) return;
      closed = true;
      pendingAudioChunks.length = 0;
      try {
        liveSession?.close();
      } catch {
        // Ignore close errors
      }
      liveSession = null;
    };

    clientWs.on("close", cleanup);
    clientWs.on("error", cleanup);
  });
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function startServer() {
  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, "dist");
    app.use(express.static(distDir));
    app.use((_req, res) => {
      res.sendFile(path.join(distDir, "index.html"));
    });
  }

  const httpServer = app.listen(3000, "0.0.0.0", () => {
    console.log("MAX server listening on http://0.0.0.0:3000");
  });
  attachLiveWebSocket(httpServer);
}

startServer();
