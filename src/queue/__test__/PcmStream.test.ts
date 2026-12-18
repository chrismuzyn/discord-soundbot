import type { VoiceBasedChannel } from "discord.js";

import PcmStream, { type PcmTrack, type PcmStreamDecoder } from "../PcmStream";
import QueueItem from "../QueueItem";

const createTrack = (name: string, path = `sounds/${name}.wav`): PcmTrack => ({
  item: new QueueItem(name, {} as VoiceBasedChannel),
  path,
});

const collect = async (stream: PcmStream) => {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
};

describe("PcmStream", () => {
  it("concatenates decoded tracks without adding samples between them", async () => {
    const buffers: Record<string, Buffer> = {
      a: Buffer.from([1, 2, 3]),
      b: Buffer.from([4, 5]),
      c: Buffer.from([6, 7, 8, 9]),
    };
    const tracks = [createTrack("a"), createTrack("b"), createTrack("c")];
    const events: string[] = [];
    let nextIndex = 0;

    const decoder: PcmStreamDecoder = {
      decode: jest.fn((path: string) => Promise.resolve(buffers[path.slice(7, -4)])),
    };

    const stream = new PcmStream({
      decoder,
      chunkSize: 2,
      nextTrack: () => {
        const track = tracks[nextIndex++];
        events.push(track ? `next:${track.item.name}` : "next:end");
        return track;
      },
      onTrackFinished: (track) => events.push(`finished:${track.item.name}`),
      onTrackError: jest.fn(),
    });

    const output = await collect(stream);

    expect(output).toEqual(Buffer.concat([buffers.a, buffers.b, buffers.c]));
    expect(events).toEqual([
      "next:a",
      "finished:a",
      "next:b",
      "finished:b",
      "next:c",
      "finished:c",
      "next:end",
    ]);
  });

  it("supports tracks with empty PCM data", async () => {
    const tracks = [createTrack("a"), createTrack("b")];
    let nextIndex = 0;
    const finished: string[] = [];

    const stream = new PcmStream({
      decoder: {
        decode: (path) =>
          Promise.resolve(path.endsWith("a.wav") ? Buffer.alloc(0) : Buffer.from([9, 8])),
      },
      nextTrack: () => tracks[nextIndex++],
      onTrackFinished: (track) => finished.push(track.item.name),
      onTrackError: jest.fn(),
    });

    expect(await collect(stream)).toEqual(Buffer.from([9, 8]));
    expect(finished).toEqual(["a", "b"]);
  });

  it("reports a decoding failure and continues with the remaining tracks", async () => {
    const tracks = [createTrack("a"), createTrack("broken"), createTrack("c")];
    let nextIndex = 0;
    const finished: string[] = [];
    const errors: Array<[string, unknown]> = [];
    const decodeError = new Error("decode failed");

    const stream = new PcmStream({
      decoder: {
        decode: (path) => {
          if (path.includes("broken")) return Promise.reject(decodeError);
          return Promise.resolve(path.endsWith("a.wav") ? Buffer.from([1]) : Buffer.from([2]));
        },
      },
      nextTrack: () => tracks[nextIndex++],
      onTrackFinished: (track) => finished.push(track.item.name),
      onTrackError: (track, error) => errors.push([track.item.name, error]),
    });

    expect(await collect(stream)).toEqual(Buffer.from([1, 2]));
    expect(finished).toEqual(["a", "c"]);
    expect(errors).toEqual([["broken", decodeError]]);
  });

  it("waits for tracks added after the queue drains when configured to stay open", async () => {
    const tracks = [createTrack("a")];
    const chunks: Buffer[] = [];
    const finished: string[] = [];
    let ended = false;

    const stream = new PcmStream({
      decoder: {
        decode: (path) =>
          Promise.resolve(path.endsWith("a.wav") ? Buffer.from([1]) : Buffer.from([2])),
      },
      nextTrack: () => tracks.shift(),
      onTrackFinished: (track) => finished.push(track.item.name),
      onTrackError: jest.fn(),
      waitForMoreTracks: true,
    });
    stream.on("end", () => {
      ended = true;
    });

    const waitForChunkCount = (count: number) =>
      new Promise<void>((resolve) => {
        if (chunks.length >= count) {
          resolve();
          return;
        }
        const onData = (chunk: Buffer) => {
          chunks.push(chunk);
          if (chunks.length >= count) {
            stream.off("data", onData);
            resolve();
          }
        };
        stream.on("data", onData);
      });

    await waitForChunkCount(1);
    await new Promise((resolve) => setImmediate(resolve));
    expect(ended).toBe(false);
    expect(finished).toEqual(["a"]);

    tracks.push(createTrack("b"));
    stream.notifyAvailable();
    await waitForChunkCount(2);

    expect(Buffer.concat(chunks)).toEqual(Buffer.from([1, 2]));
    expect(finished).toEqual(["a", "b"]);
    expect(ended).toBe(false);

    stream.destroy();
  });

  it("stops without starting another track if destroyed while decoding", async () => {
    let resolveDecode: ((buffer: Buffer) => void) | undefined;
    const nextTrack = jest.fn(() => createTrack("a"));
    const onTrackFinished = jest.fn();

    const stream = new PcmStream({
      decoder: {
        decode: () =>
          new Promise<Buffer>((resolve) => {
            resolveDecode = resolve;
          }),
      },
      nextTrack,
      onTrackFinished,
      onTrackError: jest.fn(),
    });

    const dataPromise = new Promise<void>((resolve) => stream.once("close", resolve));
    stream.read();
    await new Promise((resolve) => setImmediate(resolve));
    stream.destroy();
    resolveDecode?.(Buffer.from([1, 2]));
    await dataPromise;

    expect(nextTrack).toHaveBeenCalledTimes(1);
    expect(onTrackFinished).not.toHaveBeenCalled();
  });
});
