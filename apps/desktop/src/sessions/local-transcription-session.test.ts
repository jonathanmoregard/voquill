import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TranscribeAudioResult } from "../actions/transcribe.actions";
import { VAD_FRAME_SAMPLES } from "../utils/audio.utils";
import { LocalTranscriptionSession } from "./local-transcription-session";

type ChunkHandler = (event: { payload: { samples: number[] } }) => void;

const {
  detectSpeechProbabilitiesMock,
  listenMock,
  prepareModelMock,
  transcribeAudioMock,
  unlistenMock,
} = vi.hoisted(() => ({
  detectSpeechProbabilitiesMock: vi.fn(),
  listenMock: vi.fn(),
  prepareModelMock: vi.fn(),
  transcribeAudioMock: vi.fn(),
  unlistenMock: vi.fn(),
}));

vi.mock("@tauri-apps/api/event", () => ({ listen: listenMock }));

vi.mock("../actions/transcribe.actions", () => ({
  transcribeAudio: transcribeAudioMock,
}));

vi.mock("../actions/toast.actions", () => ({ showToast: vi.fn() }));

vi.mock("../sidecars", () => ({
  getLocalTranscriptionSidecarManager: () => ({
    prepareModel: prepareModelMock,
  }),
}));

vi.mock("../store", () => ({
  getAppState: () => ({
    settings: { aiTranscription: { modelSize: "base", device: "cpu" } },
  }),
}));

vi.mock("../utils/audio.utils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/audio.utils")>()),
  detectSpeechProbabilities: detectSpeechProbabilitiesMock,
}));

vi.mock("../utils/user.utils", () => ({ getMyUser: () => null }));

vi.mock("../utils/log.utils", () => ({
  getLogger: () => ({
    error: vi.fn(),
    info: vi.fn(),
    verbose: vi.fn(),
    warning: vi.fn(),
  }),
}));

const SAMPLE_RATE = 16_000;
const PAUSE_FRAMES = 16;
const MIN_SEGMENT_FRAMES = 94;
const SPEECH_LEVEL = 0.5;

const frames = (level: number, count: number): number[] =>
  Array.from({ length: count * VAD_FRAME_SAMPLES }, () => level);
const speech = (count: number) => frames(SPEECH_LEVEL, count);
const silence = (count: number) => frames(0, count);
const firstCutFrame = MIN_SEGMENT_FRAMES + PAUSE_FRAMES / 2;
const atFrame = (frame: number) => frame * VAD_FRAME_SAMPLES;

const transcribed = (text: string): TranscribeAudioResult => ({
  rawTranscript: text,
  warnings: [],
  metadata: { modelSize: "base", transcriptionMode: "local" },
});

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const transcribedSamples = (call: number): number[] =>
  Array.from(transcribeAudioMock.mock.calls[call]![0].samples as Float32Array);

let emitChunk: ChunkHandler;

const startRecording = async (): Promise<LocalTranscriptionSession> => {
  const session = new LocalTranscriptionSession();
  await session.onRecordingStart(SAMPLE_RATE);
  return session;
};

const record = (samples: number[]) => emitChunk({ payload: { samples } });

const finalize = (session: LocalTranscriptionSession, samples: number[]) =>
  session.finalize({ samples, sampleRate: SAMPLE_RATE });

describe("LocalTranscriptionSession", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    listenMock.mockImplementation(async (_event, handler: ChunkHandler) => {
      emitChunk = handler;
      return unlistenMock;
    });
    prepareModelMock.mockResolvedValue(undefined);
    detectSpeechProbabilitiesMock.mockImplementation(
      async (samples: Float32Array) =>
        Array.from(
          { length: Math.floor(samples.length / VAD_FRAME_SAMPLES) },
          (_, frame) =>
            (samples[frame * VAD_FRAME_SAMPLES] ?? 0) > 0 ? 0.9 : 0.05,
        ),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("warms the configured local model when recording starts", async () => {
    await startRecording();

    expect(prepareModelMock).toHaveBeenCalledWith({
      model: "base",
      preferGpu: false,
    });
  });

  it("transcribes a segment split at a pause while still recording", async () => {
    transcribeAudioMock.mockResolvedValue(transcribed("First part."));
    await startRecording();
    const audio = [
      ...speech(MIN_SEGMENT_FRAMES),
      ...silence(PAUSE_FRAMES),
      ...speech(10),
    ];

    record(audio);

    await vi.waitFor(() => expect(transcribeAudioMock).toHaveBeenCalledOnce());
    expect(transcribedSamples(0)).toEqual(
      audio.slice(0, atFrame(firstCutFrame)),
    );
    expect(transcribeAudioMock.mock.calls[0]![0].sampleRate).toBe(SAMPLE_RATE);
  });

  it("transcribes only the tail at release and joins the texts in order", async () => {
    transcribeAudioMock
      .mockResolvedValueOnce(transcribed("First part."))
      .mockResolvedValueOnce(transcribed("Second part."));
    const session = await startRecording();
    const audio = [
      ...speech(MIN_SEGMENT_FRAMES),
      ...silence(PAUSE_FRAMES),
      ...speech(10),
    ];
    record(audio);
    await vi.waitFor(() => expect(transcribeAudioMock).toHaveBeenCalledOnce());

    const result = await finalize(session, audio);

    expect(transcribeAudioMock).toHaveBeenCalledTimes(2);
    expect(transcribedSamples(1)).toEqual(audio.slice(atFrame(firstCutFrame)));
    expect(result.rawTranscript).toBe("First part. Second part.");
    expect(result.metadata).toMatchObject({
      modelSize: "base",
      transcriptionMode: "local",
    });
  });

  it("transcribes one segment at a time, in recording order", async () => {
    const firstSegment = deferred<TranscribeAudioResult>();
    transcribeAudioMock
      .mockReturnValueOnce(firstSegment.promise)
      .mockResolvedValueOnce(transcribed("two"))
      .mockResolvedValueOnce(transcribed("three"));
    const session = await startRecording();
    const firstChunk = [
      ...speech(MIN_SEGMENT_FRAMES),
      ...silence(PAUSE_FRAMES),
      ...speech(10),
    ];
    const secondChunk = [
      ...speech(MIN_SEGMENT_FRAMES),
      ...silence(PAUSE_FRAMES),
      ...speech(5),
    ];
    record(firstChunk);
    await vi.waitFor(() => expect(transcribeAudioMock).toHaveBeenCalledOnce());

    record(secondChunk);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(transcribeAudioMock).toHaveBeenCalledOnce();

    firstSegment.resolve(transcribed("one"));
    await vi.waitFor(() =>
      expect(transcribeAudioMock).toHaveBeenCalledTimes(2),
    );
    const audio = [...firstChunk, ...secondChunk];
    const secondCut =
      atFrame(firstCutFrame) +
      atFrame(PAUSE_FRAMES / 2 + 10 + MIN_SEGMENT_FRAMES + PAUSE_FRAMES / 2);
    expect(transcribedSamples(1)).toEqual(
      audio.slice(atFrame(firstCutFrame), secondCut),
    );

    const result = await finalize(session, audio);

    expect(transcribedSamples(2)).toEqual(audio.slice(secondCut));
    expect(result.rawTranscript).toBe("one two three");
  });

  it("discards earlier segments and transcribes the whole clip when a later segment failed", async () => {
    transcribeAudioMock
      .mockResolvedValueOnce(transcribed("one"))
      .mockRejectedValueOnce(new Error("whisper crashed"))
      .mockResolvedValueOnce(transcribed("Whole clip."));
    const session = await startRecording();
    const chunk = [
      ...speech(MIN_SEGMENT_FRAMES),
      ...silence(PAUSE_FRAMES),
      ...speech(10),
    ];
    record(chunk);
    await vi.waitFor(() => expect(transcribeAudioMock).toHaveBeenCalledOnce());
    record(chunk);
    await vi.waitFor(() =>
      expect(transcribeAudioMock).toHaveBeenCalledTimes(2),
    );
    const audio = [...chunk, ...chunk];

    const result = await finalize(session, audio);

    expect(transcribeAudioMock).toHaveBeenCalledTimes(3);
    expect(transcribedSamples(2)).toEqual(audio);
    expect(result.rawTranscript).toBe("Whole clip.");
  });

  it("transcribes the whole clip at release when a segment failed", async () => {
    transcribeAudioMock
      .mockRejectedValueOnce(new Error("whisper crashed"))
      .mockResolvedValueOnce(transcribed("Whole clip."));
    const session = await startRecording();
    const audio = [
      ...speech(MIN_SEGMENT_FRAMES),
      ...silence(PAUSE_FRAMES),
      ...speech(10),
    ];
    record(audio);
    await vi.waitFor(() => expect(transcribeAudioMock).toHaveBeenCalledOnce());

    const result = await finalize(session, audio);

    expect(transcribeAudioMock).toHaveBeenCalledTimes(2);
    expect(transcribedSamples(1)).toEqual(audio);
    expect(result.rawTranscript).toBe("Whole clip.");
  });

  it("transcribes the whole clip when the tail fails", async () => {
    transcribeAudioMock
      .mockResolvedValueOnce(transcribed("First part."))
      .mockRejectedValueOnce(new Error("whisper crashed"))
      .mockResolvedValueOnce(transcribed("Whole clip."));
    const session = await startRecording();
    const audio = [
      ...speech(MIN_SEGMENT_FRAMES),
      ...silence(PAUSE_FRAMES),
      ...speech(10),
    ];
    record(audio);
    await vi.waitFor(() => expect(transcribeAudioMock).toHaveBeenCalledOnce());

    const result = await finalize(session, audio);

    expect(transcribedSamples(2)).toEqual(audio);
    expect(result.rawTranscript).toBe("Whole clip.");
  });

  it("transcribes the whole clip when the streamed audio diverges from the recording", async () => {
    transcribeAudioMock
      .mockResolvedValueOnce(transcribed("First part."))
      .mockResolvedValueOnce(transcribed("Whole clip."));
    const session = await startRecording();
    const streamed = [
      ...speech(MIN_SEGMENT_FRAMES),
      ...silence(PAUSE_FRAMES),
      ...speech(10),
    ];
    record(streamed);
    await vi.waitFor(() => expect(transcribeAudioMock).toHaveBeenCalledOnce());
    const recorded = [...silence(1), ...streamed];

    const result = await finalize(session, recorded);

    expect(transcribedSamples(1)).toEqual(recorded);
    expect(result.rawTranscript).toBe("Whole clip.");
  });

  it("transcribes a clip without a pause once, whole, at release", async () => {
    transcribeAudioMock.mockResolvedValue(transcribed("Short."));
    const session = await startRecording();
    const audio = speech(MIN_SEGMENT_FRAMES * 2);
    record(audio);

    const result = await finalize(session, audio);

    expect(transcribeAudioMock).toHaveBeenCalledOnce();
    expect(transcribedSamples(0)).toEqual(audio);
    expect(result.rawTranscript).toBe("Short.");
  });

  it("retries the whole clip once and reports failure so the audio is kept", async () => {
    vi.useFakeTimers();
    transcribeAudioMock.mockRejectedValue(new Error("whisper crashed"));
    const session = await startRecording();
    const audio = speech(20);
    record(audio);

    const resultPromise = finalize(session, audio);
    await vi.advanceTimersByTimeAsync(2_000);
    const result = await resultPromise;

    expect(transcribeAudioMock).toHaveBeenCalledTimes(2);
    expect(result.rawTranscript).toBeNull();
    expect(result.warnings).toEqual([
      "Transcription failed: Error: whisper crashed",
    ]);
  });

  it("drops segments of an aborted recording from the next one", async () => {
    const staleSegment = deferred<TranscribeAudioResult>();
    transcribeAudioMock
      .mockReturnValueOnce(staleSegment.promise)
      .mockResolvedValueOnce(transcribed("Fresh."));
    const aborted = await startRecording();
    record([
      ...speech(MIN_SEGMENT_FRAMES),
      ...silence(PAUSE_FRAMES),
      ...speech(10),
    ]);
    await vi.waitFor(() => expect(transcribeAudioMock).toHaveBeenCalledOnce());
    aborted.cleanup();

    const session = await startRecording();
    staleSegment.resolve(transcribed("Stale."));
    const audio = speech(20);
    record(audio);
    const result = await finalize(session, audio);

    expect(transcribedSamples(1)).toEqual(audio);
    expect(result.rawTranscript).toBe("Fresh.");
  });

  it("stops listening for audio when finalized", async () => {
    transcribeAudioMock.mockResolvedValue(transcribed("Short."));
    const session = await startRecording();
    const audio = speech(20);
    record(audio);

    await finalize(session, audio);

    expect(unlistenMock).toHaveBeenCalled();
  });
});
