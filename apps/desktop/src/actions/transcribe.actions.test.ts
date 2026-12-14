import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BatchTranscriptionSession } from "../sessions/batch-transcription-session";
import { INCOMPLETE_TRANSCRIPT_WARNING } from "../utils/transcribe.utils";
import { storeTranscription, transcribeAudio } from "./transcribe.actions";

const {
  addWordsToCurrentUserMock,
  buildPromptMock,
  createTranscriptionMock,
  getAppStateMock,
  invokeMock,
  logMock,
  produceAppStateMock,
  providerTranscribeMock,
  purgeStaleAudioMock,
  warningMock,
} = vi.hoisted(() => ({
  addWordsToCurrentUserMock: vi.fn(),
  buildPromptMock: vi.fn(),
  createTranscriptionMock: vi.fn(),
  getAppStateMock: vi.fn(),
  invokeMock: vi.fn(),
  logMock: vi.fn(),
  produceAppStateMock: vi.fn(),
  providerTranscribeMock: vi.fn(),
  purgeStaleAudioMock: vi.fn(),
  warningMock: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
}));

vi.mock("../repos", () => ({
  getGenerateTextRepo: vi.fn(),
  getTranscribeAudioRepo: () => ({
    repo: { transcribeAudio: providerTranscribeMock },
    apiKeyId: null,
    warnings: [],
  }),
  getTranscriptionRepo: () => ({
    createTranscription: createTranscriptionMock,
    purgeStaleAudio: purgeStaleAudioMock,
  }),
}));

vi.mock("../store", () => ({
  getAppState: getAppStateMock,
  produceAppState: produceAppStateMock,
}));

vi.mock("../utils/id.utils", () => ({
  createId: () => "transcription-id",
}));

vi.mock("../utils/log.utils", () => ({
  getLogger: () => ({
    error: logMock,
    info: logMock,
    verbose: logMock,
    warning: warningMock,
  }),
}));

vi.mock("../utils/user.utils", () => ({
  getMyEffectiveUserId: () => "user-id",
  getMyUser: () => null,
  loadMyEffectiveDictationLanguage: async () => "en",
}));

vi.mock("../utils/prompt.utils", () => ({
  buildLocalizedTranscriptionPrompt: () => buildPromptMock() ?? "",
  collectDictionaryEntries: () => [],
}));

vi.mock("./toast.actions", () => ({
  showToast: vi.fn(),
}));

vi.mock("./app.actions", () => ({
  showErrorSnackbar: vi.fn(),
}));

vi.mock("./user.actions", () => ({
  addWordsToCurrentUser: addWordsToCurrentUserMock,
}));

const audio = {
  samples: [0.1, -0.1],
  sampleRate: 48_000,
};

const audioSnapshot = {
  filePath: "/app-data/transcription-audio/transcription-id.wav",
  durationMs: 1,
};

const createInput = (rawTranscript: string | null, warnings: string[]) => ({
  audio,
  rawTranscript,
  sanitizedTranscript: rawTranscript,
  transcript: rawTranscript,
  transcriptionMetadata: {},
  postProcessMetadata: {},
  warnings,
});

describe("storeTranscription", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    const state = {
      userPrefs: {
        incognitoModeEnabled: false,
        incognitoModeIncludeInStats: false,
      },
      transcriptionById: {},
      transcriptions: { transcriptionIds: [] },
    };
    getAppStateMock.mockReturnValue(state);
    produceAppStateMock.mockImplementation((producer) => producer(state));
    invokeMock.mockResolvedValue(audioSnapshot);
    createTranscriptionMock.mockImplementation(async (transcription) =>
      Promise.resolve(transcription),
    );
    purgeStaleAudioMock.mockResolvedValue([]);
    addWordsToCurrentUserMock.mockResolvedValue(undefined);
  });

  it("saves audio and a failed history record for a failed transcription", async () => {
    await storeTranscription(
      createInput(null, ["Transcription failed: Error: Connection error"]),
    );

    expect(invokeMock).toHaveBeenCalledWith("store_transcription_audio", {
      id: "transcription-id",
      samples: audio.samples,
      sampleRate: audio.sampleRate,
    });
    expect(createTranscriptionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "transcription-id",
        transcript: "[Transcription Failed]",
        audio: audioSnapshot,
      }),
    );
  });

  it("saves audio and a normal history record for a successful transcription", async () => {
    await storeTranscription(createInput("Transcript", []));

    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(createTranscriptionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "transcription-id",
        transcript: "Transcript",
        audio: audioSnapshot,
      }),
    );
  });
});

describe("transcribeAudio speech gate", () => {
  const sampleRate = 16_000;
  const samples = Float32Array.from(
    { length: sampleRate },
    (_, index) => 0.01 * Math.sin(index / 10),
  );

  beforeEach(() => {
    vi.resetAllMocks();
    getAppStateMock.mockReturnValue({
      settings: { aiTranscription: { modelSize: null } },
    });
    providerTranscribeMock.mockResolvedValue({ text: "hello", metadata: {} });
  });

  it("skips the provider when the VAD finds no speech", async () => {
    invokeMock.mockResolvedValueOnce([0.01, 0.02, 0.05, 0.01]);

    const result = await transcribeAudio({ samples, sampleRate });

    expect(providerTranscribeMock).not.toHaveBeenCalled();
    expect(result.rawTranscript).toBe("");
  });

  it("skips the provider for a silent piece of a longer clip", async () => {
    invokeMock.mockResolvedValueOnce([0.01, 0.02, 0.05, 0.01]);

    const result = await transcribeAudio({
      samples,
      sampleRate,
      partOfLongerClip: true,
    });

    expect(providerTranscribeMock).not.toHaveBeenCalled();
    expect(result.rawTranscript).toBe("");
  });

  it("sends the original audio to the provider when the VAD finds speech", async () => {
    invokeMock.mockResolvedValueOnce([0.01, 0.8, 0.9, 0.95, 0.9, 0.02]);

    const result = await transcribeAudio({ samples, sampleRate });

    expect(providerTranscribeMock).toHaveBeenCalledWith(
      expect.objectContaining({ samples, sampleRate }),
    );
    expect(result.rawTranscript).toBe("hello");
  });

  it("transcribes anyway when speech detection fails", async () => {
    invokeMock.mockRejectedValueOnce("VAD model missing");

    const result = await transcribeAudio({ samples, sampleRate });

    expect(providerTranscribeMock).toHaveBeenCalled();
    expect(result.rawTranscript).toBe("hello");
    expect(warningMock).toHaveBeenCalledWith(
      expect.stringContaining("VAD model missing"),
    );
  });

  it("does not run the VAD when the device produced no signal", async () => {
    const result = await transcribeAudio({
      samples: new Float32Array(sampleRate),
      sampleRate,
    });

    expect(invokeMock).not.toHaveBeenCalled();
    expect(providerTranscribeMock).not.toHaveBeenCalled();
    expect(result.rawTranscript).toBe("");
  });
});

describe("transcribeAudio length check", () => {
  const sampleRate = 16_000;
  const tenSeconds = Float32Array.from(
    { length: sampleRate * 10 },
    (_, index) => 0.01 * Math.sin(index / 10),
  );

  beforeEach(() => {
    vi.resetAllMocks();
    getAppStateMock.mockReturnValue({
      settings: { aiTranscription: { modelSize: null } },
    });
    invokeMock.mockResolvedValue([0.9, 0.9, 0.9, 0.9]);
    providerTranscribeMock.mockResolvedValue({
      text: "So here are five words.",
      metadata: {},
    });
  });

  it("flags a clip whose transcript is too short to be complete", async () => {
    const result = await transcribeAudio({ samples: tenSeconds, sampleRate });

    expect(result.warnings).toEqual([INCOMPLETE_TRANSCRIPT_WARNING]);
  });

  it("leaves the length of part of a longer clip to the caller", async () => {
    const result = await transcribeAudio({
      samples: tenSeconds,
      sampleRate,
      partOfLongerClip: true,
    });

    expect(result.rawTranscript).toBe("So here are five words.");
    expect(result.warnings).toEqual([]);
  });
});

describe("transcribeAudio backend and hallucination guard", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const sampleRate = 16_000;
  const samples = Float32Array.from(
    { length: sampleRate },
    (_, index) => 0.01 * Math.sin(index / 10),
  );
  const glossaryEcho = "Claude Code Voquill";

  beforeEach(() => {
    vi.resetAllMocks();
    getAppStateMock.mockReturnValue({
      settings: { aiTranscription: { modelSize: null } },
    });
    buildPromptMock.mockReturnValue(`Glossary: ${glossaryEcho}`);
    invokeMock.mockResolvedValue([0.9, 0.9, 0.9, 0.9]);
    providerTranscribeMock.mockResolvedValue({ text: "hello", metadata: {} });
  });

  it("transcribes with the backend the caller bound instead of the current one", async () => {
    const boundTranscribe = vi.fn().mockResolvedValue({
      text: "bound",
      metadata: {},
    });

    const result = await transcribeAudio({
      samples,
      sampleRate,
      transcriber: {
        repo: { transcribeAudio: boundTranscribe },
        apiKeyId: "bound-key",
        warnings: [],
      } as never,
    });

    expect(providerTranscribeMock).not.toHaveBeenCalled();
    expect(result.rawTranscript).toBe("bound");
    expect(result.metadata.transcriptionApiKeyId).toBe("bound-key");
  });

  it("rejects a transcript that echoes the prompt but not a clip without speech", async () => {
    providerTranscribeMock.mockResolvedValue({
      text: glossaryEcho,
      metadata: {},
    });

    const echo = transcribeAudio({ samples, sampleRate });
    await expect(echo).rejects.toThrow("echoing the transcription prompt");
    invokeMock.mockResolvedValueOnce([0.01, 0.02]);
    const silent = await transcribeAudio({ samples, sampleRate });

    expect(silent.rawTranscript).toBe("");
  });

  it("fails a whole clip whose transcript echoes the prompt, so its audio is kept", async () => {
    vi.useFakeTimers();
    providerTranscribeMock.mockResolvedValue({
      text: glossaryEcho,
      metadata: {},
    });

    const finalized = new BatchTranscriptionSession().finalize({
      samples,
      sampleRate,
    });
    await vi.advanceTimersByTimeAsync(2_000);
    const result = await finalized;

    expect(result.rawTranscript).toBeNull();
  });

  it("keeps the text of a discarded transcript out of the error and the log", async () => {
    providerTranscribeMock.mockResolvedValue({
      text: glossaryEcho,
      metadata: {},
    });

    const error = await transcribeAudio({ samples, sampleRate }).catch(
      (reason: unknown) => reason,
    );

    const logged = [...warningMock.mock.calls, ...logMock.mock.calls].map(
      (args) => args.map(String).join(" "),
    );
    expect(String(error)).not.toContain(glossaryEcho);
    expect(logged.some((line) => line.includes(glossaryEcho))).toBe(false);
  });
});
