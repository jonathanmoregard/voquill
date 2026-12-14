import { invoke } from "@tauri-apps/api/core";
import type { Nullable } from "@voquill/types";
import type { BaseStrategy } from "../strategies/base.strategy";
import type {
  StopRecordingResponse,
  TranscriptionSession,
} from "../types/transcription-session.types";
import { getLogger } from "../utils/log.utils";

type StartRecordingResponse = {
  sampleRate: number;
};

/**
 * The native recorder treats a start while recording and a stop while idle as
 * no-ops, so its commands must reach it in the order they were requested:
 * each one runs only after the previous one settled.
 */
let lastRecorderOp: Promise<unknown> = Promise.resolve();

const enqueueRecorderOp = <T>(op: () => Promise<T>): Promise<T> => {
  const result = lastRecorderOp.then(op);
  lastRecorderOp = result.catch(() => undefined);
  return result;
};

export const stopRecorder = () =>
  enqueueRecorderOp(() => invoke<StopRecordingResponse>("stop_recording"));

export type StartRecordingAttemptInput = {
  session: TranscriptionSession;
  strategy: BaseStrategy;
  preferredMicrophone: Nullable<string>;
  /** The session of the attempt that owns the recorder. */
  sessionRef: { readonly current: TranscriptionSession | null };
};

/**
 * Resolves to the recorder's sample rate, or to null when the attempt was
 * cancelled or replaced before its recorder started; whoever cancelled it
 * queued the stop that follows this start.
 */
export const startRecordingAttempt = async ({
  session,
  strategy,
  preferredMicrophone,
  sessionRef,
}: StartRecordingAttemptInput): Promise<number | null> => {
  const started = enqueueRecorderOp(async () => {
    await strategy.onBeforeStart();
    await session.onBeforeRecordingStart?.();
    getLogger().info(
      `Starting recording (mic=${preferredMicrophone ?? "default"})`,
    );
    const { sampleRate } = await invoke<StartRecordingResponse>(
      "start_recording",
      { args: { preferredMicrophone } },
    );
    getLogger().verbose(`Recording started (sampleRate=${sampleRate})`);
    return sampleRate;
  });

  await started.catch(() => undefined);
  if (sessionRef.current !== session) {
    session.cleanup();
    return null;
  }
  return await started;
};
