import { spawn } from "child_process";
import { readdir, stat, access, mkdir, unlink, open } from "fs/promises";
import { join } from "path";
import {
  TEMP_DIRECTORY,
  RECORDING_FORMAT,
  RECORDING_SAMPLE_RATE,
  RECORDING_CHANNELS,
  RECORDING_BITS,
  SOX_PATHS,
  MIN_AUDIO_SIZE_BYTES,
  MAX_AUDIO_SIZE_BYTES,
} from "../constants";
import { ErrorTypes, AudioValidationResult, TranscriptionFile } from "../types";

export async function ensureTempDirectory(): Promise<string> {
  try {
    await access(TEMP_DIRECTORY);
    return TEMP_DIRECTORY;
  } catch (error) {
    try {
      await mkdir(TEMP_DIRECTORY, { recursive: true });
      return TEMP_DIRECTORY;
    } catch (mkdirError) {
      console.error("Cannot create temp directory:", mkdirError);
      throw new Error(`Could not create temp directory: ${TEMP_DIRECTORY}`);
    }
  }
}

export function generateAudioFilename(): string {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  return `recording-${timestamp}.${RECORDING_FORMAT}`;
}

function isValidExecutablePath(path: string): boolean {
  // Only allow absolute paths or simple binary names without path traversal
  if (path.includes("..") || path.includes("~")) {
    return false;
  }

  // Allow absolute paths starting with / or simple binary names
  return path.startsWith("/") || !path.includes("/");
}

export async function checkSoxInstalled(): Promise<string | null> {
  for (const soxPath of SOX_PATHS) {
    // Validate the path before attempting to execute
    if (!isValidExecutablePath(soxPath)) {
      console.warn(`Skipping invalid sox path: ${soxPath}`);
      continue;
    }

    try {
      const sox = spawn(soxPath, ["--version"]);
      await new Promise<void>((resolve, reject) => {
        sox.on("close", (code) => {
          if (code === 0) resolve();
          else reject();
        });
        sox.on("error", reject);
      });
      return soxPath;
    } catch {
      continue;
    }
  }
  return null;
}

export function buildSoxCommand(outputPath: string, soxPath: string): string[] {
  // Validate the sox path before building the command
  if (!isValidExecutablePath(soxPath)) {
    throw new Error(`Invalid sox executable path: ${soxPath}`);
  }

  return [
    soxPath,
    "-d",
    "-t",
    RECORDING_FORMAT,
    "-r",
    RECORDING_SAMPLE_RATE.toString(),
    "-c",
    RECORDING_CHANNELS.toString(),
    "-b",
    RECORDING_BITS.toString(),
    outputPath,
  ];
}

/**
 * Rewrites the RIFF and `data` chunk size fields of a WAV file to their real
 * values.
 *
 * When SoX records from the live device (`-d`) the final length is unknown, so
 * it writes a streaming placeholder (~0x7FFFFFFF) into both size fields and,
 * because we stop it with SIGINT, never seeks back to patch them. whisper-1
 * ignores the header and reads to EOF, but the stricter gpt-4o-transcribe
 * decoder trusts the bogus ~2GB size and rejects the file with
 * "This model does not support the format you provided". Patching the two size
 * fields to match the actual file size makes the WAV spec-compliant for every
 * model. The operation is idempotent and safe to run on already-correct files.
 */
export async function fixWavHeader(filePath: string): Promise<void> {
  const { size: fileSize } = await stat(filePath);
  if (fileSize < 44) {
    return;
  }

  const handle = await open(filePath, "r+");
  try {
    const headerSize = Math.min(fileSize, 65536);
    const header = new Uint8Array(headerSize);
    await handle.read(header, 0, headerSize, 0);
    const view = new DataView(header.buffer);
    const ascii = (start: number) =>
      String.fromCharCode(...header.subarray(start, start + 4));

    if (ascii(0) !== "RIFF" || ascii(8) !== "WAVE") {
      return;
    }

    // Walk the chunk list to find `data`. Chunks before it (e.g. `fmt `) carry
    // reliable sizes; only RIFF/data hold the streaming placeholder.
    let offset = 12;
    let dataSizeFieldOffset = -1;
    let dataStart = -1;
    while (offset + 8 <= header.length) {
      const chunkSize = view.getUint32(offset + 4, true);
      if (ascii(offset) === "data") {
        dataSizeFieldOffset = offset + 4;
        dataStart = offset + 8;
        break;
      }
      offset += 8 + chunkSize + (chunkSize % 2); // Chunks are word-aligned.
    }

    if (dataSizeFieldOffset < 0) {
      return;
    }

    const riffSize = fileSize - 8;
    const dataSize = fileSize - dataStart;

    if (
      view.getUint32(4, true) === riffSize &&
      view.getUint32(dataSizeFieldOffset, true) === dataSize
    ) {
      return; // Already correct; idempotent.
    }

    const buf = new Uint8Array(4);
    const bufView = new DataView(buf.buffer);
    bufView.setUint32(0, riffSize, true);
    await handle.write(buf, 0, 4, 4);
    bufView.setUint32(0, dataSize, true);
    await handle.write(buf, 0, 4, dataSizeFieldOffset);
  } finally {
    await handle.close();
  }
}

export async function validateAudioFile(
  filePath: string,
): Promise<AudioValidationResult> {
  try {
    await access(filePath);
  } catch {
    return { isValid: false, error: ErrorTypes.AUDIO_NOT_FOUND };
  }

  try {
    const stats = await stat(filePath);
    if (stats.size < MIN_AUDIO_SIZE_BYTES) {
      return { isValid: false, error: ErrorTypes.AUDIO_TOO_SHORT };
    }
    if (stats.size > MAX_AUDIO_SIZE_BYTES) {
      return { isValid: false, error: ErrorTypes.AUDIO_TOO_LARGE };
    }
  } catch {
    return { isValid: false, error: ErrorTypes.AUDIO_INVALID };
  }

  const soxPath = await checkSoxInstalled();
  if (soxPath) {
    try {
      const sox = spawn(soxPath, [filePath, "-n", "stat"]);
      await new Promise<void>((resolve, reject) => {
        sox.on("close", (code) => {
          if (code === 0) resolve();
          else reject();
        });
        sox.on("error", reject);
      });
    } catch {
      return { isValid: false, error: ErrorTypes.AUDIO_INVALID };
    }
  }

  return { isValid: true };
}

export async function getAudioDuration(filePath: string): Promise<number> {
  const soxPath = await checkSoxInstalled();

  if (soxPath) {
    try {
      const sox = spawn(soxPath, [filePath, "-n", "stat"]);
      let output = "";
      const MAX_BUFFER_SIZE = 5 * 1024 * 1024; // 5MB limit

      await new Promise<void>((resolve, reject) => {
        sox.stdout.on("data", (data) => {
          if (output.length + data.length > MAX_BUFFER_SIZE) {
            sox.kill();
            reject(new Error("Sox output exceeded maximum buffer size"));
            return;
          }
          output += data.toString();
        });

        sox.on("close", (code) => {
          if (code === 0) resolve();
          else reject();
        });
        sox.on("error", reject);
      });

      const match = output.match(/Length \(seconds\):\s+([0-9.]+)/);
      if (match) {
        return parseFloat(match[1]);
      }
    } catch {
      // Fall back to file size estimation
    }
  }

  // Fallback: estimate duration from file size
  try {
    const stats = await stat(filePath);
    const bytesPerSecond =
      (RECORDING_SAMPLE_RATE * RECORDING_CHANNELS * RECORDING_BITS) / 8;
    return stats.size / bytesPerSecond;
  } catch (error) {
    console.warn(`Failed to get duration for ${filePath}:`, error);
    return 0;
  }
}

export async function listAudioFiles(
  directory: string,
): Promise<TranscriptionFile[]> {
  try {
    const files = await readdir(directory);
    const audioFiles = files.filter((file) =>
      file.endsWith(`.${RECORDING_FORMAT}`),
    );

    const transcriptionFiles: TranscriptionFile[] = [];

    for (const file of audioFiles) {
      try {
        const filePath = join(directory, file);
        const stats = await stat(filePath);
        const duration = await getAudioDuration(filePath);

        transcriptionFiles.push({
          id: `${stats.birthtime.getTime()}_${file}`,
          filePath,
          fileName: file,
          recordedAt: stats.birthtime,
          duration,
          sizeInBytes: stats.size,
          wordCount: 0,
          transcription: null,
        });
      } catch (error) {
        console.warn(`Failed to process audio file ${file}:`, error);
        continue;
      }
    }

    return transcriptionFiles.sort(
      (a, b) => b.recordedAt.getTime() - a.recordedAt.getTime(),
    );
  } catch (error) {
    console.error("Failed to list audio files:", error);
    return [];
  }
}

export async function cleanupTempFiles(
  maxAgeHours: number = 24,
): Promise<void> {
  try {
    const files = await listAudioFiles(TEMP_DIRECTORY);
    const now = new Date();

    for (const file of files) {
      const fileAge = now.getTime() - file.recordedAt.getTime();
      const maxAgeMs = maxAgeHours * 60 * 60 * 1000;

      if (fileAge > maxAgeMs) {
        try {
          await unlink(file.filePath);
        } catch (error) {
          console.warn(`Failed to delete old file ${file.filePath}:`, error);
        }
      }
    }
  } catch (error) {
    console.error("Failed to cleanup temp files:", error);
  }
}
