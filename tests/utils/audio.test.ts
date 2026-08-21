import { tmpdir } from "os";
import { join } from "path";
import { readFile, writeFile, unlink, stat } from "fs/promises";

// audio.ts transitively imports constants.ts, which needs @raycast/api's
// `environment`; stub it (virtual, since the package does not resolve under
// ts-jest) so the module loads in the Node test environment.
jest.mock("@raycast/api", () => ({ environment: { supportPath: "/tmp" } }), {
  virtual: true,
});

import { fixWavHeader } from "../../src/utils/audio";

// Builds a minimal PCM WAV. `riffSize`/`dataSize` override the header size
// fields so we can inject the streaming placeholder SoX leaves behind.
function buildWav(
  dataBytes: Buffer,
  overrides: {
    riffSize?: number;
    dataSize?: number;
    extraChunk?: boolean;
  } = {},
): Buffer {
  const extra = overrides.extraChunk
    ? (() => {
        const payload = Buffer.from("meta");
        const chunk = Buffer.alloc(8 + payload.length);
        chunk.write("LIST", 0, "ascii");
        chunk.writeUInt32LE(payload.length, 4);
        payload.copy(chunk, 8);
        return chunk;
      })()
    : Buffer.alloc(0);

  const fmt = Buffer.alloc(24);
  fmt.write("fmt ", 0, "ascii");
  fmt.writeUInt32LE(16, 4);
  fmt.writeUInt16LE(1, 8); // PCM
  fmt.writeUInt16LE(1, 10); // mono
  fmt.writeUInt32LE(16000, 12); // sample rate
  fmt.writeUInt32LE(32000, 16); // byte rate
  fmt.writeUInt16LE(2, 20); // block align
  fmt.writeUInt16LE(16, 22); // bits per sample

  const dataHeader = Buffer.alloc(8);
  dataHeader.write("data", 0, "ascii");
  dataHeader.writeUInt32LE(overrides.dataSize ?? dataBytes.length, 4);

  const body = Buffer.concat([fmt, extra, dataHeader, dataBytes]);

  const riff = Buffer.alloc(12);
  riff.write("RIFF", 0, "ascii");
  riff.writeUInt32LE(overrides.riffSize ?? 4 + body.length, 4);
  riff.write("WAVE", 8, "ascii");

  return Buffer.concat([riff, body]);
}

describe("fixWavHeader", () => {
  const path = join(tmpdir(), `fixwav-test-${process.pid}-${Date.now()}.wav`);
  const audio = Buffer.from([0x13, 0x00, 0x23, 0x00, 0x24, 0x00, 0x26, 0x00]);

  afterEach(async () => {
    await unlink(path).catch(() => undefined);
  });

  test("rewrites placeholder chunk sizes to the real length", async () => {
    // The bug: SoX writes a ~2GB placeholder into both size fields.
    const wav = buildWav(audio, {
      riffSize: 0x7fffffff,
      dataSize: 0x7fffffff,
    });
    await writeFile(path, wav);

    await fixWavHeader(path);

    const fixed = await readFile(path);
    const fileSize = (await stat(path)).size;
    expect(fixed.readUInt32LE(4)).toBe(fileSize - 8); // RIFF size
    expect(fixed.readUInt32LE(40)).toBe(audio.length); // data size
  });

  test("is idempotent on an already-correct file", async () => {
    const wav = buildWav(audio);
    await writeFile(path, wav);

    await fixWavHeader(path);
    const first = await readFile(path);
    await fixWavHeader(path);
    const second = await readFile(path);

    expect(second.equals(first)).toBe(true);
    expect(second.equals(wav)).toBe(true);
  });

  test("locates data when other chunks precede it", async () => {
    const wav = buildWav(audio, {
      riffSize: 0x7fffffff,
      dataSize: 0x7fffffff,
      extraChunk: true,
    });
    await writeFile(path, wav);

    await fixWavHeader(path);

    const fixed = await readFile(path);
    const dataOffset = fixed.indexOf("data", 12, "ascii");
    expect(fixed.readUInt32LE(dataOffset + 4)).toBe(audio.length);
  });

  test("leaves non-WAV files untouched", async () => {
    const original = Buffer.from("not a wav file at all, just some bytes here");
    await writeFile(path, original);

    await fixWavHeader(path);

    const after = await readFile(path);
    expect(after.equals(original)).toBe(true);
  });

  test("returns without throwing on a file too small for a header", async () => {
    await writeFile(path, Buffer.from("RIFF"));
    await expect(fixWavHeader(path)).resolves.toBeUndefined();
  });
});
