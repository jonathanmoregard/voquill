import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type { BaseStrategy } from "../strategies/base.strategy";
import type { TranscriptionSession } from "../types/transcription-session.types";
import { startRecordingAttempt, stopRecorder } from "./recorder.actions";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

vi.mock("../utils/log.utils", () => ({
  getLogger: () => ({ info: vi.fn(), verbose: vi.fn() }),
}));

const SAMPLE_RATE = 16_000;

const deferred = <T = void>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const createSession = () => ({
  onBeforeRecordingStart: vi.fn(async () => {}),
  onRecordingStart: vi.fn(async (_sampleRate: number) => {}),
  finalize: vi.fn(),
  cleanup: vi.fn(),
  supportsStreaming: () => false,
  setInterimResultCallback: vi.fn(),
});

const createStrategy = () => ({
  onBeforeStart: vi.fn(async () => {}),
  setPhase: vi.fn(async () => {}),
});

type Attempt = {
  session: ReturnType<typeof createSession>;
  strategy: ReturnType<typeof createStrategy>;
  onRecorderStarted: Mock<() => void>;
  sessionRef: { current: TranscriptionSession | null };
};

const commands = () => invokeMock.mock.calls.map(([command]) => command);

const invokeOrder = (command: string) =>
  invokeMock.mock.invocationCallOrder[commands().indexOf(command)]!;

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const press = (
  sessionRef: Attempt["sessionRef"] = { current: null },
  prepare: (attempt: Attempt) => void = () => {},
): Attempt & { started: Promise<void> } => {
  const attempt: Attempt = {
    session: createSession(),
    strategy: createStrategy(),
    onRecorderStarted: vi.fn(),
    sessionRef,
  };
  prepare(attempt);
  sessionRef.current = attempt.session;
  const started = startRecordingAttempt({
    session: attempt.session,
    strategy: attempt.strategy as unknown as BaseStrategy,
    preferredMicrophone: null,
    sessionRef,
    onRecorderStarted: attempt.onRecorderStarted,
  });
  return { ...attempt, started };
};

const cancel = (sessionRef: Attempt["sessionRef"]) => {
  sessionRef.current = null;
  return stopRecorder();
};

describe("startRecordingAttempt", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    invokeMock.mockResolvedValue({ sampleRate: SAMPLE_RATE });
  });

  it("subscribes the session, starts the recorder, then initialises the session", async () => {
    const { session, strategy, onRecorderStarted, started } = press();

    await started;
    expect(commands()).toEqual(["start_recording"]);
    expect(strategy.setPhase).toHaveBeenCalledWith("recording");
    expect(
      session.onBeforeRecordingStart.mock.invocationCallOrder[0],
    ).toBeLessThan(invokeOrder("start_recording"));
    expect(onRecorderStarted.mock.invocationCallOrder[0]).toBeGreaterThan(
      invokeOrder("start_recording"),
    );
    expect(session.onRecordingStart).toHaveBeenCalledWith(SAMPLE_RATE);
    expect(
      session.onRecordingStart.mock.invocationCallOrder[0],
    ).toBeGreaterThan(onRecorderStarted.mock.invocationCallOrder[0]!);
    expect(session.cleanup).not.toHaveBeenCalled();
  });

  it.each<[string, (attempt: Attempt) => Mock]>([
    ["the strategy prepares", ({ strategy }) => strategy.onBeforeStart],
    ["the session subscribes", ({ session }) => session.onBeforeRecordingStart],
    ["the recorder starts", () => invokeMock],
  ])(
    "stops the recorder after its start and unsubscribes the session when cancelled while %s",
    async (_stage, stageOf) => {
      const pending = deferred<unknown>();
      const sessionRef: Attempt["sessionRef"] = { current: null };
      const cancelled = press(sessionRef);
      stageOf(cancelled).mockReturnValueOnce(pending.promise);

      await vi.waitFor(() => expect(stageOf(cancelled)).toHaveBeenCalled());
      const stopped = cancel(sessionRef);
      await settle();

      expect(commands()).not.toContain("stop_recording");
      pending.resolve({ sampleRate: SAMPLE_RATE });
      await cancelled.started;
      await stopped;
      expect(commands()).toEqual(["start_recording", "stop_recording"]);
      expect(
        cancelled.session.cleanup.mock.invocationCallOrder[0],
      ).toBeGreaterThan(
        cancelled.session.onBeforeRecordingStart.mock.invocationCallOrder[0]!,
      );
      expect(cancelled.onRecorderStarted).not.toHaveBeenCalled();
      expect(cancelled.session.onRecordingStart).not.toHaveBeenCalled();
    },
  );

  it("unsubscribes a session cancelled while it connects once the connection lands", async () => {
    const connecting = deferred();
    const sessionRef: Attempt["sessionRef"] = { current: null };
    const cancelled = press(sessionRef, ({ session }) =>
      session.onRecordingStart.mockReturnValueOnce(connecting.promise),
    );

    await vi.waitFor(() =>
      expect(cancelled.session.onRecordingStart).toHaveBeenCalledWith(
        SAMPLE_RATE,
      ),
    );
    await cancel(sessionRef);
    expect(commands()).toEqual(["start_recording", "stop_recording"]);
    expect(cancelled.session.cleanup).not.toHaveBeenCalled();

    connecting.resolve();
    await cancelled.started;
    expect(cancelled.session.cleanup).toHaveBeenCalled();
  });

  it("stops a cancelled attempt's recorder before a re-press starts its own", async () => {
    const firstStart = deferred<{ sampleRate: number }>();
    invokeMock.mockReturnValueOnce(firstStart.promise);
    const sessionRef: Attempt["sessionRef"] = { current: null };

    const first = press(sessionRef);
    await vi.waitFor(() => expect(commands()).toEqual(["start_recording"]));
    const stopped = cancel(sessionRef);
    const second = press(sessionRef);
    await settle();

    expect(commands()).toEqual(["start_recording"]);
    firstStart.resolve({ sampleRate: SAMPLE_RATE });

    await first.started;
    await second.started;
    await stopped;
    expect(commands()).toEqual([
      "start_recording",
      "stop_recording",
      "start_recording",
    ]);
    expect(
      second.session.onBeforeRecordingStart.mock.invocationCallOrder[0],
    ).toBeGreaterThan(invokeOrder("stop_recording"));
    expect(first.session.cleanup).toHaveBeenCalled();
    expect(first.session.onRecordingStart).not.toHaveBeenCalled();
    expect(second.session.cleanup).not.toHaveBeenCalled();
    expect(second.session.onRecordingStart).toHaveBeenCalledWith(SAMPLE_RATE);
  });

  it("leaves the newer attempt's session alone when replaced during its start", async () => {
    const starting = deferred<{ sampleRate: number }>();
    invokeMock.mockReturnValueOnce(starting.promise);
    const sessionRef: Attempt["sessionRef"] = { current: null };

    const replaced = press(sessionRef);
    await vi.waitFor(() => expect(commands()).toHaveLength(1));
    const successor = createSession();
    sessionRef.current = successor;
    starting.resolve({ sampleRate: SAMPLE_RATE });

    await replaced.started;
    expect(replaced.session.cleanup).toHaveBeenCalled();
    expect(replaced.session.onRecordingStart).not.toHaveBeenCalled();
    expect(successor.cleanup).not.toHaveBeenCalled();
    expect(successor.onBeforeRecordingStart).not.toHaveBeenCalled();
  });

  it.each<[string, (attempt: Attempt) => Mock]>([
    ["the recorder starts", () => invokeMock],
    ["the overlay switches to recording", ({ strategy }) => strategy.setPhase],
    ["the session initialises", ({ session }) => session.onRecordingStart],
  ])(
    "leaves a re-press alone when the cancelled attempt fails late while %s",
    async (_stage, stageOf) => {
      const failing = deferred<never>();
      const sessionRef: Attempt["sessionRef"] = { current: null };
      const cancelled = press(sessionRef, (attempt) =>
        stageOf(attempt).mockReturnValueOnce(failing.promise),
      );

      await vi.waitFor(() => expect(stageOf(cancelled)).toHaveBeenCalled());
      const stopped = cancel(sessionRef);
      const successor = press(sessionRef);
      failing.reject(new Error("late failure"));

      await expect(cancelled.started).resolves.toBeUndefined();
      await successor.started;
      await stopped;
      expect(cancelled.session.cleanup).toHaveBeenCalled();
      expect(successor.session.cleanup).not.toHaveBeenCalled();
      expect(successor.session.onRecordingStart).toHaveBeenCalledWith(
        SAMPLE_RATE,
      );
    },
  );

  it.each<[string, (attempt: Attempt) => Mock]>([
    ["the recorder starts", () => invokeMock],
    ["the overlay switches to recording", ({ strategy }) => strategy.setPhase],
    ["the session initialises", ({ session }) => session.onRecordingStart],
  ])(
    "fails while it still owns the recorder when %s fails, and later commands still run",
    async (_stage, stageOf) => {
      const attempt = press({ current: null }, (attempt) =>
        stageOf(attempt).mockRejectedValueOnce(new Error("device busy")),
      );

      await expect(attempt.started).rejects.toThrow("device busy");
      expect(attempt.session.cleanup).not.toHaveBeenCalled();
      await stopRecorder();
      expect(commands()).toEqual(["start_recording", "stop_recording"]);
    },
  );
});
