import OpenAI, { APIError } from "openai";
import { createReadStream } from "fs";
import { getPreferenceValues } from "@raycast/api";
import { ErrorTypes, Preferences, DetailedTranscriptionResult } from "../types";
import { handleOpenAIError } from "./errors";
import { loadTranscriptionContext } from "./prompts";
import { fixWavHeader } from "./audio";

interface OpenAITranscription {
  text: string;
}

export async function transcribeAudioDetailed(
  filePath: string,
): Promise<DetailedTranscriptionResult> {
  const preferences = getPreferenceValues<Preferences>();

  if (!preferences.openaiApiKey) {
    throw new Error(ErrorTypes.OPENAI_API_KEY_MISSING);
  }

  const openai = new OpenAI({
    apiKey: preferences.openaiApiKey,
    baseURL: preferences.baseURL || "https://api.openai.com/v1",
  });

  let audioFile: ReturnType<typeof createReadStream> | undefined;

  try {
    // Recorded WAVs can carry placeholder chunk sizes that stricter decoders
    // (e.g. gpt-4o-transcribe) reject; ensure the header is correct first.
    await fixWavHeader(filePath);

    audioFile = createReadStream(filePath);

    const transcription = await createTranscription(
      openai,
      audioFile,
      preferences,
    );

    // Since we always use text format, response will be a string
    if (typeof transcription === "string") {
      return {
        text: transcription.trim(),
        format: "text",
      };
    }

    if (typeof transcription === "object" && transcription !== null) {
      return {
        text: (transcription as OpenAITranscription).text?.trim() || "",
        format: "text",
      };
    }

    throw new Error("Unexpected response format from OpenAI");
  } catch (error) {
    if (error instanceof APIError) {
      console.error("OpenAI transcription APIError:", {
        status: error.status,
        code: error.code,
        type: error.type,
        param: error.param,
        message: error.message,
        body: error.error,
        requestModel: preferences.model || "whisper-1",
        baseURL: preferences.baseURL || "https://api.openai.com/v1",
        language: preferences.language,
        temperature: preferences.temperature,
      });
    } else {
      console.error("OpenAI transcription error:", error);
    }
    handleOpenAIError(error);
    throw error;
  } finally {
    if (audioFile) {
      audioFile.destroy();
    }
  }
}

export async function transcribeAudio(filePath: string): Promise<string> {
  const result = await transcribeAudioDetailed(filePath);
  return result.text;
}

async function createTranscription(
  openai: OpenAI,
  audioFile: ReturnType<typeof createReadStream>,
  preferences: Preferences,
) {
  const rawTemperature = preferences.temperature ?? 0;
  const temperature = Math.max(0, Math.min(1, rawTemperature));
  const lang =
    preferences.language === "auto" ? undefined : preferences.language;
  const transcriptionContext = await loadTranscriptionContext(
    preferences.promptFile,
  );

  return openai.audio.transcriptions.create({
    file: audioFile,
    model: preferences.model || "whisper-1",
    language: lang,
    prompt: transcriptionContext,
    response_format: "text",
    temperature: temperature,
  });
}
