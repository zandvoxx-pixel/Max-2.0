import { useEffect, useRef, useState } from "react";
import {
  PENTAGON_4D,
  computePentagonViewport,
  projectPentagon4D,
} from "./utils/pentagon4d";
import {
  base64ToPcmFloat32,
  downsampleFloat32ToInt16,
  int16ToBase64,
} from "./utils/audioPcm";
import { createVadTracker } from "./utils/vad";

type PanelTab = "tasks" | "notes" | "timer" | null;
type VoicePreset = "Charon" | "Fenrir";

interface AssistantAction {
  type: "add_task" | "complete_task" | "save_note" | "start_timer";
  title?: string;
  due?: string;
  content?: string;
  minutes?: number;
  label?: string;
}

interface HistoryMsg {
  fromUser: boolean;
  text: string;
}

interface TaskItem {
  id: string;
  title: string;
  due?: string;
  done: boolean;
  createdAt: string;
}

interface NoteItem {
  id: string;
  title: string;
  content: string;
  createdAt: string;
}

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}

interface SpeechRecognitionResultLike {
  0: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionEventLike {
  results: ArrayLike<SpeechRecognitionResultLike>;
}

interface SpeechRecognitionErrorEventLike {
  error?: string;
}

interface SpeechRecognitionLike {
  lang: string;
  interimResults: boolean;
  maxAlternatives: number;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type SpeechRecognitionConstructor = new () => SpeechRecognitionLike;

declare global {
  interface Window {
    SpeechRecognition?: SpeechRecognitionConstructor;
    webkitSpeechRecognition?: SpeechRecognitionConstructor;
  }
}

const TASKS_STORAGE_KEY = "max_assistant_tasks_v1";
const NOTES_STORAGE_KEY = "max_assistant_notes_v1";
const CC_ENABLED_KEY = "max_cc_enabled_v1";

function formatTime(date: Date): string {
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function formatCountdown(totalSeconds: number): string {
  const clamped = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function loadStoredJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const commaIdx = result.indexOf(",");
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(new Error("Failed to read recorded audio."));
    reader.readAsDataURL(blob);
  });
}



interface PentagonWallpaperProps {
  listening: boolean;
  thinking: boolean;
  speaking: boolean;
  ttsAnalyserRef: React.RefObject<AnalyserNode | null>;
  micAnalyserRef: React.RefObject<AnalyserNode | null>;
  onPress: () => void;
}

function PentagonWallpaper({
  listening,
  thinking,
  speaking,
  ttsAnalyserRef,
  micAnalyserRef,
  onPress,
}: PentagonWallpaperProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stateRef = useRef({ listening, thinking, speaking });

  useEffect(() => {
    stateRef.current = { listening, thinking, speaking };
  }, [listening, thinking, speaking]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const prefersReducedMotion = window.matchMedia(
      "(prefers-reduced-motion: reduce)"
    ).matches;

    let rafId = 0;
    let lastTime = performance.now();
    let angleXW = 0.45;
    let angleYW = 0.3;
    let angleXZ = 0.25;
    let angleYZ = 0.2;
    let smoothEnergy = 0;
    let smoothScale = 1;
    let smoothSpeed = 0.42;
    let freqBuf: Uint8Array<ArrayBuffer> | null = null;

    const readAnalyserEnergy = (analyser: AnalyserNode | null): number => {
      if (!analyser) return 0;
      if (!freqBuf || freqBuf.length !== analyser.frequencyBinCount) {
        freqBuf = new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount));
      }
      analyser.getByteFrequencyData(freqBuf);
      let sum = 0;
      const bins = Math.min(28, freqBuf.length);
      for (let i = 0; i < bins; i++) {
        sum += freqBuf[i];
      }
      return sum / (bins * 255);
    };

    const draw = (now: number) => {
      const dt = Math.min((now - lastTime) / 1000, 0.1);
      lastTime = now;

      const rect = canvas.getBoundingClientRect();
      const width = Math.max(rect.width || window.innerWidth, 320);
      const height = Math.max(rect.height || window.innerHeight, 320);
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const targetW = Math.round(width * dpr);
      const targetH = Math.round(height * dpr);

      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }

      const { listening: isL, thinking: isT, speaking: isS } = stateRef.current;
      const tSec = now / 1000;

      let targetEnergy = 0;
      if (isS && ttsAnalyserRef.current) {
        targetEnergy = Math.max(0.24, readAnalyserEnergy(ttsAnalyserRef.current) * 1.25);
      } else if (isS) {
        targetEnergy = 0.44 + 0.22 * Math.sin(tSec * 6.5);
      } else if (isL && micAnalyserRef.current) {
        targetEnergy = Math.max(
          0.22,
          readAnalyserEnergy(micAnalyserRef.current) * 1.65
        );
      } else if (isL) {
        targetEnergy = 0.36 + 0.16 * Math.sin(tSec * 4.8);
      } else if (isT) {
        targetEnergy = 0.3 + 0.14 * Math.sin(tSec * 6.0);
      } else {
        targetEnergy = 0.09 + 0.035 * Math.sin(tSec * 1.35);
      }

      smoothEnergy += (targetEnergy - smoothEnergy) * Math.min(1, dt * 11);

      // Expand noticeably when AI speaks; shrink smoothly when user speaks
      const targetScale = isS
        ? Math.min(1.28, 1.14 + smoothEnergy * 0.14)
        : isL
          ? Math.max(0.6, 0.78 - smoothEnergy * 0.18)
          : isT
            ? 0.86 + 0.025 * Math.sin(tSec * 6.5)
            : 1.0 + 0.018 * Math.sin(tSec * 1.4);

      const scaleLerp = isL || isS ? 8.5 : 5.5;
      smoothScale += (targetScale - smoothScale) * Math.min(1, dt * scaleLerp);

      const targetSpeed = isS
        ? 1.15 + smoothEnergy * 0.95
        : isT
          ? 1.95
          : isL
            ? 0.95 + smoothEnergy * 0.6
            : 0.42;
      smoothSpeed += (targetSpeed - smoothSpeed) * Math.min(1, dt * 6);

      if (!prefersReducedMotion) {
        angleXW += dt * 0.48 * smoothSpeed;
        angleYW += dt * 0.34 * smoothSpeed;
        angleXZ += dt * 0.38 * smoothSpeed;
        angleYZ += dt * 0.22 * smoothSpeed;
      }

      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, width, height);

      // Center within the space below the 56px top bar and fit inside screen
      const { cx, cy, minDim, radius } = computePentagonViewport(
        width,
        height,
        56,
        smoothScale
      );

      // Ambient white light glow centered on the pentagon (tight when shrunk, expansive when speaking)
      const maxGlowR = minDim * (0.46 * smoothScale + 0.14 + smoothEnergy * 0.1);
      const ambientGlow = ctx.createRadialGradient(cx, cy, 0, cx, cy, maxGlowR);
      ambientGlow.addColorStop(
        0,
        `rgba(255, 255, 255, ${0.14 + smoothEnergy * 0.24})`
      );
      ambientGlow.addColorStop(
        0.38,
        `rgba(255, 255, 255, ${0.055 + smoothEnergy * 0.09})`
      );
      ambientGlow.addColorStop(1, "rgba(255, 255, 255, 0)");
      ctx.fillStyle = ambientGlow;
      ctx.beginPath();
      ctx.arc(cx, cy, maxGlowR, 0, Math.PI * 2);
      ctx.fill();

      // 4D -> 3D -> 2D projection
      const projected = projectPentagon4D(
        PENTAGON_4D.vertices,
        { xw: angleXW, yw: angleYW, xz: angleXZ, yz: angleYZ },
        cx,
        cy,
        radius
      );

      // Depth-sorted white point-to-point lines
      const sortedEdges = PENTAGON_4D.edges
        .map(([a, b, kind]) => {
          const pa = projected[a];
          const pb = projected[b];
          return {
            pa,
            pb,
            kind,
            avgDepth: (pa.depth + pb.depth) * 0.5,
          };
        })
        .sort((e1, e2) => e1.avgDepth - e2.avgDepth);

      ctx.lineCap = "round";
      for (const edge of sortedEdges) {
        const depthNorm = Math.max(0, Math.min(1, (edge.avgDepth + 1.4) / 2.8));
        const baseAlpha =
          edge.kind === "outer"
            ? 0.3 + depthNorm * 0.65
            : edge.kind === "inner"
              ? 0.24 + depthNorm * 0.55
              : edge.kind === "strut"
                ? 0.18 + depthNorm * 0.48
                : edge.kind === "star"
                  ? 0.14 + depthNorm * 0.32
                  : 0.11 + depthNorm * 0.28;

        const alpha = Math.min(1, baseAlpha + smoothEnergy * 0.24);
        const lineW =
          edge.kind === "outer"
            ? 1.2 + depthNorm * 1.1
            : edge.kind === "strut"
              ? 0.9 + depthNorm * 0.7
              : 0.75 + depthNorm * 0.5;

        if (depthNorm > 0.48) {
          ctx.strokeStyle = `rgba(255, 255, 255, ${(0.08 + smoothEnergy * 0.14) * depthNorm})`;
          ctx.lineWidth = lineW + 4.5 + smoothEnergy * 4;
          ctx.beginPath();
          ctx.moveTo(edge.pa.sx, edge.pa.sy);
          ctx.lineTo(edge.pb.sx, edge.pb.sy);
          ctx.stroke();
        }

        ctx.strokeStyle = `rgba(255, 255, 255, ${alpha})`;
        ctx.lineWidth = lineW;
        ctx.beginPath();
        ctx.moveTo(edge.pa.sx, edge.pa.sy);
        ctx.lineTo(edge.pb.sx, edge.pb.sy);
        ctx.stroke();
      }

      // Depth-sorted glowing white points
      const sortedVertices = [...projected].sort((v1, v2) => v1.depth - v2.depth);
      for (const pt of sortedVertices) {
        const depthNorm = Math.max(0, Math.min(1, (pt.depth + 1.4) / 2.8));
        const haloR = (8.5 + depthNorm * 8.5) * (1 + smoothEnergy * 0.4);
        const halo = ctx.createRadialGradient(
          pt.sx,
          pt.sy,
          0,
          pt.sx,
          pt.sy,
          haloR
        );
        halo.addColorStop(
          0,
          `rgba(255, 255, 255, ${0.58 + depthNorm * 0.38})`
        );
        halo.addColorStop(1, "rgba(255, 255, 255, 0)");
        ctx.fillStyle = halo;
        ctx.beginPath();
        ctx.arc(pt.sx, pt.sy, haloR, 0, Math.PI * 2);
        ctx.fill();

        const dotR = 2.0 + depthNorm * 2.2 + smoothEnergy * 0.75;
        ctx.fillStyle = `rgba(255, 255, 255, ${0.75 + depthNorm * 0.25})`;
        ctx.beginPath();
        ctx.arc(pt.sx, pt.sy, dotR, 0, Math.PI * 2);
        ctx.fill();
      }

      ctx.restore();
      rafId = requestAnimationFrame(draw);
    };

    rafId = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(rafId);
  }, [ttsAnalyserRef, micAnalyserRef]);

  const ariaLabel = speaking
    ? "Speaking, press to stop"
    : listening
      ? "Listening, press to stop"
      : thinking
        ? "Thinking"
        : "Press pentagon to talk";

  const stateLabel = speaking
    ? "speaking"
    : listening
      ? "listening"
      : thinking
        ? "thinking"
        : "idle";

  return (
    <button
      type="button"
      onClick={onPress}
      aria-label={ariaLabel}
      data-testid="pentagon-trigger"
      data-state={stateLabel}
      className="fixed inset-0 z-0 h-full w-full cursor-pointer bg-transparent focus-visible:outline-none"
    >
      <canvas ref={canvasRef} className="h-full w-full" />
    </button>
  );
}

export default function App() {
  const [activePanel, setActivePanel] = useState<PanelTab>(null);
  const [ccEnabled, setCcEnabled] = useState<boolean>(() =>
    loadStoredJson<boolean>(CC_ENABLED_KEY, false)
  );
  const [subtitleText, setSubtitleText] = useState<string>("");
  const [lastReplyText, setLastReplyText] = useState<string>("");
  const [errorNotice, setErrorNotice] = useState<string | null>(null);
  const [lastFailedPrompt, setLastFailedPrompt] = useState<string | null>(null);

  const [listening, setListening] = useState(false);
  const [thinking, setThinking] = useState(false);
  const [speaking, setSpeaking] = useState(false);

  // Personal assistant tasks
  const [tasks, setTasks] = useState<TaskItem[]>(() =>
    loadStoredJson<TaskItem[]>(TASKS_STORAGE_KEY, [])
  );
  const [taskFilter, setTaskFilter] = useState<"all" | "active" | "done">("all");
  const [newTaskTitle, setNewTaskTitle] = useState("");
  const [newTaskDue, setNewTaskDue] = useState("");

  // Personal assistant notes
  const [notes, setNotes] = useState<NoteItem[]>(() =>
    loadStoredJson<NoteItem[]>(NOTES_STORAGE_KEY, [])
  );
  const [newNoteTitle, setNewNoteTitle] = useState("");
  const [newNoteContent, setNewNoteContent] = useState("");

  // Focus / Countdown timer
  const [timerSecondsLeft, setTimerSecondsLeft] = useState<number>(300);
  const [timerRunning, setTimerRunning] = useState<boolean>(false);
  const [timerLabel, setTimerLabel] = useState<string>("Focus");
  const [customMinutes, setCustomMinutes] = useState<string>("10");

  const historyRef = useRef<HistoryMsg[]>([]);
  const recognizerRef = useRef<SpeechRecognitionLike | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const micAnalyserRef = useRef<AnalyserNode | null>(null);
  const vadTimerRef = useRef<number | null>(null);
  const micSrcRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const micZeroGainRef = useRef<GainNode | null>(null);
  const vadStopReasonRef = useRef<
    "silence_after_speech" | "no_speech_timeout" | "max_duration" | "manual" | null
  >(null);
  const recordedChunksRef = useRef<BlobPart[]>([]);
  const lastFailedAudioBlobRef = useRef<Blob | null>(null);
  const [hasFailedAudio, setHasFailedAudio] = useState(false);

  const tasksRef = useRef<TaskItem[]>(tasks);
  const notesRef = useRef<NoteItem[]>(notes);
  const voicePresetRef = useRef<VoicePreset>("Charon");

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const audioSourceRef = useRef<MediaElementAudioSourceNode | null>(null);
  const eqInputRef = useRef<GainNode | null>(null);
  const ttsAnalyserRef = useRef<AnalyserNode | null>(null);
  const ttsAbortRef = useRef<AbortController | null>(null);
  const voiceAbortRef = useRef<AbortController | null>(null);
  const activePcmSourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const nextPcmTimeRef = useRef<number>(0);
  const pendingPcmByteRef = useRef<number | null>(null);
  const pcmStreamDoneRef = useRef<boolean>(true);
  const audioCacheRef = useRef<Map<string, string>>(new Map());

  const liveWsRef = useRef<WebSocket | null>(null);
  const liveProcessorRef = useRef<ScriptProcessorNode | null>(null);
  const liveActiveRef = useRef<boolean>(false);
  const liveReadyRef = useRef<boolean>(false);
  const liveTurnActiveRef = useRef<boolean>(false);
  const liveTurnSubtitleRef = useRef<string>("");

  useEffect(() => {
    tasksRef.current = tasks;
    localStorage.setItem(TASKS_STORAGE_KEY, JSON.stringify(tasks));
  }, [tasks]);

  useEffect(() => {
    notesRef.current = notes;
    localStorage.setItem(NOTES_STORAGE_KEY, JSON.stringify(notes));
  }, [notes]);

  useEffect(() => {
    localStorage.setItem(CC_ENABLED_KEY, JSON.stringify(ccEnabled));
    if (ccEnabled && !subtitleText && lastReplyText) {
      setSubtitleText(lastReplyText);
    }
  }, [ccEnabled, lastReplyText, subtitleText]);

  const playChime = () => {
    try {
      const Ctx = window.AudioContext;
      if (!Ctx) return;
      const ctx = audioCtxRef.current ?? new Ctx();
      audioCtxRef.current = ctx;
      if (ctx.state === "suspended") {
        void ctx.resume();
      }
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(528, ctx.currentTime);
      osc.frequency.exponentialRampToValueAtTime(396, ctx.currentTime + 0.65);
      gain.gain.setValueAtTime(0.14, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.7);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.72);
    } catch {
      // Ignore audio errors
    }
  };

  useEffect(() => {
    if (!timerRunning) return;
    const id = window.setInterval(() => {
      setTimerSecondsLeft((prev) => {
        if (prev <= 1) {
          setTimerRunning(false);
          playChime();
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => window.clearInterval(id);
  }, [timerRunning]);

  const ensureAudioPipeline = () => {
    if (!audioRef.current) {
      audioRef.current = new Audio();
      audioRef.current.preload = "auto";
    }
    try {
      const Ctx = window.AudioContext;
      if (!Ctx) return audioRef.current;
      if (!audioCtxRef.current) {
        audioCtxRef.current = new Ctx();
      }
      const ctx = audioCtxRef.current;
      if (ctx.state === "suspended") {
        void ctx.resume();
      }
      if (!eqInputRef.current) {
        const eqInput = ctx.createGain();
        eqInput.gain.value = 1;

        // Deep smooth baritone EQ shared by HTMLAudioElement and streaming PCM
        const lowShelf = ctx.createBiquadFilter();
        lowShelf.type = "lowshelf";
        lowShelf.frequency.value = 140;
        lowShelf.gain.value = 4.6;

        const midPresence = ctx.createBiquadFilter();
        midPresence.type = "peaking";
        midPresence.frequency.value = 3000;
        midPresence.Q.value = 1.1;
        midPresence.gain.value = -2.4;

        const highSmooth = ctx.createBiquadFilter();
        highSmooth.type = "lowpass";
        highSmooth.frequency.value = 8400;

        const analyser = ctx.createAnalyser();
        analyser.fftSize = 128;
        analyser.smoothingTimeConstant = 0.82;

        eqInput.connect(lowShelf);
        lowShelf.connect(midPresence);
        midPresence.connect(highSmooth);
        highSmooth.connect(analyser);
        analyser.connect(ctx.destination);

        eqInputRef.current = eqInput;
        ttsAnalyserRef.current = analyser;
      }
      if (!audioSourceRef.current && eqInputRef.current) {
        const src = ctx.createMediaElementSource(audioRef.current);
        src.connect(eqInputRef.current);
        audioSourceRef.current = src;
      }
    } catch {
      // Fallback to direct HTMLAudioElement
    }
    return audioRef.current;
  };

  const cleanupMicRecording = (keepStream = false) => {
    if (vadTimerRef.current !== null) {
      window.clearInterval(vadTimerRef.current);
      vadTimerRef.current = null;
    }
    if (liveProcessorRef.current) {
      try {
        liveProcessorRef.current.onaudioprocess = null;
        liveProcessorRef.current.disconnect();
      } catch {
        // Ignore disconnect errors
      }
      liveProcessorRef.current = null;
    }
    if (micSrcRef.current) {
      try {
        micSrcRef.current.disconnect();
      } catch {
        // Ignore disconnect errors
      }
      micSrcRef.current = null;
    }
    if (micZeroGainRef.current) {
      try {
        micZeroGainRef.current.disconnect();
      } catch {
        // Ignore disconnect errors
      }
      micZeroGainRef.current = null;
    }
    micAnalyserRef.current = null;
    if (!keepStream && micStreamRef.current) {
      for (const track of micStreamRef.current.getTracks()) {
        track.stop();
      }
      micStreamRef.current = null;
    }
  };

  const stopPcmPlayback = () => {
    pcmStreamDoneRef.current = true;
    pendingPcmByteRef.current = null;
    nextPcmTimeRef.current = 0;
    for (const src of activePcmSourcesRef.current) {
      try {
        src.onended = null;
        src.stop();
        src.disconnect();
      } catch {
        // Ignore already stopped sources
      }
    }
    activePcmSourcesRef.current.clear();
  };

  const stopSpeaking = () => {
    voiceAbortRef.current?.abort();
    voiceAbortRef.current = null;
    ttsAbortRef.current?.abort();
    ttsAbortRef.current = null;
    stopPcmPlayback();
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.currentTime = 0;
    }
    if ("speechSynthesis" in window) {
      window.speechSynthesis.cancel();
    }
    setSpeaking(false);
  };

  const stopLiveSession = (keepStream = false) => {
    liveActiveRef.current = false;
    liveReadyRef.current = false;
    liveTurnActiveRef.current = false;
    liveTurnSubtitleRef.current = "";
    const ws = liveWsRef.current;
    liveWsRef.current = null;
    if (ws) {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        try {
          ws.close();
        } catch {
          // Ignore ws close errors
        }
      }
    }
    cleanupMicRecording(keepStream);
    stopPcmPlayback();
    setListening(false);
    setThinking(false);
    setSpeaking(false);
  };

  useEffect(() => {
    const cache = audioCacheRef.current;
    return () => {
      recognizerRef.current?.abort();
      if (
        mediaRecorderRef.current &&
        mediaRecorderRef.current.state !== "inactive"
      ) {
        try {
          mediaRecorderRef.current.stop();
        } catch {
          // Ignore stop errors
        }
      }
      stopLiveSession(false);
      voiceAbortRef.current?.abort();
      ttsAbortRef.current?.abort();
      if (audioRef.current) {
        audioRef.current.pause();
      }
      if (audioCtxRef.current) {
        void audioCtxRef.current.close();
      }
      if ("speechSynthesis" in window) {
        window.speechSynthesis.cancel();
      }
      for (const url of cache.values()) {
        URL.revokeObjectURL(url);
      }
      cache.clear();
    };
  }, []);

  const speakWithBrowserFallback = (cleaned: string) => {
    if (!("speechSynthesis" in window)) {
      setSpeaking(false);
      return;
    }
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(cleaned);
    utterance.lang = "en-US";
    utterance.rate = 0.9;

    const voices = window.speechSynthesis.getVoices();
    const preferredMaleNames = [
      "google uk english male",
      "daniel",
      "alex",
      "microsoft george",
      "microsoft ryan",
      "microsoft mark",
      "microsoft david",
    ];
    const male =
      voices.find((v) =>
        preferredMaleNames.some((name) => v.name.toLowerCase().includes(name))
      ) ||
      voices.find(
        (v) =>
          v.lang.toLowerCase().startsWith("en") &&
          v.name.toLowerCase().includes("male") &&
          !v.name.toLowerCase().includes("female")
      );
    if (male) {
      utterance.voice = male;
      utterance.pitch = 0.76;
    } else {
      utterance.pitch = 0.68;
    }

    utterance.onstart = () => setSpeaking(true);
    utterance.onend = () => setSpeaking(false);
    utterance.onerror = () => setSpeaking(false);

    window.speechSynthesis.speak(utterance);
  };

  const playBlobUrl = async (url: string, fallbackText: string) => {
    const audio = ensureAudioPipeline();
    audio.pause();
    audio.src = url;
    audio.onplay = () => setSpeaking(true);
    audio.onended = () => setSpeaking(false);
    audio.onerror = () => speakWithBrowserFallback(fallbackText);
    try {
      await audio.play();
    } catch {
      speakWithBrowserFallback(fallbackText);
    }
  };

  const speak = async (text: string) => {
    const cleaned = text.replace(/\*/g, "").trim();
    if (!cleaned) return;

    stopSpeaking();

    const preset = voicePresetRef.current;
    const cacheKey = `${preset}:${cleaned}`;
    const cachedUrl = audioCacheRef.current.get(cacheKey);
    if (cachedUrl) {
      await playBlobUrl(cachedUrl, cleaned);
      return;
    }

    const controller = new AbortController();
    ttsAbortRef.current = controller;

    try {
      const res = await fetch("/api/tts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: cleaned, voice: preset }),
        signal: controller.signal,
      });

      if (controller.signal.aborted) return;

      const rawTts = await res.text();
      let data: { audioBase64?: string; mimeType?: string } = {};
      try {
        data = JSON.parse(rawTts) as typeof data;
      } catch {
        speakWithBrowserFallback(cleaned);
        return;
      }

      if (!res.ok || !data.audioBase64 || controller.signal.aborted) {
        if (!controller.signal.aborted) {
          speakWithBrowserFallback(cleaned);
        }
        return;
      }

      const binary = atob(data.audioBase64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      const blob = new Blob([bytes], { type: data.mimeType || "audio/wav" });
      const blobUrl = URL.createObjectURL(blob);
      audioCacheRef.current.set(cacheKey, blobUrl);

      await playBlobUrl(blobUrl, cleaned);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        return;
      }
      speakWithBrowserFallback(cleaned);
    }
  };

  const applyAssistantActions = (actions: AssistantAction[]) => {
    for (const action of actions) {
      if (action.type === "add_task" && action.title) {
        const item: TaskItem = {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          title: action.title,
          due: action.due,
          done: false,
          createdAt: formatTime(new Date()),
        };
        setTasks((prev) => [item, ...prev]);
      } else if (action.type === "complete_task" && action.title) {
        const needle = action.title.toLowerCase();
        setTasks((prev) =>
          prev.map((t) =>
            t.title.toLowerCase().includes(needle) ? { ...t, done: true } : t
          )
        );
      } else if (action.type === "save_note" && action.content) {
        const note: NoteItem = {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          title: action.title || "Quick note",
          content: action.content,
          createdAt: formatTime(new Date()),
        };
        setNotes((prev) => [note, ...prev]);
      } else if (action.type === "start_timer" && action.minutes) {
        setTimerLabel(action.label || "Timer");
        setTimerSecondsLeft(Math.round(action.minutes * 60));
        setTimerRunning(true);
      }
    }
  };

  const ask = async (question: string, appendUserMsg = true) => {
    const trimmed = question.trim();
    if (!trimmed || thinking) return;

    setErrorNotice(null);
    setLastFailedPrompt(null);

    if (appendUserMsg) {
      historyRef.current = [
        ...historyRef.current,
        { fromUser: true, text: trimmed },
      ].slice(-12);
    }

    setThinking(true);

    const recent = historyRef.current;
    const firstUserIdx = recent.findIndex((m) => m.fromUser);
    const history = firstUserIdx >= 0 ? recent.slice(firstUserIdx) : recent;

    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          history,
          assistantState: {
            localTime: new Date().toLocaleString(),
            tasks: tasksRef.current.slice(0, 15),
            notes: notesRef.current.slice(0, 8),
          },
        }),
      });

      const rawChat = await res.text();
      let data: {
        reply?: string;
        error?: string;
        actions?: AssistantAction[];
      } = {};
      let parsedOk = true;
      try {
        data = JSON.parse(rawChat) as typeof data;
      } catch {
        parsedOk = false;
      }

      if (!res.ok || !parsedOk) {
        const errText =
          data.error ||
          (!parsedOk
            ? `Server is warming up (${res.status}). Press Retry.`
            : `Request failed (${res.status}).`);
        setThinking(false);
        setLastFailedPrompt(trimmed);
        setErrorNotice(errText);
        return;
      }

      if (Array.isArray(data.actions) && data.actions.length > 0) {
        applyAssistantActions(data.actions);
      }

      const reply = (data.reply ?? "").trim() || "Done.";
      historyRef.current = [
        ...historyRef.current,
        { fromUser: false, text: reply },
      ].slice(-12);

      setThinking(false);
      setLastReplyText(reply);
      setSubtitleText(reply);
      void speak(reply);
    } catch (err) {
      const msg =
        err instanceof Error ? `Network error: ${err.message}` : "Network error.";
      setThinking(false);
      setLastFailedPrompt(trimmed);
      setErrorNotice(msg);
    }
  };

  const playBase64Wav = async (
    audioBase64: string,
    fallbackText: string,
    mimeType = "audio/wav"
  ) => {
    try {
      const binary = atob(audioBase64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      const blob = new Blob([bytes], { type: mimeType });
      const blobUrl = URL.createObjectURL(blob);
      const preset = voicePresetRef.current;
      audioCacheRef.current.set(`${preset}:${fallbackText}`, blobUrl);
      await playBlobUrl(blobUrl, fallbackText);
    } catch {
      void speak(fallbackText);
    }
  };

  const enqueuePcmChunk = (pcmBase64: string): boolean => {
    ensureAudioPipeline();
    const ctx = audioCtxRef.current;
    if (!ctx) return false;
    if (ctx.state === "suspended") {
      void ctx.resume();
    }

    const { samples: floatSamples, nextPendingByte } = base64ToPcmFloat32(
      pcmBase64,
      pendingPcmByteRef.current
    );
    pendingPcmByteRef.current = nextPendingByte;
    if (floatSamples.length === 0) return false;

    const buffer = ctx.createBuffer(1, floatSamples.length, 24000);
    buffer.copyToChannel(
      floatSamples as unknown as Float32Array<ArrayBuffer>,
      0
    );

    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(eqInputRef.current ?? ctx.destination);

    const startAt = Math.max(ctx.currentTime + 0.015, nextPcmTimeRef.current);
    nextPcmTimeRef.current = startAt + buffer.duration;

    activePcmSourcesRef.current.add(src);
    setSpeaking(true);

    src.onended = () => {
      activePcmSourcesRef.current.delete(src);
      src.disconnect();
      if (pcmStreamDoneRef.current && activePcmSourcesRef.current.size === 0) {
        setSpeaking(false);
      }
    };

    src.start(startAt);
    return true;
  };

  const sendVoiceAudio = async (blob: Blob) => {
    if (blob.size < 250) {
      setErrorNotice("Didn't catch any audio. Press the pentagon and speak.");
      return;
    }

    stopSpeaking();
    setErrorNotice(null);
    setLastFailedPrompt(null);
    setHasFailedAudio(false);
    lastFailedAudioBlobRef.current = null;
    setThinking(true);

    const controller = new AbortController();
    voiceAbortRef.current = controller;

    const recent = historyRef.current;
    const firstUserIdx = recent.findIndex((m) => m.fromUser);
    const history = firstUserIdx >= 0 ? recent.slice(firstUserIdx) : recent;

    try {
      const audioBase64 = await blobToBase64(blob);
      const res = await fetch("/api/voice-stream", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          audioBase64,
          mimeType: blob.type || "audio/webm",
          voice: voicePresetRef.current,
          history,
          assistantState: {
            localTime: new Date().toLocaleString(),
            tasks: tasksRef.current.slice(0, 15),
            notes: notesRef.current.slice(0, 8),
          },
        }),
      });

      if (!res.ok || !res.body) {
        const rawErr = await res.text();
        let msg = `Voice error (${res.status}).`;
        try {
          const parsed = JSON.parse(rawErr) as { error?: string };
          if (parsed.error) msg = parsed.error;
        } catch {
          msg = `Server is warming up (${res.status}). Press Retry.`;
        }
        setThinking(false);
        lastFailedAudioBlobRef.current = blob;
        setHasFailedAudio(true);
        setErrorNotice(msg);
        return;
      }

      pcmStreamDoneRef.current = false;
      pendingPcmByteRef.current = null;
      nextPcmTimeRef.current = 0;

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let latestReply = "";
      let playedAnyAudio = false;

      const handleEvent = (line: string) => {
        const trimmedLine = line.trim();
        if (!trimmedLine) return;
        let evt: {
          type?: string;
          reply?: string;
          actions?: AssistantAction[];
          pcmBase64?: string;
          audioBase64?: string;
          error?: string;
        };
        try {
          evt = JSON.parse(trimmedLine) as typeof evt;
        } catch {
          return;
        }

        if (evt.type === "silence") {
          setThinking(false);
          pcmStreamDoneRef.current = true;
          setErrorNotice("Didn't catch any speech. Press the pentagon and speak.");
          return;
        }

        if (evt.type === "error") {
          setThinking(false);
          pcmStreamDoneRef.current = true;
          lastFailedAudioBlobRef.current = blob;
          setHasFailedAudio(true);
          setErrorNotice(evt.error || "Voice request failed.");
          return;
        }

        if (evt.type === "reply") {
          if (Array.isArray(evt.actions) && evt.actions.length > 0) {
            applyAssistantActions(evt.actions);
          }
          latestReply = (evt.reply ?? "").trim() || "Done.";
          historyRef.current = [
            ...historyRef.current,
            { fromUser: true, text: "(Voice request)" },
            { fromUser: false, text: latestReply },
          ].slice(-12);

          setThinking(false);
          setLastReplyText(latestReply);
          setSubtitleText(latestReply);
          return;
        }

        if (evt.type === "audio" && evt.pcmBase64) {
          if (enqueuePcmChunk(evt.pcmBase64)) {
            playedAnyAudio = true;
          }
          return;
        }

        if (evt.type === "audio_wav" && evt.audioBase64) {
          playedAnyAudio = true;
          void playBase64Wav(evt.audioBase64, latestReply || "Done.", "audio/wav");
          return;
        }

        if (evt.type === "tts_fallback" && latestReply && !playedAnyAudio) {
          playedAnyAudio = true;
          speakWithBrowserFallback(latestReply);
        }
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          handleEvent(line);
        }
      }
      if (buffer.trim()) {
        handleEvent(buffer);
      }

      pcmStreamDoneRef.current = true;
      setThinking(false);
      if (activePcmSourcesRef.current.size === 0 && !playedAnyAudio) {
        setSpeaking(false);
      }
    } catch (err) {
      pcmStreamDoneRef.current = true;
      setThinking(false);
      if (err instanceof DOMException && err.name === "AbortError") {
        return;
      }
      lastFailedAudioBlobRef.current = blob;
      setHasFailedAudio(true);
      setErrorNotice(
        err instanceof Error
          ? `Network error: ${err.message}`
          : "Voice request failed."
      );
    }
  };

  const startFallbackSpeechRecognition = () => {
    const SpeechRec =
      window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) {
      setErrorNotice("Microphone access is unavailable in this browser.");
      return;
    }

    try {
      recognizerRef.current?.abort();
    } catch {
      // Ignore abort errors
    }

    const rec = new SpeechRec();
    rec.lang = "en-US";
    rec.interimResults = false;
    rec.maxAlternatives = 1;

    rec.onstart = () => setListening(true);
    rec.onresult = (event) => {
      setListening(false);
      const transcript = event.results[0]?.[0]?.transcript?.trim() ?? "";
      if (transcript) {
        void ask(transcript);
      }
    };
    rec.onerror = (event) => {
      setListening(false);
      if (
        event?.error === "not-allowed" ||
        event?.error === "service-not-allowed"
      ) {
        setErrorNotice("Microphone permission is blocked or denied.");
      } else {
        setErrorNotice("Voice input failed. Please check microphone permissions.");
      }
    };
    rec.onend = () => setListening(false);

    recognizerRef.current = rec;
    setListening(true);
    try {
      rec.start();
    } catch {
      setListening(false);
      setErrorNotice("Could not start voice recognition.");
    }
  };

  const stopRecordingAndSend = (
    reason:
      | "silence_after_speech"
      | "no_speech_timeout"
      | "max_duration"
      | "manual" = "manual"
  ) => {
    vadStopReasonRef.current = reason;
    if (
      mediaRecorderRef.current &&
      mediaRecorderRef.current.state !== "inactive"
    ) {
      try {
        mediaRecorderRef.current.stop();
      } catch {
        setListening(false);
        cleanupMicRecording();
      }
      return;
    }
    if (recognizerRef.current) {
      recognizerRef.current.stop();
      setListening(false);
    }
  };

  const startMediaRecorderListening = async (existingStream?: MediaStream) => {
    if (typeof MediaRecorder === "undefined") {
      startFallbackSpeechRecognition();
      return;
    }

    try {
      const stream =
        existingStream ??
        (await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        }));
      micStreamRef.current = stream;

      try {
        const Ctx = window.AudioContext;
        if (Ctx) {
          const ctx = audioCtxRef.current ?? new Ctx();
          audioCtxRef.current = ctx;
          if (ctx.state === "suspended") {
            await ctx.resume();
          }
          const micSrc = ctx.createMediaStreamSource(stream);
          const micAnalyser = ctx.createAnalyser();
          micAnalyser.fftSize = 256;
          micAnalyser.smoothingTimeConstant = 0.65;
          const zeroGain = ctx.createGain();
          zeroGain.gain.value = 0;

          micSrc.connect(micAnalyser);
          micAnalyser.connect(zeroGain);
          zeroGain.connect(ctx.destination);

          micSrcRef.current = micSrc;
          micZeroGainRef.current = zeroGain;
          micAnalyserRef.current = micAnalyser;
        }
      } catch {
        // Continue recording even if AnalyserNode setup fails
      }

      const preferredTypes = [
        "audio/webm;codecs=opus",
        "audio/webm",
        "audio/mp4",
        "audio/ogg;codecs=opus",
      ];
      const chosenType = preferredTypes.find((t) =>
        MediaRecorder.isTypeSupported(t)
      );
      const recorder = chosenType
        ? new MediaRecorder(stream, { mimeType: chosenType })
        : new MediaRecorder(stream);

      vadStopReasonRef.current = null;
      recordedChunksRef.current = [];
      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) {
          recordedChunksRef.current.push(e.data);
        }
      };

      recorder.onstop = () => {
        setListening(false);
        const stopReason = vadStopReasonRef.current;
        const chunks = recordedChunksRef.current;
        const mimeType = recorder.mimeType || chosenType || "audio/webm";
        cleanupMicRecording();
        mediaRecorderRef.current = null;

        if (stopReason === "no_speech_timeout") {
          setErrorNotice("Didn't hear any speech. Press the pentagon to talk.");
          return;
        }
        if (chunks.length > 0) {
          const blob = new Blob(chunks, { type: mimeType });
          void sendVoiceAudio(blob);
        }
      };

      mediaRecorderRef.current = recorder;
      recorder.start(100);
      setListening(true);

      const vad = createVadTracker(performance.now(), {
        minRecordMs: 450,
        silenceHoldMs: 580,
        noSpeechTimeoutMs: 5000,
        maxDurationMs: 12000,
      });
      const timeDomainBuf = new Uint8Array(new ArrayBuffer(256));

      vadTimerRef.current = window.setInterval(() => {
        const analyser = micAnalyserRef.current;
        if (!analyser) return;
        analyser.getByteTimeDomainData(timeDomainBuf);
        const decision = vad.update(timeDomainBuf, performance.now());
        if (decision.shouldStop && decision.reason) {
          stopRecordingAndSend(decision.reason);
        }
      }, 50);
    } catch (err) {
      cleanupMicRecording();
      setListening(false);
      const msg = err instanceof Error ? err.message : "";
      if (
        msg.toLowerCase().includes("permission") ||
        msg.toLowerCase().includes("denied") ||
        msg.toLowerCase().includes("notallowed")
      ) {
        setErrorNotice(
          "Microphone permission is blocked. Allow microphone access in browser settings."
        );
      } else {
        startFallbackSpeechRecognition();
      }
    }
  };

  const startLiveVoiceSession = async () => {
    ensureAudioPipeline();
    setErrorNotice(null);
    setHasFailedAudio(false);
    lastFailedAudioBlobRef.current = null;
    stopSpeaking();

    if (!navigator.mediaDevices?.getUserMedia) {
      startFallbackSpeechRecognition();
      return;
    }

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      micStreamRef.current = stream;
    } catch (err) {
      cleanupMicRecording();
      setListening(false);
      const msg = err instanceof Error ? err.message : "";
      if (
        msg.toLowerCase().includes("permission") ||
        msg.toLowerCase().includes("denied") ||
        msg.toLowerCase().includes("notallowed")
      ) {
        setErrorNotice(
          "Microphone permission is blocked. Allow microphone access in browser settings."
        );
      } else {
        startFallbackSpeechRecognition();
      }
      return;
    }

    if (typeof WebSocket === "undefined" || !window.AudioContext) {
      void startMediaRecorderListening(stream);
      return;
    }

    try {
      const ctx = audioCtxRef.current ?? new window.AudioContext();
      audioCtxRef.current = ctx;
      if (ctx.state === "suspended") {
        await ctx.resume();
      }

      const micSrc = ctx.createMediaStreamSource(stream);
      const micAnalyser = ctx.createAnalyser();
      micAnalyser.fftSize = 256;
      micAnalyser.smoothingTimeConstant = 0.65;
      const processor = ctx.createScriptProcessor(2048, 1, 1);
      const zeroGain = ctx.createGain();
      zeroGain.gain.value = 0;

      micSrc.connect(micAnalyser);
      micAnalyser.connect(processor);
      processor.connect(zeroGain);
      zeroGain.connect(ctx.destination);

      micSrcRef.current = micSrc;
      micAnalyserRef.current = micAnalyser;
      liveProcessorRef.current = processor;
      micZeroGainRef.current = zeroGain;

      const wsProtocol =
        window.location.protocol === "https:" ? "wss:" : "ws:";
      const ws = new WebSocket(`${wsProtocol}//${window.location.host}/api/live`);
      liveWsRef.current = ws;
      liveActiveRef.current = true;
      liveReadyRef.current = false;
      liveTurnActiveRef.current = false;
      liveTurnSubtitleRef.current = "";
      setListening(true);

      let receivedTurnAudio = false;
      let fellBack = false;
      const fallbackToRecorder = () => {
        if (fellBack || !liveActiveRef.current) return;
        fellBack = true;
        stopLiveSession(true);
        void startMediaRecorderListening(stream);
      };

      processor.onaudioprocess = (event) => {
        if (
          !liveActiveRef.current ||
          !liveWsRef.current ||
          liveWsRef.current.readyState !== WebSocket.OPEN
        ) {
          return;
        }
        const channel = event.inputBuffer.getChannelData(0);
        const pcm16 = downsampleFloat32ToInt16(channel, ctx.sampleRate, 16000);
        if (pcm16.length > 0) {
          const b64 = int16ToBase64(pcm16);
          liveWsRef.current.send(JSON.stringify({ type: "audio", data: b64 }));
        }
      };

      ws.onopen = () => {
        if (!liveActiveRef.current) return;
        ws.send(
          JSON.stringify({
            type: "start",
            voice: voicePresetRef.current,
            assistantState: {
              localTime: new Date().toLocaleString(),
              tasks: tasksRef.current.slice(0, 15),
              notes: notesRef.current.slice(0, 8),
            },
          })
        );
      };

      ws.onmessage = (event) => {
        if (!liveActiveRef.current) return;
        let msg: {
          type?: string;
          data?: string;
          text?: string;
          actions?: AssistantAction[];
          error?: string;
        };
        try {
          msg = JSON.parse(String(event.data)) as typeof msg;
        } catch {
          return;
        }

        if (msg.type === "ready") {
          liveReadyRef.current = true;
          return;
        }

        if (msg.type === "error") {
          if (!receivedTurnAudio && !liveReadyRef.current) {
            fallbackToRecorder();
            return;
          }
          setErrorNotice(msg.error || "Live voice connection error.");
          stopLiveSession(false);
          return;
        }

        if (msg.type === "actions" && Array.isArray(msg.actions)) {
          applyAssistantActions(msg.actions);
          return;
        }

        const beginLiveTurn = () => {
          if (!liveTurnActiveRef.current) {
            liveTurnActiveRef.current = true;
            liveTurnSubtitleRef.current = "";
            pcmStreamDoneRef.current = false;
            pendingPcmByteRef.current = null;
            if (activePcmSourcesRef.current.size === 0) {
              nextPcmTimeRef.current = 0;
            }
          }
        };

        if (msg.type === "subtitle_delta" && msg.text) {
          beginLiveTurn();
          liveTurnSubtitleRef.current += msg.text;
          const cleaned = liveTurnSubtitleRef.current.trim();
          if (cleaned) {
            setLastReplyText(cleaned);
            setSubtitleText(cleaned);
          }
          return;
        }

        if (msg.type === "audio" && msg.data) {
          receivedTurnAudio = true;
          beginLiveTurn();
          enqueuePcmChunk(msg.data);
          return;
        }

        if (msg.type === "interrupted") {
          stopPcmPlayback();
          liveTurnActiveRef.current = false;
          setSpeaking(false);
          return;
        }

        if (msg.type === "turn_complete") {
          pcmStreamDoneRef.current = true;
          liveTurnActiveRef.current = false;
          if (activePcmSourcesRef.current.size === 0) {
            setSpeaking(false);
          }
          const finalText = liveTurnSubtitleRef.current.trim();
          if (finalText) {
            historyRef.current = [
              ...historyRef.current,
              { fromUser: true, text: "(Voice request)" },
              { fromUser: false, text: finalText },
            ].slice(-12);
          }
          return;
        }

        if (msg.type === "session_closed") {
          stopLiveSession(false);
        }
      };

      ws.onerror = () => {
        if (!receivedTurnAudio && !liveReadyRef.current) {
          fallbackToRecorder();
        } else {
          setErrorNotice("Live voice connection dropped.");
          stopLiveSession(false);
        }
      };

      ws.onclose = () => {
        if (fellBack) return;
        if (!receivedTurnAudio && !liveReadyRef.current && liveActiveRef.current) {
          fallbackToRecorder();
        } else if (liveActiveRef.current) {
          stopLiveSession(false);
        }
      };
    } catch {
      void startMediaRecorderListening(stream);
    }
  };

  const handlePentagonPress = () => {
    ensureAudioPipeline();
    if (activePanel !== null) {
      setActivePanel(null);
      return;
    }
    if (liveActiveRef.current) {
      stopLiveSession(false);
      return;
    }
    if (speaking) {
      stopSpeaking();
    } else if (listening) {
      stopRecordingAndSend();
    } else if (!thinking) {
      void startLiveVoiceSession();
    }
  };

  const handleAddTask = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTaskTitle.trim()) return;
    const item: TaskItem = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      title: newTaskTitle.trim(),
      due: newTaskDue.trim() || undefined,
      done: false,
      createdAt: formatTime(new Date()),
    };
    setTasks((prev) => [item, ...prev]);
    setNewTaskTitle("");
    setNewTaskDue("");
  };

  const handleAddNote = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newNoteContent.trim()) return;
    const item: NoteItem = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      title: newNoteTitle.trim() || "Personal note",
      content: newNoteContent.trim(),
      createdAt: formatTime(new Date()),
    };
    setNotes((prev) => [item, ...prev]);
    setNewNoteTitle("");
    setNewNoteContent("");
  };

  const activeTaskCount = tasks.filter((t) => !t.done).length;
  const visibleTasks = tasks.filter((t) =>
    taskFilter === "active" ? !t.done : taskFilter === "done" ? t.done : true
  );

  const togglePanel = (tab: Exclude<PanelTab, null>) => {
    setActivePanel((prev) => (prev === tab ? null : tab));
  };

  return (
    <div className="relative flex h-dvh w-full flex-col overflow-hidden bg-[#030407] text-zinc-100 select-none">
      {/* Fit-on-Screen 4D Point-to-Point Pentagon Wallpaper */}
      <PentagonWallpaper
        listening={listening}
        thinking={thinking}
        speaking={speaking}
        ttsAnalyserRef={ttsAnalyserRef}
        micAnalyserRef={micAnalyserRef}
        onPress={handlePentagonPress}
      />

      {/* Top Navigation & Controls */}
      <header className="relative z-20 flex h-14 shrink-0 items-center justify-between gap-4 border-b border-white/[0.08] bg-[#04060A]/65 px-4 backdrop-blur-md lg:px-8">
        <span className="font-display text-xl font-bold tracking-tight text-white whitespace-nowrap shrink-0">
          MAX
        </span>

        {/* Tasks, Notes, Timer, and CC */}
        <nav className="flex items-center gap-1 rounded-lg border border-white/[0.1] bg-black/50 p-1">
          <button
            type="button"
            onClick={() => togglePanel("tasks")}
            className={`min-h-[34px] cursor-pointer rounded-md px-3 py-1 text-xs font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-white ${
              activePanel === "tasks"
                ? "bg-white text-black"
                : "text-zinc-300 hover:text-white"
            }`}
          >
            {activeTaskCount > 0 ? `Tasks (${activeTaskCount})` : "Tasks"}
          </button>

          <button
            type="button"
            onClick={() => togglePanel("notes")}
            className={`min-h-[34px] cursor-pointer rounded-md px-3 py-1 text-xs font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-white ${
              activePanel === "notes"
                ? "bg-white text-black"
                : "text-zinc-300 hover:text-white"
            }`}
          >
            Notes
          </button>

          <button
            type="button"
            onClick={() => togglePanel("timer")}
            className={`min-h-[34px] cursor-pointer rounded-md px-3 py-1 text-xs font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-white ${
              activePanel === "timer"
                ? "bg-white text-black"
                : "text-zinc-300 hover:text-white"
            }`}
          >
            {timerRunning ? `Timer ${formatCountdown(timerSecondsLeft)}` : "Timer"}
          </button>

          <button
            type="button"
            onClick={() => setCcEnabled((prev) => !prev)}
            aria-pressed={ccEnabled}
            title={ccEnabled ? "Disable subtitles" : "Enable subtitles"}
            className={`min-h-[34px] cursor-pointer rounded-md px-3 py-1 text-xs font-semibold tracking-wide transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-white ${
              ccEnabled
                ? "bg-white text-black"
                : "text-zinc-300 hover:text-white"
            }`}
          >
            CC
          </button>
        </nav>

        <div className="hidden w-12 sm:block shrink-0" aria-hidden="true" />
      </header>

      {/* Active Assistant Drawer Overlay (Tasks / Notes / Timer) */}
      {activePanel !== null && (
        <div className="relative z-20 mx-auto flex min-h-0 w-full max-w-2xl flex-1 items-center justify-center p-4 pointer-events-none">
          <div className="pointer-events-auto flex max-h-[80dvh] w-full flex-col overflow-hidden rounded-2xl border border-white/[0.14] bg-[#06080E]/90 shadow-2xl backdrop-blur-xl">
            <div className="flex items-center justify-between border-b border-white/[0.09] px-5 py-3.5">
              <h2 className="font-display text-base font-semibold text-white">
                {activePanel === "tasks"
                  ? "Tasks & Reminders"
                  : activePanel === "notes"
                    ? "Personal Notes"
                    : "Focus Timer"}
              </h2>
              <button
                type="button"
                onClick={() => setActivePanel(null)}
                className="min-h-[36px] cursor-pointer rounded-lg border border-white/[0.12] px-3 py-1 text-xs font-medium text-zinc-300 transition-colors hover:bg-white/[0.1] hover:text-white whitespace-nowrap shrink-0"
              >
                Close
              </button>
            </div>

            <div className="max-scrollbar flex-1 overflow-y-auto p-5">
              {activePanel === "tasks" && (
                <div>
                  <div className="flex flex-wrap items-center justify-between gap-3 pb-4">
                    <p className="text-xs text-zinc-400">
                      {activeTaskCount} active · {tasks.length} total
                    </p>
                    <div className="flex items-center gap-1 rounded-lg border border-white/[0.08] bg-white/[0.03] p-1">
                      {(["all", "active", "done"] as const).map((f) => (
                        <button
                          key={f}
                          type="button"
                          onClick={() => setTaskFilter(f)}
                          className={`min-h-[32px] cursor-pointer rounded-md px-3 py-1 text-xs font-medium capitalize transition-colors whitespace-nowrap shrink-0 ${
                            taskFilter === f
                              ? "bg-white text-black"
                              : "text-zinc-400 hover:text-white"
                          }`}
                        >
                          {f}
                        </button>
                      ))}
                    </div>
                  </div>

                  <form
                    onSubmit={handleAddTask}
                    className="flex flex-col gap-2 sm:flex-row"
                  >
                    <input
                      type="text"
                      value={newTaskTitle}
                      onChange={(e) => setNewTaskTitle(e.target.value)}
                      placeholder="Add a task or reminder..."
                      className="min-h-[44px] flex-1 rounded-xl border border-white/[0.12] bg-black/60 px-3.5 text-sm text-white placeholder-zinc-500 outline-none focus:border-white/50"
                    />
                    <input
                      type="text"
                      value={newTaskDue}
                      onChange={(e) => setNewTaskDue(e.target.value)}
                      placeholder="Due (optional)"
                      className="min-h-[44px] rounded-xl border border-white/[0.12] bg-black/60 px-3.5 text-sm text-white placeholder-zinc-500 outline-none focus:border-white/50 sm:w-36"
                    />
                    <button
                      type="submit"
                      disabled={!newTaskTitle.trim()}
                      className="min-h-[44px] cursor-pointer rounded-xl bg-white px-5 py-2 text-sm font-semibold text-black transition-colors hover:bg-zinc-200 disabled:cursor-not-allowed disabled:opacity-35 whitespace-nowrap shrink-0"
                    >
                      Add
                    </button>
                  </form>

                  {visibleTasks.length === 0 ? (
                    <p className="mt-8 text-center text-sm text-zinc-400">
                      No tasks yet. Add one above or ask MAX by voice.
                    </p>
                  ) : (
                    <ul className="mt-4 divide-y divide-white/[0.08] border-y border-white/[0.08]">
                      {visibleTasks.map((task) => (
                        <li
                          key={task.id}
                          className="flex min-h-[54px] items-center justify-between gap-3 py-2.5"
                        >
                          <button
                            type="button"
                            onClick={() =>
                              setTasks((prev) =>
                                prev.map((t) =>
                                  t.id === task.id
                                    ? { ...t, done: !t.done }
                                    : t
                                )
                              )
                            }
                            className="flex min-h-[44px] flex-1 cursor-pointer items-center gap-3 text-left"
                          >
                            <span
                              className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-md border text-xs ${
                                task.done
                                  ? "border-white bg-white text-black"
                                  : "border-white/35 text-transparent"
                              }`}
                            >
                              ✓
                            </span>
                            <div className="min-w-0">
                              <p
                                className={`text-sm font-medium ${
                                  task.done
                                    ? "text-zinc-500 line-through"
                                    : "text-white"
                                }`}
                              >
                                {task.title}
                              </p>
                              <p className="mt-0.5 text-xs text-zinc-500 tabular-nums">
                                {task.due ? `${task.due} · ` : ""}
                                Added {task.createdAt}
                              </p>
                            </div>
                          </button>

                          <button
                            type="button"
                            onClick={() =>
                              setTasks((prev) =>
                                prev.filter((t) => t.id !== task.id)
                              )
                            }
                            className="min-h-[40px] cursor-pointer rounded-lg px-3 py-1.5 text-xs text-zinc-400 transition-colors hover:bg-white/[0.08] hover:text-white whitespace-nowrap shrink-0"
                          >
                            Delete
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              {activePanel === "notes" && (
                <div>
                  <form onSubmit={handleAddNote} className="space-y-2.5">
                    <input
                      type="text"
                      value={newNoteTitle}
                      onChange={(e) => setNewNoteTitle(e.target.value)}
                      placeholder="Note title (optional)"
                      className="min-h-[44px] w-full rounded-xl border border-white/[0.12] bg-black/60 px-3.5 text-sm text-white placeholder-zinc-500 outline-none focus:border-white/50"
                    />
                    <textarea
                      value={newNoteContent}
                      onChange={(e) => setNewNoteContent(e.target.value)}
                      rows={3}
                      placeholder="Write a quick note..."
                      className="w-full rounded-xl border border-white/[0.12] bg-black/60 px-3.5 py-2.5 text-sm text-white placeholder-zinc-500 outline-none focus:border-white/50"
                    />
                    <div className="flex justify-end">
                      <button
                        type="submit"
                        disabled={!newNoteContent.trim()}
                        className="min-h-[44px] cursor-pointer rounded-xl bg-white px-5 py-2 text-sm font-semibold text-black transition-colors hover:bg-zinc-200 disabled:cursor-not-allowed disabled:opacity-35 whitespace-nowrap shrink-0"
                      >
                        Save note
                      </button>
                    </div>
                  </form>

                  {notes.length === 0 ? (
                    <p className="mt-8 text-center text-sm text-zinc-400">
                      No notes saved yet. Say &ldquo;Take a note...&rdquo; by
                      voice or write one above.
                    </p>
                  ) : (
                    <div className="mt-5 space-y-3">
                      {notes.map((note) => (
                        <article
                          key={note.id}
                          className="rounded-xl border border-white/[0.1] bg-black/50 p-4"
                        >
                          <div className="flex items-start justify-between gap-4">
                            <div>
                              <h3 className="font-display text-sm font-semibold text-white">
                                {note.title}
                              </h3>
                              <p className="mt-0.5 font-mono text-[11px] text-zinc-500 tabular-nums">
                                {note.createdAt}
                              </p>
                            </div>
                            <button
                              type="button"
                              onClick={() =>
                                setNotes((prev) =>
                                  prev.filter((n) => n.id !== note.id)
                                )
                              }
                              className="min-h-[36px] cursor-pointer rounded-lg px-2.5 py-1 text-xs text-zinc-400 transition-colors hover:bg-white/[0.08] hover:text-white whitespace-nowrap shrink-0"
                            >
                              Delete
                            </button>
                          </div>
                          <p className="mt-2 whitespace-pre-wrap text-sm leading-relaxed text-zinc-300">
                            {note.content}
                          </p>
                        </article>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {activePanel === "timer" && (
                <div className="py-2 text-center">
                  <p className="text-xs font-medium text-zinc-400">
                    {timerLabel}
                  </p>
                  <p className="mt-2 font-mono text-5xl font-medium tracking-tight text-white tabular-nums">
                    {formatCountdown(timerSecondsLeft)}
                  </p>

                  <div className="mt-5 flex flex-wrap justify-center gap-2">
                    {[1, 5, 15, 25].map((mins) => (
                      <button
                        key={mins}
                        type="button"
                        onClick={() => {
                          setTimerRunning(false);
                          setTimerLabel(`${mins} min session`);
                          setTimerSecondsLeft(mins * 60);
                        }}
                        className="min-h-[40px] cursor-pointer rounded-xl border border-white/[0.14] bg-white/[0.04] px-4 py-2 text-xs font-medium text-zinc-200 transition-colors hover:bg-white/[0.12] hover:text-white whitespace-nowrap shrink-0"
                      >
                        {mins} min
                      </button>
                    ))}
                  </div>

                  <div className="mt-5 flex items-center justify-center gap-3">
                    <button
                      type="button"
                      onClick={() => {
                        ensureAudioPipeline();
                        if (timerSecondsLeft === 0) {
                          setTimerSecondsLeft(300);
                        }
                        setTimerRunning((r) => !r);
                      }}
                      className="min-h-[44px] min-w-[110px] cursor-pointer rounded-xl bg-white px-6 py-2 text-sm font-semibold text-black transition-colors hover:bg-zinc-200 whitespace-nowrap shrink-0"
                    >
                      {timerRunning ? "Pause" : "Start"}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setTimerRunning(false);
                        setTimerSecondsLeft(300);
                        setTimerLabel("Focus");
                      }}
                      className="min-h-[44px] cursor-pointer rounded-xl border border-white/[0.14] bg-white/[0.04] px-5 py-2 text-sm font-medium text-white transition-colors hover:bg-white/[0.12] whitespace-nowrap shrink-0"
                    >
                      Reset
                    </button>
                  </div>

                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      const mins = Math.max(
                        1,
                        Math.min(180, Number(customMinutes) || 10)
                      );
                      setTimerRunning(true);
                      setTimerLabel("Custom timer");
                      setTimerSecondsLeft(mins * 60);
                    }}
                    className="mt-6 flex items-center justify-center gap-2 border-t border-white/[0.09] pt-5"
                  >
                    <input
                      type="number"
                      min={1}
                      max={180}
                      value={customMinutes}
                      onChange={(e) => setCustomMinutes(e.target.value)}
                      aria-label="Custom minutes"
                      className="min-h-[44px] w-24 rounded-xl border border-white/[0.14] bg-black/60 px-3 text-center font-mono text-sm text-white tabular-nums outline-none focus:border-white/50"
                    />
                    <button
                      type="submit"
                      className="min-h-[44px] cursor-pointer rounded-xl border border-white/[0.14] bg-white/[0.05] px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-white/[0.12] whitespace-nowrap shrink-0"
                    >
                      Set minutes
                    </button>
                  </form>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Bottom HUD: Error Notice & CC Subtitles */}
      {activePanel === null && (
        <div className="pointer-events-none fixed inset-x-0 bottom-6 z-10 flex flex-col items-center gap-3 px-4">
          {errorNotice && (
            <div className="pointer-events-auto flex max-w-lg items-center gap-3 rounded-xl border border-rose-400/35 bg-rose-950/75 px-4 py-2.5 text-xs text-rose-100 backdrop-blur-md">
              <span>{errorNotice}</span>
              {(lastFailedPrompt || hasFailedAudio) && (
                <button
                  type="button"
                  onClick={() => {
                    ensureAudioPipeline();
                    if (lastFailedAudioBlobRef.current) {
                      void sendVoiceAudio(lastFailedAudioBlobRef.current);
                    } else if (lastFailedPrompt) {
                      void ask(lastFailedPrompt, false);
                    }
                  }}
                  className="min-h-[32px] cursor-pointer rounded-lg border border-rose-300/35 bg-rose-500/20 px-2.5 py-1 font-medium text-white transition-colors hover:bg-rose-500/35 whitespace-nowrap shrink-0"
                >
                  Retry
                </button>
              )}
            </div>
          )}

          {ccEnabled && subtitleText && (
            <div
              aria-live="polite"
              className="pointer-events-auto max-w-2xl rounded-2xl border border-white/[0.14] bg-black/75 px-5 py-3.5 text-center backdrop-blur-md select-text"
            >
              <p className="text-base leading-relaxed font-medium text-white sm:text-lg">
                {subtitleText}
              </p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
