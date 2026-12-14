import { listen, UnlistenFn } from "@tauri-apps/api/event";
import { dedup } from "@voquill/utilities";
import {
  TranscribeAudioMetadata,
  TranscribeAudioResult,
  transcribeAudio,
} from "../actions/transcribe.actions";
import { getTranscribeAudioRepo, TranscribeAudioRepoOutput } from "../repos";
import { getLocalTranscriptionSidecarManager } from "../sidecars";
import { getAppState } from "../store";
import {
  StopRecordingResponse,
  TranscriptionSession,
  TranscriptionSessionResult,
} from "../types/transcription-session.types";
import {
  detectSpeechProbabilities,
  ensureFloat32Array,
  findSegmentCut,
  SEGMENT_MIN_MS,
  SEGMENT_PAUSE_MS,
} from "../utils/audio.utils";
import {
  isGpuPreferredTranscriptionDevice,
  normalizeLocalWhisperModel,
} from "../utils/local-transcription.utils";
import { getLogger } from "../utils/log.utils";
import { getIncompleteTranscriptWarnings } from "../utils/transcribe.utils";
import { BatchTranscriptionSession } from "./batch-transcription-session";

type AudioChunkPayload = {
  samples: number[];
};

const VAD_INTERVAL_MS = 1_000;

/**
 * Already-analysed audio each VAD call looks at again, so a pause that began
 * shortly before the previous call ended is still seen whole.
 */
const VAD_OVERLAP_MS = 2 * SEGMENT_PAUSE_MS;

/**
 * Transcribes part of the clip. A piece whose text was discarded as a
 * hallucination may still have held speech, so it fails like any other
 * unusable piece and the whole clip is transcribed instead.
 */
const transcribePiece = async (
  samples: Float32Array,
  sampleRate: number,
  transcriber: TranscribeAudioRepoOutput,
): Promise<TranscribeAudioResult> => {
  const result = await transcribeAudio({
    samples,
    sampleRate,
    partOfLongerClip: true,
    transcriber,
  });
  if (result.discardedModelOutput) {
    throw new Error("its transcript was discarded as a hallucination");
  }
  return result;
};

/**
 * Audio streamed in while the user holds the hotkey. Whenever no segment is
 * being transcribed, the untranscribed audio is checked for a pause and the
 * part before it is transcribed, so segment size adapts to how fast the
 * machine transcribes and whisper never runs two jobs at once.
 */
class SegmentedRecording {
  readonly segments: TranscribeAudioResult[] = [];
  consumed = 0;
  failed = false;
  sampleRate: number | null = null;
  private recorded = new Float32Array(0);
  private length = 0;
  private analyzedLength = 0;
  private stopped = false;
  private work: Promise<void> | null = null;
  private unlisten: UnlistenFn | null = null;
  private transcriber: TranscribeAudioRepoOutput;

  constructor(transcriber: TranscribeAudioRepoOutput) {
    this.transcriber = transcriber;
  }

  async subscribe(): Promise<void> {
    const unlisten = await listen<AudioChunkPayload>("audio_chunk", (event) =>
      this.append(event.payload.samples),
    );
    if (this.stopped) {
      unlisten();
    } else {
      this.unlisten = unlisten;
    }
  }

  begin(sampleRate: number): void {
    this.sampleRate = sampleRate;
    this.pump();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.unlisten?.();
    this.unlisten = null;
    await this.work;
  }

  wholeClipReason(
    sampleRate: number | undefined,
    samples: Float32Array,
  ): string | null {
    if (this.failed) {
      return "a segment failed";
    }
    if (this.segments.length === 0) {
      return "no pause was split off while recording";
    }
    if (sampleRate !== this.sampleRate) {
      return `recorded at ${sampleRate} Hz but streamed at ${this.sampleRate} Hz`;
    }
    if (!this.transcribedAudioMatches(samples)) {
      return "the streamed audio does not match the recording";
    }
    return null;
  }

  private append(samples: number[]): void {
    if (this.length + samples.length > this.recorded.length) {
      const grown = new Float32Array(
        Math.max(this.recorded.length * 2, this.length + samples.length),
      );
      grown.set(this.recorded.subarray(0, this.length));
      this.recorded = grown;
    }
    this.recorded.set(samples, this.length);
    this.length += samples.length;
    this.pump();
  }

  private transcribedAudioMatches(samples: Float32Array): boolean {
    if (samples.length < this.consumed) {
      return false;
    }
    for (let index = 0; index < this.consumed; index += 1) {
      if (this.recorded[index] !== samples[index]) {
        return false;
      }
    }
    return true;
  }

  private pump(): void {
    const sampleRate = this.sampleRate;
    if (this.work || this.stopped || this.failed || sampleRate === null) {
      return;
    }

    const toSamples = (ms: number) => Math.round((ms * sampleRate) / 1000);
    if (
      this.length - this.consumed < toSamples(SEGMENT_MIN_MS) ||
      this.length - this.analyzedLength < toSamples(VAD_INTERVAL_MS)
    ) {
      return;
    }

    const windowStart = Math.max(
      this.consumed,
      this.analyzedLength - toSamples(VAD_OVERLAP_MS),
    );
    this.work = this.transcribeNextSegment(sampleRate, windowStart)
      .catch((error) => {
        this.failed = true;
        getLogger().warning(
          `[local-session] background segment failed, will transcribe the whole clip (${error})`,
        );
      })
      .finally(() => {
        this.work = null;
        this.pump();
      });
  }

  private async transcribeNextSegment(
    sampleRate: number,
    windowStart: number,
  ): Promise<void> {
    this.analyzedLength = this.length;
    const window = this.recorded.subarray(windowStart, this.length);
    const cut = findSegmentCut(
      await detectSpeechProbabilities(window, sampleRate),
      sampleRate,
      SEGMENT_MIN_MS - ((windowStart - this.consumed) * 1000) / sampleRate,
    );
    if (cut === null || this.stopped) {
      return;
    }

    const segment = this.recorded.subarray(this.consumed, windowStart + cut);
    this.consumed = windowStart + cut;
    getLogger().info(
      `[local-session] transcribing segment ${this.segments.length + 1} (${(segment.length / sampleRate).toFixed(1)}s) while recording`,
    );
    this.segments.push(
      await transcribePiece(segment, sampleRate, this.transcriber),
    );
  }
}

const joinSegments = (
  results: TranscribeAudioResult[],
  transcriptionDurationMs: number,
  clipDurationSec: number,
): TranscriptionSessionResult => {
  const rawTranscript = results
    .map((result) => result.rawTranscript.trim())
    .filter(Boolean)
    .join(" ");
  return {
    rawTranscript,
    metadata: {
      ...results.reduce<TranscribeAudioMetadata>(
        (merged, result) => ({ ...merged, ...result.metadata }),
        {},
      ),
      transcriptionDurationMs,
    },
    warnings: dedup([
      ...results.flatMap((result) => result.warnings),
      ...(rawTranscript
        ? getIncompleteTranscriptWarnings(rawTranscript, clipDurationSec)
        : []),
    ]),
  };
};

/**
 * Transcribes pause-delimited segments while the user is still talking, so
 * that on release only the audio after the last pause is left to transcribe.
 * Anything short of that (no pause, a failed segment, a stream that does not
 * match the recording) transcribes the whole clip at release instead, so the
 * text is never assembled from partial results.
 */
export class LocalTranscriptionSession implements TranscriptionSession {
  private recording: SegmentedRecording | null = null;
  /** Bound once, so a settings change mid-recording cannot send its audio elsewhere. */
  private transcriber = getTranscribeAudioRepo();

  async onBeforeRecordingStart(): Promise<void> {
    this.cleanup();
    this.prepareModel();

    const recording = new SegmentedRecording(this.transcriber);
    this.recording = recording;
    try {
      await recording.subscribe();
    } catch (error) {
      getLogger().warning(
        `[local-session] audio stream unavailable, transcribing at release only (${error})`,
      );
    }
  }

  async onRecordingStart(sampleRate: number): Promise<void> {
    this.recording?.begin(sampleRate);
  }

  async finalize(
    audio: StopRecordingResponse,
  ): Promise<TranscriptionSessionResult> {
    const releasedAt = performance.now();
    const recording = this.recording;
    this.recording = null;
    await recording?.stop();

    const samples = ensureFloat32Array(audio.samples ?? []);
    const wholeClipReason = recording
      ? recording.wholeClipReason(audio.sampleRate, samples)
      : "no audio was streamed";
    if (wholeClipReason) {
      getLogger().info(
        `[local-session] transcribing the whole clip: ${wholeClipReason}`,
      );
    }

    const sampleRate = audio.sampleRate;
    const segmented =
      recording && sampleRate && !wholeClipReason
        ? { recording, sampleRate }
        : null;
    const result = segmented
      ? await this.transcribeTail(segmented, samples, releasedAt, audio)
      : await this.transcribeWholeClip(audio);

    getLogger().info(
      `[local-session] transcript ready ${Math.round(performance.now() - releasedAt)}ms after release (${segmented?.recording.segments.length ?? 0} segments transcribed while recording)`,
    );
    return result;
  }

  cleanup(): void {
    void this.recording?.stop();
    this.recording = null;
  }

  supportsStreaming(): boolean {
    return false;
  }

  setInterimResultCallback(): void {}

  private async transcribeTail(
    {
      recording,
      sampleRate,
    }: { recording: SegmentedRecording; sampleRate: number },
    samples: Float32Array,
    releasedAt: number,
    audio: StopRecordingResponse,
  ): Promise<TranscriptionSessionResult> {
    try {
      const tail = await transcribePiece(
        samples.subarray(recording.consumed),
        sampleRate,
        this.transcriber,
      );
      return joinSegments(
        [...recording.segments, tail],
        Math.round(performance.now() - releasedAt),
        samples.length / sampleRate,
      );
    } catch (error) {
      getLogger().warning(
        `[local-session] tail transcription failed, transcribing the whole clip (${error})`,
      );
      return await this.transcribeWholeClip(audio);
    }
  }

  private async transcribeWholeClip(
    audio: StopRecordingResponse,
  ): Promise<TranscriptionSessionResult> {
    return await new BatchTranscriptionSession(this.transcriber).finalize(
      audio,
    );
  }

  private prepareModel(): void {
    const { modelSize, device } = getAppState().settings.aiTranscription;
    getLocalTranscriptionSidecarManager()
      .prepareModel({
        model: normalizeLocalWhisperModel(modelSize),
        preferGpu: isGpuPreferredTranscriptionDevice(device),
      })
      .catch((error) => {
        getLogger().warning(
          `[local-session] failed to prepare the local model (${error})`,
        );
      });
  }
}
