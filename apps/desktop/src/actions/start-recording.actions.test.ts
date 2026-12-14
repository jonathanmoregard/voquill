import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BaseStrategy } from "../strategies/base.strategy";
import type { TranscriptionSession } from "../types/transcription-session.types";
import { startRecordingAttempt } from "./start-recording.actions";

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

const startCalls = () =>
  invokeMock.mock.calls.filter(([command]) => command === "start_recording");

const setUp = () => {
  const session = createSession();
  const strategy = createStrategy();
  const sessionRef: { current: TranscriptionSession | null } = {
    current: session,
  };
  const attempt = () =>
    startRecordingAttempt({
      session,
      strategy: strategy as unknown as BaseStrategy,
      preferredMicrophone: null,
      sessionRef,
    });
  return { session, strategy, sessionRef, attempt };
};

describe("startRecordingAttempt", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    invokeMock.mockResolvedValue({ sampleRate: SAMPLE_RATE });
  });

  it("starts the recorder and the session of the attempt that owns it", async () => {
    const { session, attempt } = setUp();

    expect(await attempt()).toBe("started");
    expect(startCalls()).toHaveLength(1);
    expect(session.onRecordingStart).toHaveBeenCalledWith(SAMPLE_RATE);
  });

  it("neither subscribes nor starts the recorder once cancelled while the strategy prepares", async () => {
    const { session, strategy, sessionRef, attempt } = setUp();
    const preparing = deferred();
    strategy.onBeforeStart.mockReturnValueOnce(preparing.promise);

    const outcome = attempt();
    sessionRef.current = null;
    preparing.resolve();

    expect(await outcome).toBe("superseded");
    expect(session.onBeforeRecordingStart).not.toHaveBeenCalled();
    expect(startCalls()).toHaveLength(0);
  });

  it("does not start the recorder once cancelled while the session subscribes", async () => {
    const { session, sessionRef, attempt } = setUp();
    const subscribing = deferred();
    session.onBeforeRecordingStart.mockReturnValueOnce(subscribing.promise);

    const outcome = attempt();
    await vi.waitFor(() =>
      expect(session.onBeforeRecordingStart).toHaveBeenCalled(),
    );
    sessionRef.current = null;
    subscribing.resolve();

    expect(await outcome).toBe("superseded");
    expect(startCalls()).toHaveLength(0);
    expect(session.cleanup).toHaveBeenCalled();
  });

  it("leaves the recorder and the newer attempt's session alone after a late start", async () => {
    const { session, sessionRef, attempt } = setUp();
    const starting = deferred<{ sampleRate: number }>();
    invokeMock.mockReturnValueOnce(starting.promise);
    const successor = createSession();

    const outcome = attempt();
    await vi.waitFor(() => expect(startCalls()).toHaveLength(1));
    sessionRef.current = successor;
    starting.resolve({ sampleRate: SAMPLE_RATE });

    expect(await outcome).toBe("superseded");
    expect(successor.onRecordingStart).not.toHaveBeenCalled();
    expect(session.onRecordingStart).not.toHaveBeenCalled();
    expect(session.cleanup).toHaveBeenCalled();
  });

  it("reports a recorder it started after being cancelled, so it can be stopped", async () => {
    const { session, sessionRef, attempt } = setUp();
    const starting = deferred<{ sampleRate: number }>();
    invokeMock.mockReturnValueOnce(starting.promise);

    const outcome = attempt();
    await vi.waitFor(() => expect(startCalls()).toHaveLength(1));
    sessionRef.current = null;
    starting.resolve({ sampleRate: SAMPLE_RATE });

    expect(await outcome).toBe("orphaned");
    expect(session.onRecordingStart).not.toHaveBeenCalled();
  });

  it("reports a recorder it started after being cancelled while the phase change failed", async () => {
    const { strategy, sessionRef, attempt } = setUp();
    const starting = deferred<{ sampleRate: number }>();
    invokeMock.mockReturnValueOnce(starting.promise);
    const phase = deferred();
    strategy.setPhase.mockReturnValueOnce(phase.promise);

    const outcome = attempt();
    await vi.waitFor(() => expect(startCalls()).toHaveLength(1));
    sessionRef.current = null;
    phase.reject(new Error("overlay gone"));
    starting.resolve({ sampleRate: SAMPLE_RATE });

    expect(await outcome).toBe("orphaned");
  });

  it("does not fail a newer attempt when its own start fails after being replaced", async () => {
    const { sessionRef, attempt } = setUp();
    const starting = deferred<{ sampleRate: number }>();
    invokeMock.mockReturnValueOnce(starting.promise);

    const outcome = attempt();
    await vi.waitFor(() => expect(startCalls()).toHaveLength(1));
    sessionRef.current = createSession();
    starting.reject(new Error("device busy"));

    expect(await outcome).toBe("superseded");
  });

  it("fails while it still owns the recorder", async () => {
    const { attempt } = setUp();
    invokeMock.mockRejectedValueOnce(new Error("device busy"));

    await expect(attempt()).rejects.toThrow("device busy");
  });
});
