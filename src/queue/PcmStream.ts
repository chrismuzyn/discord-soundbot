import { Readable } from "node:stream";

import type QueueItem from "./QueueItem";
import { PCM_CHUNK_SIZE } from "./SoundDecoder";

export interface PcmTrack {
  item: QueueItem;
  path: string;
}

export interface PcmStreamDecoder {
  decode(path: string): Promise<Buffer>;
}

export interface PcmStreamOptions {
  decoder: PcmStreamDecoder;
  nextTrack: () => Nullable<PcmTrack>;
  onTrackFinished: (track: PcmTrack) => void;
  onTrackError: (track: PcmTrack, error: unknown) => void;
  chunkSize?: number;
  waitForMoreTracks?: boolean;
}

interface ActiveTrack {
  track: PcmTrack;
  buffer: Buffer;
  offset: number;
}

/**
 * A single continuous PCM stream assembled from successive sounds.
 *
 * Sounds are decoded to raw 48kHz stereo s16le PCM and emitted one after another without
 * closing or restarting the stream at track boundaries.
 */
export default class PcmStream extends Readable {
  private readonly decoder: PcmStreamDecoder;
  private readonly nextTrack: () => Nullable<PcmTrack>;
  private readonly onTrackFinished: (track: PcmTrack) => void;
  private readonly onTrackError: (track: PcmTrack, error: unknown) => void;
  private readonly chunkSize: number;
  private readonly waitForMoreTracks: boolean;

  private active: Nullable<ActiveTrack>;
  private pumping = false;
  private readPending = false;
  private backpressured = false;
  private waitingForTracks = false;

  constructor(options: PcmStreamOptions) {
    super();
    this.decoder = options.decoder;
    this.nextTrack = options.nextTrack;
    this.onTrackFinished = options.onTrackFinished;
    this.onTrackError = options.onTrackError;
    this.chunkSize = options.chunkSize ?? PCM_CHUNK_SIZE;
    this.waitForMoreTracks = options.waitForMoreTracks ?? false;
  }

  /**
   * Wakes the stream after new tracks were added to the queue while it was waiting for more.
   */
  public notifyAvailable() {
    if (this.destroyed) return;

    this.waitingForTracks = false;
    if (this.backpressured) return;

    if (this.pumping) {
      this.readPending = true;
      return;
    }

    void this.pump();
  }

  public override _read() {
    if (this.destroyed) return;

    if (this.waitingForTracks) return;

    this.backpressured = false;
    if (this.pumping) {
      this.readPending = true;
      return;
    }

    void this.pump();
  }

  private async pump() {
    this.pumping = true;
    try {
      while (!this.destroyed) {
        if (!this.active) {
          const track = this.nextTrack();
          if (!track) {
            if (this.waitForMoreTracks) {
              this.waitingForTracks = true;
              return;
            }
            if (!this.destroyed) this.push(null);
            return;
          }

          let buffer: Buffer;
          try {
            buffer = await this.decoder.decode(track.path);
          } catch (error) {
            if (this.destroyed) return;
            this.onTrackError(track, error);
            continue;
          }

          if (this.destroyed) return;
          this.active = { track, buffer, offset: 0 };
        }

        const active = this.active;
        if (active.offset >= active.buffer.length) {
          this.active = undefined;
          this.onTrackFinished(active.track);
          continue;
        }

        const end = Math.min(active.offset + this.chunkSize, active.buffer.length);
        const isLastChunk = end >= active.buffer.length;
        const chunk = active.buffer.subarray(active.offset, end);
        active.offset = end;

        const keepGoing = this.push(chunk);
        if (isLastChunk) {
          this.active = undefined;
          this.onTrackFinished(active.track);
        }

        if (!keepGoing) {
          this.backpressured = true;
          return;
        }
      }
    } catch (error) {
      if (!this.destroyed) this.destroy(error instanceof Error ? error : new Error(String(error)));
    } finally {
      this.pumping = false;
      if (this.readPending) {
        this.readPending = false;
        if (!this.backpressured && !this.waitingForTracks && !this.destroyed) void this.pump();
      }
    }
  }
}
