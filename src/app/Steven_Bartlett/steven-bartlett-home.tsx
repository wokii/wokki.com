"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
} from "react";

const MAX_RECORD_MS = 8 * 60 * 1000;
const SPEAK_ON = 0.034;
const SPEAK_OFF = 0.02;
const SILENCE_HOLD_MS = 660;
const FRAME_W = 760;
const FRAME_H = 550;
const SPRITE_COLS = 8;
const IDLE_FRAME = 0;
const TALK_START_FRAME = 2;
const TALK_END_FRAME = 53;
const TALK_FRAME_MS = 70;
const LETTER_DRIFT_X = -30;
const LETTER_DRIFT_Y = -10;
const LETTER_POP_X = 70;
const PIXEL = 10;
const LETTER_COLORS = new Set([
  "36,26,40",
  "84,190,255",
  "120,214,120",
  "190,140,255",
  "255,112,92",
  "255,196,61",
]);

type LetterPixel = { x: number; y: number; r: number; g: number; b: number };
type LetterBlob = {
  pixels: LetterPixel[];
  dx: number;
  dy: number;
  popping: number;
  popX: number;
  popY: number;
  color: [number, number, number];
};

type Status = "idle" | "recording" | "ready" | "sending" | "sent" | "error";

function pickMimeType() {
  const types = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/mp4",
    "audio/ogg;codecs=opus",
  ];
  return types.find((type) => MediaRecorder.isTypeSupported(type)) ?? "";
}

function extensionFor(mime: string) {
  if (mime.includes("mp4")) return "m4a";
  if (mime.includes("ogg")) return "ogg";
  return "webm";
}

function formatTime(ms: number) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${seconds.toString().padStart(2, "0")}`;
}

function rmsFromTimeDomain(data: Uint8Array) {
  let sum = 0;
  for (let i = 0; i < data.length; i += 1) {
    const centered = (data[i] - 128) / 128;
    sum += centered * centered;
  }
  return Math.sqrt(sum / data.length);
}

function StevenAvatar({
  speakingRef,
  recording,
}: {
  speakingRef: { current: boolean };
  recording: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const spriteRef = useRef<HTMLImageElement | null>(null);
  const idleRef = useRef<HTMLImageElement | null>(null);
  const recordingRef = useRef(recording);
  recordingRef.current = recording;

  useEffect(() => {
    const idle = new Image();
    idle.src = "/steven-bartlett/idle.png";
    idle.onload = () => {
      idleRef.current = idle;
    };
    const sprite = new Image();
    sprite.src = "/steven-bartlett/talking-sprite.png";
    sprite.onload = () => {
      spriteRef.current = sprite;
    };
    return () => {
      idle.onload = null;
      sprite.onload = null;
    };
  }, []);

  useEffect(() => {
    let raf = 0;
    let frame = IDLE_FRAME;
    let lastAdvance = 0;
    let mode: "idle" | "talk" | "outro" = "idle";
    let blobs: LetterBlob[] = [];
    const scratch = document.createElement("canvas");
    scratch.width = FRAME_W;
    scratch.height = FRAME_H;
    const scratchCtx = scratch.getContext("2d", { willReadFrequently: true });

    const drawSprite = (ctx: CanvasRenderingContext2D, index: number) => {
      const sprite = spriteRef.current;
      if (sprite) {
        const col = index % SPRITE_COLS;
        const row = Math.floor(index / SPRITE_COLS);
        ctx.drawImage(
          sprite,
          col * FRAME_W,
          row * FRAME_H,
          FRAME_W,
          FRAME_H,
          0,
          0,
          FRAME_W,
          FRAME_H,
        );
        return true;
      }
      if (idleRef.current) {
        ctx.drawImage(idleRef.current, 0, 0, FRAME_W, FRAME_H);
        return true;
      }
      return false;
    };

    const draw = (index: number, drifting: LetterBlob[] = []) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.imageSmoothingEnabled = false;
      ctx.clearRect(0, 0, FRAME_W, FRAME_H);
      if (!drawSprite(ctx, index)) return;
      for (const blob of drifting) {
        const size = blob.popping > 0 ? PIXEL : 1;
        for (const pixel of blob.pixels) {
          const x = pixel.x + blob.dx;
          const y = pixel.y + blob.dy;
          if (x < -size || y < -size || x >= FRAME_W || y >= FRAME_H) continue;
          ctx.fillStyle = `rgb(${pixel.r} ${pixel.g} ${pixel.b})`;
          ctx.fillRect(x, y, size, size);
        }
      }
      canvas.dataset.frame = String(index);
      canvas.dataset.mode = drifting.length > 0 ? "outro" : mode;
      canvas.dataset.letters = String(drifting.length);
    };

    const captureLetters = (index: number) => {
      const sprite = spriteRef.current;
      if (!sprite || !scratchCtx) return [];
      scratchCtx.clearRect(0, 0, FRAME_W, FRAME_H);
      const col = index % SPRITE_COLS;
      const row = Math.floor(index / SPRITE_COLS);
      scratchCtx.drawImage(
        sprite,
        col * FRAME_W,
        row * FRAME_H,
        FRAME_W,
        FRAME_H,
        0,
        0,
        FRAME_W,
        FRAME_H,
      );
      const { data } = scratchCtx.getImageData(0, 0, FRAME_W, FRAME_H);
      const seen = new Uint8Array(FRAME_W * FRAME_H);
      const nextBlobs: LetterBlob[] = [];

      const isLetter = (x: number, y: number) => {
        const i = (y * FRAME_W + x) * 4;
        if (data[i + 3] < 20) return false;
        return LETTER_COLORS.has(`${data[i]},${data[i + 1]},${data[i + 2]}`);
      };

      for (let y = 0; y < FRAME_H; y += 1) {
        for (let x = 0; x < FRAME_W; x += 1) {
          const start = y * FRAME_W + x;
          if (seen[start] || !isLetter(x, y)) continue;
          const pixels: LetterPixel[] = [];
          const stack = [start];
          seen[start] = 1;
          const colorCount = new Map<string, number>();
          while (stack.length > 0) {
            const current = stack.pop() as number;
            const cx = current % FRAME_W;
            const cy = Math.floor(current / FRAME_W);
            const i = current * 4;
            pixels.push({
              x: cx,
              y: cy,
              r: data[i],
              g: data[i + 1],
              b: data[i + 2],
            });
            const key = `${data[i]},${data[i + 1]},${data[i + 2]}`;
            if (key !== "36,26,40") {
              colorCount.set(key, (colorCount.get(key) ?? 0) + 1);
            }
            const neighbors = [
              current - 1,
              current + 1,
              current - FRAME_W,
              current + FRAME_W,
            ];
            for (const next of neighbors) {
              if (next < 0 || next >= FRAME_W * FRAME_H || seen[next]) continue;
              const nx = next % FRAME_W;
              const ny = Math.floor(next / FRAME_W);
              if (Math.abs(nx - cx) + Math.abs(ny - cy) !== 1) continue;
              if (!isLetter(nx, ny)) continue;
              seen[next] = 1;
              stack.push(next);
            }
          }
          let color: [number, number, number] = [255, 196, 61];
          let best = 0;
          for (const [key, count] of colorCount) {
            if (count > best) {
              best = count;
              const [r, g, b] = key.split(",").map(Number);
              color = [r, g, b];
            }
          }
          nextBlobs.push({
            pixels,
            dx: 0,
            dy: 0,
            popping: 0,
            popX: 0,
            popY: 0,
            color,
          });
        }
      }
      return nextBlobs;
    };

    const popPixels = (blob: LetterBlob, stage: number) => {
      const cx = blob.popX;
      const cy = blob.popY;
      const [r, g, b] = blob.color;
      const spread = stage === 0 ? 20 : stage === 1 ? 30 : 40;
      const offsets =
        stage === 0
          ? [
              [0, 0],
              [-spread, -10],
              [spread, -20],
              [-10, spread],
              [20, 10],
            ]
          : stage === 1
            ? [
                [-spread, -20],
                [spread, -10],
                [-20, spread],
                [spread, 20],
                [0, -spread],
              ]
            : [
                [-spread, -10],
                [10, -spread],
                [-10, spread],
                [spread, 20],
              ];
      return offsets.map(([ox, oy]) => ({
        x: Math.max(0, Math.min(FRAME_W - PIXEL, cx + ox)),
        y: Math.max(0, Math.min(FRAME_H - PIXEL, cy + oy)),
        r,
        g,
        b,
      }));
    };

    const startPop = (blob: LetterBlob) => {
      const xs = blob.pixels.map((pixel) => pixel.x + blob.dx);
      const ys = blob.pixels.map((pixel) => pixel.y + blob.dy);
      blob.popX =
        Math.round((Math.min(...xs) + Math.max(...xs)) / 2 / PIXEL) * PIXEL;
      blob.popY =
        Math.round((Math.min(...ys) + Math.max(...ys)) / 2 / PIXEL) * PIXEL;
      blob.pixels = popPixels(blob, 0);
      blob.dx = 0;
      blob.dy = 0;
      blob.popping = 3;
    };

    const tick = (now: number) => {
      const speaking = recordingRef.current && speakingRef.current;
      if (speaking) {
        blobs = [];
        if (mode !== "talk") {
          frame = TALK_START_FRAME;
          lastAdvance = now;
          mode = "talk";
          draw(frame);
        } else if (now - lastAdvance >= TALK_FRAME_MS) {
          frame = frame >= TALK_END_FRAME ? TALK_START_FRAME : frame + 1;
          lastAdvance = now;
          draw(frame);
        }
      } else if (mode === "talk") {
        blobs = captureLetters(frame);
        mode = blobs.length > 0 ? "outro" : "idle";
        frame = IDLE_FRAME;
        lastAdvance = now;
        draw(IDLE_FRAME, blobs);
      } else if (mode === "outro") {
        if (now - lastAdvance >= TALK_FRAME_MS) {
          lastAdvance = now;
          blobs = blobs.flatMap((blob) => {
            if (blob.popping > 0) {
              blob.popping -= 1;
              if (blob.popping <= 0) return [];
              blob.pixels = popPixels(blob, 3 - blob.popping);
              return [blob];
            }
            blob.dx += LETTER_DRIFT_X;
            blob.dy += LETTER_DRIFT_Y;
            const minX = Math.min(
              ...blob.pixels.map((pixel) => pixel.x + blob.dx),
            );
            if (minX <= LETTER_POP_X) startPop(blob);
            return [blob];
          });
          if (blobs.length === 0) mode = "idle";
        }
        draw(IDLE_FRAME, blobs);
      } else {
        draw(IDLE_FRAME);
      }
      raf = requestAnimationFrame(tick);
    };

    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [speakingRef]);

  return (
    <canvas
      ref={canvasRef}
      className="sb-avatar"
      width={FRAME_W}
      height={FRAME_H}
      aria-hidden="true"
    />
  );
}

function VoicePlayer({ src }: { src: string }) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [currentMs, setCurrentMs] = useState(0);
  const [durationMs, setDurationMs] = useState(0);

  useEffect(() => {
    setPlaying(false);
    setCurrentMs(0);
    setDurationMs(0);
  }, [src]);

  const toggle = async () => {
    const audio = audioRef.current;
    if (!audio) return;
    if (audio.paused) {
      await audio.play();
      setPlaying(true);
    } else {
      audio.pause();
      setPlaying(false);
    }
  };

  const progress = durationMs > 0 ? Math.min(1, currentMs / durationMs) : 0;

  return (
    <div className="sb-player">
      <audio
        ref={audioRef}
        src={src}
        preload="metadata"
        onLoadedMetadata={(event) => {
          setDurationMs(event.currentTarget.duration * 1000);
        }}
        onTimeUpdate={(event) => {
          setCurrentMs(event.currentTarget.currentTime * 1000);
        }}
        onEnded={() => {
          setPlaying(false);
          setCurrentMs(0);
        }}
      />
      <button
        type="button"
        className="sb-play"
        onClick={() => void toggle()}
        aria-label={playing ? "Pause voice note" : "Play voice note"}
      >
        {playing ? (
          <svg width="10" height="12" viewBox="0 0 10 12" aria-hidden="true">
            <rect x="0" y="0" width="3" height="12" fill="currentColor" />
            <rect x="7" y="0" width="3" height="12" fill="currentColor" />
          </svg>
        ) : (
          <svg width="10" height="12" viewBox="0 0 10 12" aria-hidden="true">
            <path d="M1 1.2v9.6L9 6 1 1.2z" fill="currentColor" />
          </svg>
        )}
      </button>
      <div className="sb-track" aria-hidden="true">
        <span style={{ width: `${progress * 100}%` }} />
      </div>
      <span className="sb-time">
        {formatTime(playing || currentMs > 0 ? currentMs : durationMs)}
      </span>
    </div>
  );
}

export default function StevenBartlettHome() {
  const [status, setStatus] = useState<Status>("idle");
  const [speaking, setSpeaking] = useState(false);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const audioBlobRef = useRef<Blob | null>(null);
  const mimeRef = useRef("audio/webm");
  const rafRef = useRef<number | null>(null);
  const startedAtRef = useRef(0);
  const lastVoiceAtRef = useRef(0);
  const speakingRef = useRef(false);
  const lastTimerPaintRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const audioUrlRef = useRef<string | null>(null);

  const stopMeter = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    speakingRef.current = false;
    setSpeaking(false);
  }, []);

  const releaseMic = useCallback(() => {
    stopMeter();
    mediaRecorderRef.current = null;
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    analyserRef.current = null;
    if (audioContextRef.current) {
      void audioContextRef.current.close();
      audioContextRef.current = null;
    }
  }, [stopMeter]);

  useEffect(() => {
    audioUrlRef.current = audioUrl;
  }, [audioUrl]);

  useEffect(() => {
    return () => {
      releaseMic();
      if (audioUrlRef.current) URL.revokeObjectURL(audioUrlRef.current);
    };
  }, [releaseMic]);

  const startMeter = useCallback(() => {
    const analyser = analyserRef.current;
    if (!analyser) return;
    const data = new Uint8Array(analyser.fftSize);

    const tick = () => {
      analyser.getByteTimeDomainData(data);
      const level = rmsFromTimeDomain(data);
      const now = performance.now();

      if (level >= SPEAK_ON) {
        lastVoiceAtRef.current = now;
        if (!speakingRef.current) {
          speakingRef.current = true;
          setSpeaking(true);
        }
      } else if (
        speakingRef.current &&
        level < SPEAK_OFF &&
        now - lastVoiceAtRef.current > SILENCE_HOLD_MS
      ) {
        speakingRef.current = false;
        setSpeaking(false);
      }

      if (now - lastTimerPaintRef.current >= 200) {
        lastTimerPaintRef.current = now;
        setElapsedMs(now - startedAtRef.current);
      }

      if (now - startedAtRef.current >= MAX_RECORD_MS) {
        mediaRecorderRef.current?.stop();
        return;
      }
      rafRef.current = requestAnimationFrame(tick);
    };

    rafRef.current = requestAnimationFrame(tick);
  }, []);

  const startRecording = async () => {
    setError(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
        },
      });
      streamRef.current = stream;

      const audioContext = new AudioContext();
      if (audioContext.state === "suspended") {
        await audioContext.resume();
      }
      const source = audioContext.createMediaStreamSource(stream);
      const analyser = audioContext.createAnalyser();
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = 0.2;
      source.connect(analyser);
      audioContextRef.current = audioContext;
      analyserRef.current = analyser;

      const mimeType = pickMimeType();
      mimeRef.current = mimeType || "audio/webm";
      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);
      chunksRef.current = [];
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunksRef.current.push(event.data);
      };
      recorder.onstop = () => {
        const blob = new Blob(chunksRef.current, {
          type: recorder.mimeType || mimeRef.current,
        });
        audioBlobRef.current = blob;
        setAudioUrl((current) => {
          if (current) URL.revokeObjectURL(current);
          return URL.createObjectURL(blob);
        });
        releaseMic();
        setElapsedMs(performance.now() - startedAtRef.current);
        setStatus("ready");
      };
      mediaRecorderRef.current = recorder;
      startedAtRef.current = performance.now();
      lastVoiceAtRef.current = 0;
      lastTimerPaintRef.current = 0;
      setElapsedMs(0);
      recorder.start();
      setStatus("recording");
      startMeter();
    } catch {
      releaseMic();
      setError("Microphone access is needed to record.");
      setStatus("error");
    }
  };

  const stopRecording = () => {
    if (mediaRecorderRef.current?.state === "recording") {
      mediaRecorderRef.current.stop();
    }
  };

  const resetRecording = () => {
    audioBlobRef.current = null;
    setAudioUrl((current) => {
      if (current) URL.revokeObjectURL(current);
      return null;
    });
    setElapsedMs(0);
    setStatus("idle");
    setError(null);
  };

  const addFiles = (list: FileList | File[]) => {
    const incoming = Array.from(list);
    setFiles((current) => {
      const next = [...current];
      for (const file of incoming) {
        if (
          !next.some(
            (existing) =>
              existing.name === file.name &&
              existing.size === file.size &&
              existing.lastModified === file.lastModified,
          )
        ) {
          next.push(file);
        }
      }
      return next.slice(0, 12);
    });
  };

  const onFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    if (event.target.files) addFiles(event.target.files);
    event.target.value = "";
  };

  const onDrop = (event: DragEvent<HTMLElement>) => {
    event.preventDefault();
    setDragOver(false);
    if (event.dataTransfer.files.length) addFiles(event.dataTransfer.files);
  };

  const canSend = Boolean(audioUrl) || files.length > 0;
  const recording = status === "recording";
  const sent = status === "sent";

  const send = async () => {
    if (!canSend || status === "sending" || recording) return;
    setStatus("sending");
    setError(null);
    try {
      const form = new FormData();
      if (audioBlobRef.current) {
        form.append(
          "audio",
          audioBlobRef.current,
          `steven-note.${extensionFor(mimeRef.current)}`,
        );
      }
      files.forEach((file) => form.append("files", file));

      const response = await fetch("/api/Steven_Bartlett", {
        method: "POST",
        body: form,
      });
      if (!response.ok) {
        throw new Error("send failed");
      }
      setStatus("sent");
    } catch {
      setError("Could not send just now. Try again.");
      setStatus("error");
    }
  };

  return (
    <main
      className={`sb-page${dragOver ? " is-over" : ""}`}
      onDragOver={(event) => {
        event.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={(event) => {
        if (event.currentTarget.contains(event.relatedTarget as Node)) return;
        setDragOver(false);
      }}
      onDrop={onDrop}
    >
      <div className="sb-shell">
        <p className="sb-kicker">Steven Bartlett</p>

        <div className="sb-avatar-stage">
          <StevenAvatar speakingRef={speakingRef} recording={recording} />
        </div>

        {sent ? (
          <div className="sb-done">
            <h1 className="sb-title">Got it.</h1>
            <p>I’ll take it from here.</p>
          </div>
        ) : (
          <>
            <h1 className="sb-title">Say what you need.</h1>

            <div className="sb-stage">
              {audioUrl && !recording ? (
                <>
                  <VoicePlayer src={audioUrl} />
                  <button
                    type="button"
                    className="sb-text-btn"
                    onClick={resetRecording}
                  >
                    Record again
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    className={`sb-record${recording ? " is-recording" : ""}${
                      recording && speaking ? " is-speaking" : ""
                    }`}
                    onClick={recording ? stopRecording : startRecording}
                    disabled={status === "sending"}
                    aria-label={
                      recording ? "Stop recording" : "Start recording"
                    }
                  >
                    {recording ? (
                      <span className="sb-record-stop" />
                    ) : (
                      <span className="sb-record-dot" />
                    )}
                  </button>
                  <p className="sb-meta">
                    {recording ? formatTime(elapsedMs) : "Tap to record"}
                  </p>
                </>
              )}
            </div>

            <div className="sb-files">
              <button
                type="button"
                className={`sb-drop${dragOver ? " is-over" : ""}`}
                onClick={() => fileInputRef.current?.click()}
              >
                Add files
              </button>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                hidden
                onChange={onFileChange}
              />
              {files.length > 0 ? (
                <ul className="sb-file-list">
                  {files.map((file) => (
                    <li key={`${file.name}-${file.size}-${file.lastModified}`}>
                      <span>{file.name}</span>
                      <button
                        type="button"
                        className="sb-text-btn"
                        onClick={() =>
                          setFiles((current) =>
                            current.filter((item) => item !== file),
                          )
                        }
                      >
                        Remove
                      </button>
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>

            {error ? <p className="sb-error">{error}</p> : null}

            <button
              type="button"
              className="sb-send"
              onClick={send}
              disabled={!canSend || recording || status === "sending"}
            >
              {status === "sending" ? "Sending" : "Send"}
            </button>
          </>
        )}
      </div>
    </main>
  );
}
