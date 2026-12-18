import { spawn } from "node:child_process";

export const PCM_SAMPLE_RATE = 48_000;
export const PCM_CHANNELS = 2;
export const PCM_BYTES_PER_SAMPLE = 2;
export const PCM_FRAME_SIZE = 20;
export const PCM_CHUNK_SIZE =
  (PCM_SAMPLE_RATE * PCM_FRAME_SIZE * PCM_CHANNELS * PCM_BYTES_PER_SAMPLE) / 1000;

const MAX_CACHE_BYTES = 64 * 1024 * 1024;
const MAX_STDERR_LENGTH = 4096;

export type PcmDecoderFunction = (path: string, signal: AbortSignal) => Promise<Buffer>;

const createAbortError = () => {
  const error = new Error("Sound decoding was cancelled.");
  error.name = "AbortError";
  return error;
};

export const decodePcm: PcmDecoderFunction = (path, signal) =>
  new Promise<Buffer>((resolve, reject) => {
    if (signal.aborted) {
      reject(createAbortError());
      return;
    }

    const process = spawn(
      "ffmpeg",
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-nostdin",
        "-i",
        path,
        "-vn",
        "-f",
        "s16le",
        "-ar",
        String(PCM_SAMPLE_RATE),
        "-ac",
        String(PCM_CHANNELS),
        "pipe:1",
      ],
      { stdio: ["ignore", "pipe", "pipe"] }
    );

    const chunks: Buffer[] = [];
    let stderr = "";
    let settled = false;

    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
    };

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const onAbort = () => {
      process.kill("SIGKILL");
      fail(createAbortError());
    };

    signal.addEventListener("abort", onAbort, { once: true });

    process.stdout.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });

    process.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_STDERR_LENGTH) {
        stderr += chunk.toString();
      }
    });

    process.on("error", (error) => {
      fail(new Error(`Failed to start FFmpeg for "${path}": ${error.message}`));
    });

    process.on("close", (code) => {
      if (settled) return;

      if (code !== 0) {
        const details = stderr.trim();
        fail(
          new Error(
            `FFmpeg failed to decode "${path}" (exit code ${code})${details ? `: ${details}` : ""}`
          )
        );
        return;
      }

      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks));
    });
  });

export default class SoundDecoder {
  private readonly cache = new Map<string, Buffer>();
  private readonly pending = new Map<string, Promise<Buffer>>();
  private readonly abortController = new AbortController();
  private cacheBytes = 0;
  private disposed = false;

  constructor(
    private readonly decodeFunction: PcmDecoderFunction = decodePcm,
    private readonly maxCacheBytes = MAX_CACHE_BYTES
  ) {}

  public decode(path: string): Promise<Buffer> {
    if (this.disposed) {
      return Promise.reject(new Error("Sound decoder has been disposed."));
    }

    const cached = this.cache.get(path);
    if (cached) {
      // Refresh insertion order so frequently used sounds stay cached.
      this.cache.delete(path);
      this.cache.set(path, cached);
      return Promise.resolve(cached);
    }

    const inFlight = this.pending.get(path);
    if (inFlight) return inFlight;

    const promise = this.decodeFunction(path, this.abortController.signal).then((buffer) => {
      this.addToCache(path, buffer);
      return buffer;
    });

    this.pending.set(path, promise);
    const removePending = () => {
      if (this.pending.get(path) === promise) this.pending.delete(path);
    };
    void promise.then(removePending, removePending);

    return promise;
  }

  public prefetch(path: string): void {
    if (this.disposed || this.cache.has(path) || this.pending.has(path)) return;

    // Prefetch failures are retried when the sound actually needs to play, where they are
    // reported and skipped. Avoid unhandled rejections in the meantime.
    void this.decode(path).catch(() => undefined);
  }

  public dispose(): void {
    if (this.disposed) return;

    this.disposed = true;
    this.abortController.abort();
    this.cache.clear();
    this.cacheBytes = 0;
    this.pending.clear();
  }

  private addToCache(path: string, buffer: Buffer) {
    if (this.disposed) return;
    if (buffer.length > this.maxCacheBytes) return;

    const existing = this.cache.get(path);
    if (existing) {
      this.cache.delete(path);
      this.cacheBytes -= existing.length;
    }

    this.cache.set(path, buffer);
    this.cacheBytes += buffer.length;

    while (this.cacheBytes > this.maxCacheBytes) {
      const oldest = this.cache.keys().next().value as string | undefined;
      if (oldest === undefined) break;

      const oldestBuffer = this.cache.get(oldest);
      this.cache.delete(oldest);
      if (oldestBuffer) this.cacheBytes -= oldestBuffer.length;
    }
  }
}
