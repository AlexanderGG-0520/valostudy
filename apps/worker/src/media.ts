import { spawn } from "node:child_process";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { workerTuning } from "@valostudy/config";
import {
  PLAN_LIMITS,
  frameNameSchema,
  frameStem,
  frameSampleIndex,
  MAX_VIDEO_SECONDS,
  processingOptionsSchema,
  vcmrExtractionSchema,
  VCMR_SCHEMA,
  VCMR_SCHEMA_VERSION,
  VCMR_NATIVE_SCHEMA_VERSION,
  VCMR_NATIVE_TIMESTAMP_SEMANTICS,
  VCMR_TIMESTAMP_SEMANTICS,
  type ProcessingOptions,
} from "@valostudy/schema";

const inputOptions = [
  "-protocol_whitelist", "file,pipe",
  "-format_whitelist", "mov,matroska,webm,avi",
  "-probesize", "10000000",
  "-analyzeduration", "10000000",
];

export function runProcess(
  binary: string,
  args: string[],
  timeoutMs: number,
  onStdout?: (chunk: string) => void | Promise<void>,
  onStderr?: (chunk: string) => void,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { shell: false, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", timedOut = false, tooLarge = false;
    let handlerError: unknown;
    let handlerChain = Promise.resolve();
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      if (onStdout) {
        handlerChain = handlerChain
          .then(async () => {
            if (handlerError) return;
            await onStdout(text);
          })
          .catch((error) => {
            handlerError = error;
            child.kill("SIGKILL");
          });
      } else if (stdout.length + chunk.length > 1024 * 1024) {
        tooLarge = true;
        child.kill("SIGKILL");
      } else {
        stdout += text;
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      stderr = (stderr + text).slice(-8192);
      if (!handlerError && onStderr) {
        try {
          onStderr(text);
        } catch (error) {
          handlerError = error;
          child.kill("SIGKILL");
        }
      }
    });
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => {
      clearTimeout(timer);
      void handlerChain.then(() => {
        if (handlerError) reject(handlerError);
        else if (timedOut || tooLarge || code !== 0)
          reject(new Error(`${binary} failed (code=${code}, timeout=${timedOut}, outputLimit=${tooLarge}): ${stderr}`));
        else resolve(stdout);
      });
    });
  });
}

const metadataSchema = z.object({
  streams: z.array(z.object({ width: z.number().positive(), height: z.number().positive() })).min(1),
  format: z.object({ duration: z.coerce.number().positive().max(MAX_VIDEO_SECONDS) }),
});

export async function probe(path: string, maxVideoSeconds = MAX_VIDEO_SECONDS) {
  const output = await runProcess("ffprobe", [
    "-v", "error", ...inputOptions, "-select_streams", "v:0",
    "-show_entries", "stream=width,height:format=duration", "-of", "json", path,
  ], 60000);
  const data = metadataSchema.parse(JSON.parse(output));
  const { width, height } = data.streams[0];
  if (width * height > 3840 * 2160) throw new Error("Video exceeds 4K pixel limit");
  if (data.format.duration > maxVideoSeconds)
    throw new Error(`Video exceeds plan duration limit of ${maxVideoSeconds} seconds`);
  return { width, height, duration: data.format.duration };
}

type ExtractionProgress = {
  percent: number;
  processedSeconds: number;
  durationSeconds: number;
  processedFrames: number;
  // The native frame count is not known until the source reaches EOF.
  expectedFrames: number | null;
};
type ProgressHandler = (progress: ExtractionProgress) => void | Promise<void>;

export class FrameLimitError extends Error {}

async function extractedNames(directory: string) {
  return (await readdir(directory))
    .filter((name) => name.endsWith(".jpg") && frameNameSchema.safeParse(name).success)
    .sort((a, b) => frameSampleIndex(a) - frameSampleIndex(b));
}

// Observe the actual decoded frames in the same FFmpeg invocation that writes
// JPEGs. showinfo is available in Debian Bookworm's FFmpeg; disabling its
// checksums avoids touching every pixel a second time merely to collect PTS.
async function extractNative(
  path: string,
  directory: string,
  duration: number,
  maxFrames: number | null,
  timeoutMs: number,
  onProgress?: ProgressHandler,
) {
  const timestamps: number[] = [];
  type Rational = { numerator: bigint; denominator: bigint };
  let timeBase: Rational | undefined;
  let origin: Rational | undefined;
  let previous: Rational | undefined;
  let stderrBuffer = "";
  let stdoutBuffer = "";
  let encodedFrames = 0;
  let lastPercent = 0;
  let lastReportedFrames = 0;
  let lastReportedAt = Date.now();
  const consume = (line: string) => {
    const message = /^\[Parsed_showinfo_\d+ @ [^\]]+\] (.*)$/.exec(line)?.[1];
    if (message === undefined) return;
    const config = /^config in time_base: (\d+)\/(\d+),/.exec(message);
    if (config) {
      timeBase = { numerator: BigInt(config[1]), denominator: BigInt(config[2]) };
      if (!timeBase.numerator || !timeBase.denominator) throw new Error("Invalid decoded frame time base");
      return;
    }
    if (!/^n:\s*/.test(message)) return;
    const match = /^n:\s*\d+\s+pts:\s*(-?\d+)\s+pts_time:/.exec(message);
    if (!timeBase || !match) throw new Error("Source frame is missing a presentation timestamp");
    const timestamp = { numerator: BigInt(match[1]) * timeBase.numerator, denominator: timeBase.denominator };
    if (previous && timestamp.numerator * previous.denominator < previous.numerator * timestamp.denominator)
      throw new Error("Source frame timestamps are not in presentation order");
    origin ??= timestamp;
    previous = timestamp;
    // Normalize in the exact rational time base, without pts_time's decimal
    // truncation or floating-point cancellation on long/non-zero-start videos.
    const delta = (timestamp.numerator * origin.denominator - origin.numerator * timestamp.denominator) * 1000n;
    const denominator = timestamp.denominator * origin.denominator;
    const milliseconds = Number((2n * delta + denominator) / (2n * denominator));
    if (!Number.isSafeInteger(milliseconds)) throw new Error("Source frame timestamp exceeds supported range");
    timestamps.push(milliseconds);
    if (maxFrames !== null && timestamps.length > maxFrames)
      throw new FrameLimitError(`Native extraction exceeds plan limit of ${maxFrames} frames; choose a lower sampling rate`);
  };
  const threads = String(workerTuning().WORKER_FFMPEG_THREADS);
  await onProgress?.({ percent: 0, processedSeconds: 0, durationSeconds: duration, processedFrames: 0, expectedFrames: null });
  await runProcess("ffmpeg", [
    "-nostdin", "-v", "info", "-xerror", "-copyts",
    "-threads", threads, "-filter_threads", threads,
    ...inputOptions, "-i", path, "-map", "0:v:0", "-an", "-sn", "-dn",
    "-vf", "showinfo=checksum=0", "-fps_mode", "passthrough", "-enc_time_base", "-1",
    "-c:v", "mjpeg", "-threads", threads, "-pix_fmt", "yuvj444p", "-q:v", "2",
    // Keep a hard output limit even if timestamps cannot be read correctly.
    // The extra frame detects over-budget input rather than silently truncating.
    ...(maxFrames === null ? [] : ["-frames:v", String(maxFrames + 1)]), "-start_number", "1",
    "-progress", "pipe:1", "-nostats", "-n", join(directory, "%06d.jpg"),
  ], timeoutMs, async (chunk) => {
    stdoutBuffer += chunk;
    const lines = stdoutBuffer.split(/\r?\n/);
    stdoutBuffer = lines.pop() ?? "";
    for (const line of lines) {
      const count = /^frame=\s*(\d+)$/.exec(line);
      if (count) encodedFrames = Number(count[1]);
      if (!line.startsWith("progress=")) continue;
      if (maxFrames !== null && encodedFrames > maxFrames)
        throw new FrameLimitError(`Native extraction exceeds plan limit of ${maxFrames} frames; choose a lower sampling rate`);
      const processedSeconds = Math.min(duration, (timestamps[encodedFrames - 1] ?? 0) / 1000);
      const percent = Math.max(lastPercent, Math.min(99, Math.floor(processedSeconds / duration * 100)));
      if (percent <= lastPercent && (encodedFrames <= lastReportedFrames || Date.now() - lastReportedAt < 2000)) continue;
      lastPercent = percent;
      lastReportedFrames = encodedFrames;
      lastReportedAt = Date.now();
      await onProgress?.({ percent, processedSeconds, durationSeconds: duration, processedFrames: encodedFrames, expectedFrames: null });
    }
  }, (chunk) => {
    stderrBuffer += chunk;
    const lines = stderrBuffer.split(/\r?\n/);
    stderrBuffer = lines.pop() ?? "";
    // FFmpeg may emit lengthy codec metadata; bound the incomplete line.
    if (stderrBuffer.length > 65536) throw new Error("Invalid FFmpeg frame metadata");
    for (const line of lines) consume(line);
  });
  if (stderrBuffer) consume(stderrBuffer);
  if (!timestamps.length) throw new Error("No source frames found");
  const names = await extractedNames(directory);
  if (maxFrames !== null && names.length > maxFrames)
    throw new FrameLimitError(`Native extraction exceeds plan limit of ${maxFrames} frames; choose a lower sampling rate`);
  if (names.length !== timestamps.length || names.some((name, index) => name !== `${String(index + 1).padStart(6, "0")}.jpg`))
    throw new Error("Decoded frame count differs from source timestamp count");
  await onProgress?.({ percent: 100, processedSeconds: duration, durationSeconds: duration, processedFrames: names.length, expectedFrames: names.length });
  return { names, timestamps };
}

async function extractFixed(
  path: string,
  directory: string,
  fps: number,
  duration: number,
  expectedFrames: number,
  ffmpegTimeoutMs: number,
  onProgress?: ProgressHandler,
) {
  // Each extractor handles a disjoint, frame-aligned segment. JPEG encoding is
  // deliberately full-resolution and 4:4:4 to preserve crosshair/HUD detail.
  const tuning = workerTuning();
  // High-rate extraction uses one continuous decode to avoid
  // independent seek/filter timelines producing duplicate or missing frames.
  const processCount = fps > 5 ? 1 : Math.min(tuning.WORKER_FFMPEG_PROCESSES, expectedFrames);
  const threadsPerProcess = Math.max(1, Math.floor(tuning.WORKER_FFMPEG_THREADS / processCount));
  const framesPerProcess = Math.ceil(expectedFrames / processCount);
  const chunks = Array.from({ length: processCount }, (_, index) => {
    const startFrame = index * framesPerProcess;
    const frameCount = Math.min(framesPerProcess, expectedFrames - startFrame);
    return {
      index,
      startFrame,
      frameCount,
      startSeconds: startFrame / fps,
    };
  }).filter((chunk) => chunk.frameCount > 0);

  const completedByChunk = new Array(chunks.length).fill(0);
  let lastReportedPercent = -1;

  const reportProgress = async (chunkIndex: number, localFrames: number) => {
    completedByChunk[chunkIndex] = Math.max(
      completedByChunk[chunkIndex],
      Math.min(chunks[chunkIndex].frameCount, localFrames),
    );
    const processedFrames = completedByChunk.reduce((sum, value) => sum + value, 0);
    const percent = Math.min(100, Math.floor((processedFrames / expectedFrames) * 100));
    if (percent <= lastReportedPercent) return;
    lastReportedPercent = percent;
    await onProgress?.({
      percent,
      processedSeconds: Math.min(duration, processedFrames / fps),
      durationSeconds: duration,
      processedFrames,
      expectedFrames,
    });
  };

  await Promise.all(chunks.map(async (chunk) => {
    let progressBuffer = "";
    await runProcess("ffmpeg", [
      "-nostdin", "-v", "error",
      "-threads", String(threadsPerProcess),
      "-filter_threads", String(threadsPerProcess),
      ...inputOptions,
      "-ss", chunk.startSeconds.toFixed(6),
      "-i", path,
      "-map", "0:v:0", "-an", "-sn", "-dn",
      "-vf", `fps=${fps}`,
      "-c:v", "mjpeg",
      "-threads", String(threadsPerProcess),
      "-pix_fmt", "yuvj444p",
      "-q:v", "2",
      "-frames:v", String(chunk.frameCount),
      "-start_number", String(chunk.startFrame + 1),
      "-progress", "pipe:1", "-nostats",
      "-n", join(directory, "%06d.jpg"),
    ], ffmpegTimeoutMs, async (stdoutChunk) => {
      progressBuffer += stdoutChunk;
      const lines = progressBuffer.split(/\r?\n/);
      progressBuffer = lines.pop() ?? "";
      for (const line of lines) {
        const separator = line.indexOf("=");
        if (separator < 0 || line.slice(0, separator) !== "frame") continue;
        const localFrames = Number(line.slice(separator + 1));
        if (!Number.isFinite(localFrames)) continue;
        await reportProgress(chunk.index, localFrames);
      }
    });
    await reportProgress(chunk.index, chunk.frameCount);
  }));

  if (lastReportedPercent < 100) {
    await onProgress?.({
      percent: 100,
      processedSeconds: duration,
      durationSeconds: duration,
      processedFrames: expectedFrames,
      expectedFrames,
    });
  }

  return extractedNames(directory);
}

export async function extract(
  path: string,
  directory: string,
  options: ProcessingOptions,
  limits: { maxVideoSeconds: number; maxFrames: number | null } = {
    maxVideoSeconds: MAX_VIDEO_SECONDS,
    maxFrames: PLAN_LIMITS.coach.maxFrames,
  },
  onProgress?: ProgressHandler,
) {
  const o = processingOptionsSchema.parse(options);
  const metadata = await probe(path, limits.maxVideoSeconds);
  const ffmpegTimeoutMs = Math.min(
    6 * 60 * 60 * 1000,
    Math.max(30 * 60 * 1000, Math.ceil(metadata.duration * 2 * 1000)),
  );
  const native = o.native
    ? await extractNative(path, directory, metadata.duration, limits.maxFrames, ffmpegTimeoutMs, onProgress)
    : null;
  const nativeTimestamps = native?.timestamps;
  const expectedFrames = nativeTimestamps?.length ?? Math.ceil(metadata.duration * o.fps);
  const nominalFps = nativeTimestamps
    ? (nativeTimestamps.length > 1 && nativeTimestamps.at(-1)! > 0
      ? (nativeTimestamps.length - 1) * 1000 / nativeTimestamps.at(-1)!
      : nativeTimestamps.length / metadata.duration)
    : o.fps;
  if (limits.maxFrames !== null && expectedFrames > limits.maxFrames)
    throw new FrameLimitError(`Full-match extraction would exceed plan limit of ${limits.maxFrames} frames; choose a lower sampling rate`);

  const names = native?.names ?? await extractFixed(
    path, directory, o.fps, metadata.duration, expectedFrames, ffmpegTimeoutMs, onProgress,
  );
  if (!names.length) throw new Error("No frames extracted");

  const durationMs = Math.round(metadata.duration * 1000);
  const samplingIntervalMs = Math.max(1, Math.round(1000 / nominalFps));
  const extractedFrames = names.map((name) => {
    const sampleIndex = frameSampleIndex(name);
    return {
      id: `frame_${frameStem(name)}`,
      name,
      sampleIndex,
      timestampMs: nativeTimestamps?.[sampleIndex] ?? Math.round((sampleIndex / o.fps) * 1000),
      source: o.native
        ? { kind: "source_frame" as const, approximateTimestamp: false as const }
        : { kind: "fixed_rate_sampling" as const, approximateTimestamp: true as const },
    };
  });
  const firstTimestampMs = extractedFrames[0]?.timestampMs ?? null;
  const lastTimestampMs = extractedFrames.at(-1)?.timestampMs ?? null;

  return vcmrExtractionSchema.parse({
    schema: VCMR_SCHEMA,
    schemaVersion: o.native ? VCMR_NATIVE_SCHEMA_VERSION : VCMR_SCHEMA_VERSION,
    media: {
      width: metadata.width,
      height: metadata.height,
      durationMs,
      sampling: o.native
        ? { fps: nominalFps, strategy: "native", timestampSemantics: VCMR_NATIVE_TIMESTAMP_SEMANTICS }
        : { fps: o.fps, strategy: "fixed_rate", timestampSemantics: VCMR_TIMESTAMP_SEMANTICS },
    },
    timeline: {
      origin: "video_start",
      unit: "ms",
      frameOrdering: "sample_index",
      durationMs,
      samplingIntervalMs,
      frameCount: extractedFrames.length,
      observedRange: firstTimestampMs === null || lastTimestampMs === null
        ? null
        : { startMs: firstTimestampMs, endMs: lastTimestampMs },
      coverage: {
        expectedFrameCount: expectedFrames,
        observedFrameCount: extractedFrames.length,
        complete: extractedFrames.length === expectedFrames,
      },
    },
    frames: extractedFrames,
    rounds: [],
    events: [],
    annotations: [],
  });
}
