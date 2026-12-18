import SoundDecoder from "../SoundDecoder";

describe("SoundDecoder", () => {
  it("caches decoded sounds and reuses prefetched results", async () => {
    const decodeFunction = jest.fn((_path: string, _signal: AbortSignal) =>
      Promise.resolve(Buffer.from([1, 2]))
    );
    const decoder = new SoundDecoder(decodeFunction);

    const first = await decoder.decode("a.wav");
    const second = await decoder.decode("a.wav");
    decoder.prefetch("a.wav");

    expect(first).toBe(second);
    expect(decodeFunction).toHaveBeenCalledTimes(1);
  });

  it("shares an in-flight decode between prefetch and decode", async () => {
    let resolveDecode: ((buffer: Buffer) => void) | undefined;
    const decodeFunction = jest.fn(
      (_path: string, _signal: AbortSignal) =>
        new Promise<Buffer>((resolve) => {
          resolveDecode = resolve;
        })
    );
    const decoder = new SoundDecoder(decodeFunction);

    decoder.prefetch("a.wav");
    const pending = decoder.decode("a.wav");
    expect(decodeFunction).toHaveBeenCalledTimes(1);

    resolveDecode?.(Buffer.from([3, 4]));
    expect(await pending).toEqual(Buffer.from([3, 4]));
  });

  it("retries a prefetch failure when the sound is actually decoded", async () => {
    const decodeFunction = jest.fn((_path: string, _signal: AbortSignal) =>
      Promise.resolve(Buffer.from([5]))
    );
    decodeFunction.mockRejectedValueOnce(new Error("temporary failure"));
    const decoder = new SoundDecoder(decodeFunction);

    decoder.prefetch("a.wav");
    await new Promise((resolve) => setImmediate(resolve));

    await expect(decoder.decode("a.wav")).resolves.toEqual(Buffer.from([5]));
    expect(decodeFunction).toHaveBeenCalledTimes(2);
  });

  it("evicts least recently used sounds when over the cache limit", async () => {
    const decodeFunction = jest.fn((path: string, _signal: AbortSignal) =>
      Promise.resolve(Buffer.alloc(4, path.charCodeAt(0)))
    );
    const decoder = new SoundDecoder(decodeFunction, 8);

    await decoder.decode("a");
    await decoder.decode("b");
    await decoder.decode("c");

    expect(decodeFunction).toHaveBeenCalledTimes(3);

    await decoder.decode("b");
    expect(decodeFunction).toHaveBeenCalledTimes(3);

    await decoder.decode("a");
    expect(decodeFunction).toHaveBeenCalledTimes(4);
  });

  it("aborts decoding and rejects new work after disposal", async () => {
    let receivedSignal: AbortSignal | undefined;
    const decodeFunction = jest.fn(
      (_path: string, signal: AbortSignal) =>
        new Promise<Buffer>((_resolve, reject) => {
          receivedSignal = signal;
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        })
    );
    const decoder = new SoundDecoder(decodeFunction);

    decoder.prefetch("a.wav");
    expect(receivedSignal?.aborted).toBe(false);

    decoder.dispose();
    expect(receivedSignal?.aborted).toBe(true);
    await expect(decoder.decode("a.wav")).rejects.toThrow("disposed");
  });
});
