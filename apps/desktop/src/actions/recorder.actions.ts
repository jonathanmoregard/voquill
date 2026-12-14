import { invoke } from "@tauri-apps/api/core";
import type { Nullable } from "@voquill/types";
import { getAppState } from "../store";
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

let preDictationVolume: number | null = null;
let lastDim: Promise<void> = Promise.resolve();

const dimSystemVolume = async () => {
  const dimLevel = getAppState().userPrefs?.dictationAudioDim ?? 1.0;
  if (dimLevel >= 1.0 || preDictationVolume !== null) return;

  try {
    const currentVolume = await invoke<number>("get_system_volume");
    preDictationVolume = currentVolume;
    await invoke("set_system_volume", { volume: currentVolume * dimLevel });
  } catch (e) {
    getLogger().verbose(`Failed to dim system volume: ${e}`);
  }
};

const restoreSystemVolume = async () => {
  await lastDim;
  const savedVolume = preDictationVolume;
  preDictationVolume = null;
  if (savedVolume === null) return;

  try {
    await invoke("set_system_volume", { volume: savedVolume });
  } catch (e) {
    getLogger().verbose(`Failed to restore system volume: ${e}`);
  }
};

export const stopRecorder = () =>
  enqueueRecorderOp(async () => {
    const restored = restoreSystemVolume();
    try {
      return await invoke<StopRecordingResponse>("stop_recording");
    } finally {
      await restored;
    }
  });

export type StartRecordingAttemptInput = {
  session: TranscriptionSession;
  strategy: BaseStrategy;
  preferredMicrophone: Nullable<string>;
  /** The session of the attempt that owns the recorder. */
  sessionRef: { readonly current: TranscriptionSession | null };
  /** Runs once the recorder started, before the session initialises. */
  onRecorderStarted: () => void;
};

/**
 * Resolves once the session is recording, or once the attempt was cancelled
 * or replaced and has cleaned up its own session; whoever cancelled it queued
 * the stop that follows this start. Fails only while it owns the recorder.
 */
export const startRecordingAttempt = async ({
  session,
  strategy,
  preferredMicrophone,
  sessionRef,
  onRecorderStarted,
}: StartRecordingAttemptInput): Promise<void> => {
  const ownsRecorder = () => sessionRef.current === session;
  const phase = strategy.setPhase("recording");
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
    lastDim = lastDim.then(dimSystemVolume);
    return sampleRate;
  });

  await Promise.allSettled([phase, started]);
  try {
    if (ownsRecorder()) {
      const [, sampleRate] = await Promise.all([phase, started]);
      onRecorderStarted();
      await session.onRecordingStart(sampleRate);
    }
  } catch (error) {
    if (ownsRecorder()) {
      throw error;
    }
  }
  if (!ownsRecorder()) {
    session.cleanup();
  }
};
