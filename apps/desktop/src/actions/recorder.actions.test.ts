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
  sessionRef: { current: TranscriptionSession | null };
};

const commands = () => invokeMock.mock.calls.map(([command]) => command);

const invokeOrder = (command: string) =>
  invokeMock.mock.invocationCallOrder[commands().indexOf(command)]!;

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const press = (
  sessionRef: Attempt["sessionRef"] = { current: null },
): Attempt & { started: Promise<number | null> } => {
  const session = createSession();
  const strategy = createStrategy();
  sessionRef.current = session;
  const started = startRecordingAttempt({
    session,
    strategy: strategy as unknown as BaseStrategy,
    preferredMicrophone: null,
    sessionRef,
  });
  return { session, strategy, sessionRef, started };
};

describe("startRecordingAttempt", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    invokeMock.mockResolvedValue({ sampleRate: SAMPLE_RATE });
  });

  it("subscribes the session before it starts the recorder", async () => {
    const { session, started } = press();

    expect(await started).toBe(SAMPLE_RATE);
    expect(commands()).toEqual(["start_recording"]);
    expect(
      session.onBeforeRecordingStart.mock.invocationCallOrder[0],
    ).toBeLessThan(invokeOrder("start_recording"));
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
      sessionRef.current = null;
      const stopped = stopRecorder();
      await settle();

      expect(commands()).not.toContain("stop_recording");
      pending.resolve({ sampleRate: SAMPLE_RATE });
      expect(await cancelled.started).toBeNull();
      await stopped;
      expect(commands()).toEqual(["start_recording", "stop_recording"]);
      expect(
        cancelled.session.cleanup.mock.invocationCallOrder[0],
      ).toBeGreaterThan(
        cancelled.session.onBeforeRecordingStart.mock.invocationCallOrder[0]!,
      );
    },
  );

  it("stops a cancelled attempt's recorder before a re-press starts its own", async () => {
    const firstStart = deferred<{ sampleRate: number }>();
    invokeMock.mockReturnValueOnce(firstStart.promise);
    const sessionRef: Attempt["sessionRef"] = { current: null };

    const first = press(sessionRef);
    await vi.waitFor(() => expect(commands()).toEqual(["start_recording"]));
    sessionRef.current = null;
    const stopped = stopRecorder();
    const second = press(sessionRef);
    await settle();

    expect(commands()).toEqual(["start_recording"]);
    firstStart.resolve({ sampleRate: SAMPLE_RATE });

    expect(await first.started).toBeNull();
    expect(await second.started).toBe(SAMPLE_RATE);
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
    expect(second.session.cleanup).not.toHaveBeenCalled();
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

    expect(await replaced.started).toBeNull();
    expect(replaced.session.cleanup).toHaveBeenCalled();
    expect(successor.cleanup).not.toHaveBeenCalled();
    expect(successor.onBeforeRecordingStart).not.toHaveBeenCalled();
  });

  it("does not fail a newer attempt when its own start fails after being replaced", async () => {
    const starting = deferred<{ sampleRate: number }>();
    invokeMock.mockReturnValueOnce(starting.promise);
    const sessionRef: Attempt["sessionRef"] = { current: null };

    const replaced = press(sessionRef);
    await vi.waitFor(() => expect(commands()).toHaveLength(1));
    sessionRef.current = createSession();
    starting.reject(new Error("device busy"));

    expect(await replaced.started).toBeNull();
  });

  it("fails while it still owns the recorder, and later commands still run", async () => {
    invokeMock.mockRejectedValueOnce(new Error("device busy"));

    await expect(press().started).rejects.toThrow("device busy");
    await stopRecorder();
    expect(commands()).toEqual(["start_recording", "stop_recording"]);
  });
});
