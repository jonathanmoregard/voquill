import { invoke } from "@tauri-apps/api/core";
import type { Nullable } from "@voquill/types";
import type { BaseStrategy } from "../strategies/base.strategy";
import type { TranscriptionSession } from "../types/transcription-session.types";
import { getLogger } from "../utils/log.utils";

type StartRecordingResponse = {
  sampleRate: number;
};

export type StartRecordingAttemptInput = {
  session: TranscriptionSession;
  strategy: BaseStrategy;
  preferredMicrophone: Nullable<string>;
  /** The session of the attempt that owns the recorder. */
  sessionRef: { readonly current: TranscriptionSession | null };
};

/**
 * - `started`: the attempt owns the running recorder.
 * - `superseded`: the attempt was ended or replaced; the recorder is left to
 *   whichever attempt owns it now.
 * - `orphaned`: the attempt started the recorder but was ended meanwhile, and
 *   no attempt owns the recorder.
 */
export type RecordingStartOutcome = "started" | "superseded" | "orphaned";

/**
 * A release, cancel or newer attempt can take the recorder from this attempt
 * during any await. From then on the attempt only cleans up its own session:
 * it must not start the recorder, initialise another attempt's session, or
 * fail in a way that tears the newer attempt down.
 */
export const startRecordingAttempt = async ({
  session,
  strategy,
  preferredMicrophone,
  sessionRef,
}: StartRecordingAttemptInput): Promise<RecordingStartOutcome> => {
  const ownsRecorder = () => sessionRef.current === session;
  let recorderStarted = false;
  const abandon = (): RecordingStartOutcome => {
    session.cleanup();
    return recorderStarted && !sessionRef.current ? "orphaned" : "superseded";
  };

  try {
    await strategy.onBeforeStart();
    if (!ownsRecorder()) {
      return abandon();
    }
    await session.onBeforeRecordingStart?.();
    if (!ownsRecorder()) {
      return abandon();
    }

    getLogger().info(
      `Starting recording (mic=${preferredMicrophone ?? "default"})`,
    );
    const [phase, nativeStart] = await Promise.allSettled([
      strategy.setPhase("recording"),
      invoke<StartRecordingResponse>("start_recording", {
        args: { preferredMicrophone },
      }),
    ]);
    recorderStarted = nativeStart.status === "fulfilled";
    if (!ownsRecorder()) {
      return abandon();
    }
    if (phase.status === "rejected") {
      throw phase.reason;
    }
    if (nativeStart.status === "rejected") {
      throw nativeStart.reason;
    }

    const { sampleRate } = nativeStart.value;
    getLogger().verbose(`Recording started (sampleRate=${sampleRate})`);
    await session.onRecordingStart(sampleRate);
    return ownsRecorder() ? "started" : abandon();
  } catch (error) {
    if (ownsRecorder()) {
      throw error;
    }
    return abandon();
  }
};
