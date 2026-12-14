import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TranscribeAudioResult } from "../actions/transcribe.actions";
import { SEGMENT_MIN_MS, VAD_FRAME_SAMPLES } from "../utils/audio.utils";
import { INCOMPLETE_TRANSCRIPT_WARNING } from "../utils/transcribe.utils";
import { LocalTranscriptionSession } from "./local-transcription-session";

type ChunkHandler = (event: { payload: { samples: number[] } }) => void;

const {
  detectSpeechProbabilitiesMock,
  getTranscribeAudioRepoMock,
  listenMock,
  logMock,
  prepareModelMock,
  transcribeAudioMock,
} = vi.hoisted(() => ({
  detectSpeechProbabilitiesMock: vi.fn(),
  getTranscribeAudioRepoMock: vi.fn(),
  listenMock: vi.fn(),
  logMock: vi.fn(),
  prepareModelMock: vi.fn(),
  transcribeAudioMock: vi.fn(),
}));

vi.mock("@tauri-apps/api/event", () => ({ listen: listenMock }));

vi.mock("../actions/transcribe.actions", () => ({
  transcribeAudio: transcribeAudioMock,
}));

vi.mock("../actions/toast.actions", () => ({ showToast: vi.fn() }));

vi.mock("../repos", () => ({
  getTranscribeAudioRepo: getTranscribeAudioRepoMock,
}));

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
    error: logMock,
    info: logMock,
    verbose: logMock,
    warning: logMock,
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
const splittable = (framesAfterPause = 10) => [
  ...speech(MIN_SEGMENT_FRAMES),
  ...silence(PAUSE_FRAMES),
  ...speech(framesAfterPause),
];

const transcribed = (text: string): TranscribeAudioResult => ({
  rawTranscript: text,
  discardedModelOutput: false,
  warnings: [],
  metadata: { modelSize: "base", transcriptionMode: "local" },
});

const discarded: TranscribeAudioResult = {
  ...transcribed(""),
  discardedModelOutput: true,
};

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

const chunkListeners = new Set<ChunkHandler>();

const startRecording = async (): Promise<LocalTranscriptionSession> => {
  const session = new LocalTranscriptionSession();
  await session.onBeforeRecordingStart();
  await session.onRecordingStart(SAMPLE_RATE);
  return session;
};

const record = (samples: number[]) =>
  chunkListeners.forEach((listener) => listener({ payload: { samples } }));

const finalize = (session: LocalTranscriptionSession, samples: number[]) =>
  session.finalize({ samples, sampleRate: SAMPLE_RATE });

describe("LocalTranscriptionSession", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    chunkListeners.clear();
    listenMock.mockImplementation(async (_event, listener: ChunkHandler) => {
      chunkListeners.add(listener);
      return () => chunkListeners.delete(listener);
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

  it("keeps the audio the recorder streams before start_recording returns", async () => {
    transcribeAudioMock
      .mockResolvedValueOnce(transcribed("First part."))
      .mockResolvedValueOnce(transcribed("Second part."));
    const session = new LocalTranscriptionSession();
    await session.onBeforeRecordingStart();
    const firstChunk = speech(3);
    record(firstChunk);
    await session.onRecordingStart(SAMPLE_RATE);
    const rest = splittable();
    record(rest);
    await vi.waitFor(() => expect(transcribeAudioMock).toHaveBeenCalledOnce());

    const result = await finalize(session, [...firstChunk, ...rest]);

    expect(result.rawTranscript).toBe("First part. Second part.");
  });

  it("analyses only the audio since the last check while no pause comes", async () => {
    await startRecording();
    const tenthOfASecond = speech(
      Math.round(SAMPLE_RATE / 10 / VAD_FRAME_SAMPLES),
    );

    for (let tenth = 0; tenth < 300; tenth += 1) {
      record(tenthOfASecond);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    const analysedSeconds = detectSpeechProbabilitiesMock.mock.calls.map(
      ([samples]) => (samples as Float32Array).length / SAMPLE_RATE,
    );
    expect(analysedSeconds.length).toBeGreaterThan(20);
    expect(Math.max(...analysedSeconds)).toBeLessThan(
      SEGMENT_MIN_MS / 1000 + 0.1,
    );
  });

  it("still cuts at a pause that began before the last check", async () => {
    transcribeAudioMock.mockResolvedValue(transcribed("First part."));
    await startRecording();
    const audio = splittable(40);
    const pauseStart = atFrame(MIN_SEGMENT_FRAMES);
    const pauseEnd = atFrame(MIN_SEGMENT_FRAMES + PAUSE_FRAMES);
    record(audio.slice(0, (pauseStart + pauseEnd) / 2));
    await vi.waitFor(() =>
      expect(detectSpeechProbabilitiesMock).toHaveBeenCalledOnce(),
    );

    record(audio.slice((pauseStart + pauseEnd) / 2));

    await vi.waitFor(() => expect(transcribeAudioMock).toHaveBeenCalledOnce());
    const segment = transcribedSamples(0);
    expect(segment).toEqual(audio.slice(0, segment.length));
    expect(segment.length).toBeGreaterThan(pauseStart);
    expect(segment.length).toBeLessThan(pauseEnd);
  });

  it("stops listening when cleaned up before the listener attached", async () => {
    const attached = deferred<void>();
    listenMock.mockImplementationOnce(
      async (_event, listener: ChunkHandler) => {
        await attached.promise;
        chunkListeners.add(listener);
        return () => chunkListeners.delete(listener);
      },
    );
    const session = new LocalTranscriptionSession();
    const subscribing = session.onBeforeRecordingStart();

    session.cleanup();
    attached.resolve();
    await subscribing;

    expect(chunkListeners.size).toBe(0);
  });

  it("stops listening when the recording is aborted", async () => {
    const session = await startRecording();

    session.cleanup();

    expect(chunkListeners.size).toBe(0);
  });

  it("ignores audio delivered after the recording was aborted", async () => {
    const session = await startRecording();
    const [listener] = chunkListeners;

    session.cleanup();
    listener!({ payload: { samples: splittable() } });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(detectSpeechProbabilitiesMock).not.toHaveBeenCalled();
    expect(transcribeAudioMock).not.toHaveBeenCalled();
  });

  it("judges the transcript length against the whole clip, not each segment", async () => {
    transcribeAudioMock
      .mockResolvedValueOnce(transcribed("Um."))
      .mockResolvedValueOnce(transcribed("A".repeat(400)));
    const session = await startRecording();
    const audio = splittable(600);
    record(audio);
    await vi.waitFor(() => expect(transcribeAudioMock).toHaveBeenCalledOnce());

    const result = await finalize(session, audio);

    expect(
      transcribeAudioMock.mock.calls.map(([input]) => input.partOfLongerClip),
    ).toEqual([true, true]);
    expect(result.warnings).toEqual([]);
  });

  it("flags a joined transcript that is too short for the whole clip", async () => {
    transcribeAudioMock
      .mockResolvedValueOnce(transcribed("Um."))
      .mockResolvedValueOnce(transcribed("Ok."));
    const session = await startRecording();
    const audio = splittable(600);
    record(audio);
    await vi.waitFor(() => expect(transcribeAudioMock).toHaveBeenCalledOnce());

    const result = await finalize(session, audio);

    expect(result.warnings).toEqual([INCOMPLETE_TRANSCRIPT_WARNING]);
  });

  it("logs why the segments were not used", async () => {
    const audio = splittable();
    const logsOfFallback = async (
      recorded: number[],
      sampleRate: number,
    ): Promise<string[]> => {
      logMock.mockClear();
      transcribeAudioMock.mockResolvedValue(transcribed("text"));
      const session = await startRecording();
      record(audio);
      await vi.waitFor(() => expect(transcribeAudioMock).toHaveBeenCalled());
      await session.finalize({ samples: recorded, sampleRate });
      return logMock.mock.calls.map(([message]) =>
        String(message).replace(/[\d.]+/g, "#"),
      );
    };

    const mismatch = await logsOfFallback(
      [...silence(1), ...audio],
      SAMPLE_RATE,
    );
    const rateChange = await logsOfFallback(audio, 48_000);

    expect(mismatch).not.toEqual(rateChange);
  });

  it("transcribes the whole clip when it was recorded at a different rate than streamed", async () => {
    transcribeAudioMock
      .mockResolvedValueOnce(transcribed("First part."))
      .mockResolvedValueOnce(transcribed("Whole clip."));
    const session = await startRecording();
    const audio = splittable();
    record(audio);
    await vi.waitFor(() => expect(transcribeAudioMock).toHaveBeenCalledOnce());

    const result = await session.finalize({
      samples: audio,
      sampleRate: 48_000,
    });

    expect(transcribedSamples(1)).toEqual(audio);
    expect(transcribeAudioMock.mock.calls[1]![0].sampleRate).toBe(48_000);
    expect(result.rawTranscript).toBe("Whole clip.");
  });

  it("starts no segment once released while a pause is being looked for", async () => {
    const probabilities = deferred<number[]>();
    detectSpeechProbabilitiesMock.mockReturnValueOnce(probabilities.promise);
    transcribeAudioMock.mockResolvedValue(transcribed("Whole clip."));
    const session = await startRecording();
    const audio = splittable();
    record(audio);
    await vi.waitFor(() =>
      expect(detectSpeechProbabilitiesMock).toHaveBeenCalledOnce(),
    );

    const finalizing = finalize(session, audio);
    probabilities.resolve(
      Array.from({ length: audio.length / VAD_FRAME_SAMPLES }, (_, frame) =>
        (audio[frame * VAD_FRAME_SAMPLES] ?? 0) > 0 ? 0.9 : 0.05,
      ),
    );
    const result = await finalizing;

    expect(transcribeAudioMock).toHaveBeenCalledOnce();
    expect(transcribedSamples(0)).toEqual(audio);
    expect(result.rawTranscript).toBe("Whole clip.");
  });

  it("transcribes a segment split at a pause while still recording", async () => {
    transcribeAudioMock.mockResolvedValue(transcribed("First part."));
    await startRecording();
    const audio = splittable();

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
    const audio = splittable();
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
    const firstChunk = splittable();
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
    const chunk = splittable();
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
    const audio = splittable();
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
    const audio = splittable();
    record(audio);
    await vi.waitFor(() => expect(transcribeAudioMock).toHaveBeenCalledOnce());

    const result = await finalize(session, audio);

    expect(transcribedSamples(2)).toEqual(audio);
    expect(result.rawTranscript).toBe("Whole clip.");
  });

  it("keeps transcribing with the backend bound at start after the mode changes", async () => {
    const localBackend = { apiKeyId: null, warnings: [], repo: "local" };
    getTranscribeAudioRepoMock.mockReturnValue(localBackend);
    transcribeAudioMock
      .mockResolvedValueOnce(transcribed("First part."))
      .mockRejectedValueOnce(new Error("whisper crashed"))
      .mockResolvedValueOnce(transcribed("Whole clip."));
    const session = new LocalTranscriptionSession();
    await session.onBeforeRecordingStart();
    await session.onRecordingStart(SAMPLE_RATE);
    getTranscribeAudioRepoMock.mockReturnValue({
      apiKeyId: null,
      warnings: [],
      repo: "cloud",
    });
    const audio = splittable();
    record(audio);
    await vi.waitFor(() => expect(transcribeAudioMock).toHaveBeenCalledOnce());

    await finalize(session, audio);

    expect(transcribeAudioMock).toHaveBeenCalledTimes(3);
    expect(
      transcribeAudioMock.mock.calls.map(([input]) => input.transcriber),
    ).toEqual([localBackend, localBackend, localBackend]);
  });

  it("transcribes the whole clip when a segment's transcript was discarded", async () => {
    transcribeAudioMock
      .mockResolvedValueOnce(discarded)
      .mockResolvedValueOnce(transcribed("Whole clip."));
    const session = await startRecording();
    const audio = splittable();
    record(audio);
    await vi.waitFor(() => expect(transcribeAudioMock).toHaveBeenCalledOnce());

    const result = await finalize(session, audio);

    expect(transcribedSamples(1)).toEqual(audio);
    expect(result.rawTranscript).toBe("Whole clip.");
  });

  it("transcribes the whole clip when the tail's transcript was discarded", async () => {
    transcribeAudioMock
      .mockResolvedValueOnce(transcribed("First part."))
      .mockResolvedValueOnce(discarded)
      .mockResolvedValueOnce(transcribed("Whole clip."));
    const session = await startRecording();
    const audio = splittable();
    record(audio);
    await vi.waitFor(() => expect(transcribeAudioMock).toHaveBeenCalledOnce());

    const result = await finalize(session, audio);

    expect(transcribedSamples(2)).toEqual(audio);
    expect(result.rawTranscript).toBe("Whole clip.");
  });

  it("leaves only the audio after the last pause when one check finds several", async () => {
    const firstSegment = deferred<TranscribeAudioResult>();
    transcribeAudioMock
      .mockReturnValueOnce(firstSegment.promise)
      .mockResolvedValue(transcribed("more"));
    const session = await startRecording();
    const firstChunk = splittable();
    const twoPauses = [
      ...speech(MIN_SEGMENT_FRAMES),
      ...silence(PAUSE_FRAMES),
      ...speech(MIN_SEGMENT_FRAMES),
      ...silence(PAUSE_FRAMES),
      ...speech(10),
    ];
    record(firstChunk);
    await vi.waitFor(() => expect(transcribeAudioMock).toHaveBeenCalledOnce());
    record(twoPauses);

    firstSegment.resolve(transcribed("one"));
    await vi.waitFor(() =>
      expect(transcribeAudioMock).toHaveBeenCalledTimes(2),
    );
    const audio = [...firstChunk, ...twoPauses];
    const lastPauseCut = audio.length - atFrame(10 + PAUSE_FRAMES / 2);
    await finalize(session, audio);

    const tail = transcribedSamples(transcribeAudioMock.mock.calls.length - 1);
    expect(tail).toEqual(audio.slice(lastPauseCut));
  });

  it("transcribes the whole clip when the streamed audio diverges from the recording", async () => {
    transcribeAudioMock
      .mockResolvedValueOnce(transcribed("First part."))
      .mockResolvedValueOnce(transcribed("Whole clip."));
    const session = await startRecording();
    const streamed = splittable();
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

  it("drops segments of an aborted recording from the next one on the same session", async () => {
    const staleSegment = deferred<TranscribeAudioResult>();
    transcribeAudioMock
      .mockReturnValueOnce(staleSegment.promise)
      .mockResolvedValueOnce(transcribed("Fresh one."))
      .mockResolvedValueOnce(transcribed("Fresh two."));
    const session = await startRecording();
    record(splittable());
    await vi.waitFor(() => expect(transcribeAudioMock).toHaveBeenCalledOnce());
    session.cleanup();

    await session.onBeforeRecordingStart();
    await session.onRecordingStart(SAMPLE_RATE);
    staleSegment.resolve(transcribed("Stale."));
    const audio = splittable();
    record(audio);
    await vi.waitFor(() =>
      expect(transcribeAudioMock).toHaveBeenCalledTimes(2),
    );
    const result = await finalize(session, audio);

    expect(transcribedSamples(1)).toEqual(
      audio.slice(0, atFrame(firstCutFrame)),
    );
    expect(result.rawTranscript).toBe("Fresh one. Fresh two.");
  });

  it("stops listening for audio when finalized", async () => {
    transcribeAudioMock.mockResolvedValue(transcribed("Short."));
    const session = await startRecording();
    const audio = speech(20);
    record(audio);

    await finalize(session, audio);

    expect(chunkListeners.size).toBe(0);
  });
});
