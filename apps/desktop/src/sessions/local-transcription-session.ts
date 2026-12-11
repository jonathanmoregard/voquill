import { listen, UnlistenFn } from "@tauri-apps/api/event";
import { dedup } from "@voquill/utilities";
import {
  TranscribeAudioMetadata,
  TranscribeAudioResult,
  transcribeAudio,
} from "../actions/transcribe.actions";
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
} from "../utils/audio.utils";
import {
  isGpuPreferredTranscriptionDevice,
  normalizeLocalWhisperModel,
} from "../utils/local-transcription.utils";
import { getLogger } from "../utils/log.utils";
import { BatchTranscriptionSession } from "./batch-transcription-session";

type AudioChunkPayload = {
  samples: number[];
};

const VAD_INTERVAL_MS = 1_000;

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
  private recorded = new Float32Array(0);
  private length = 0;
  private analyzedLength = 0;
  private stopped = false;
  private work: Promise<void> | null = null;

  constructor(readonly sampleRate: number) {}

  append(samples: number[]): void {
    if (this.stopped) {
      return;
    }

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

  async stop(): Promise<void> {
    this.stopped = true;
    await this.work;
  }

  transcribedAudioMatches(samples: Float32Array): boolean {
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
    if (this.work || this.stopped || this.failed) {
      return;
    }

    const toSamples = (ms: number) => (ms * this.sampleRate) / 1000;
    if (
      this.length - this.consumed < toSamples(SEGMENT_MIN_MS) ||
      this.length - this.analyzedLength < toSamples(VAD_INTERVAL_MS)
    ) {
      return;
    }

    this.work = this.transcribeNextSegment()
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

  private async transcribeNextSegment(): Promise<void> {
    this.analyzedLength = this.length;
    const pending = this.recorded.subarray(this.consumed, this.length);
    const cut = findSegmentCut(
      await detectSpeechProbabilities(pending, this.sampleRate),
      this.sampleRate,
    );
    if (cut === null || this.stopped) {
      return;
    }

    this.consumed += cut;
    getLogger().info(
      `[local-session] transcribing segment ${this.segments.length + 1} (${(cut / this.sampleRate).toFixed(1)}s) while recording`,
    );
    this.segments.push(
      await transcribeAudio({
        samples: pending.subarray(0, cut),
        sampleRate: this.sampleRate,
      }),
    );
  }
}

const joinSegments = (
  results: TranscribeAudioResult[],
  transcriptionDurationMs: number,
): TranscriptionSessionResult => ({
  rawTranscript: results
    .map((result) => result.rawTranscript.trim())
    .filter(Boolean)
    .join(" "),
  metadata: {
    ...results.reduce<TranscribeAudioMetadata>(
      (merged, result) => ({ ...merged, ...result.metadata }),
      {},
    ),
    transcriptionDurationMs,
  },
  warnings: dedup(results.flatMap((result) => result.warnings)),
});

/**
 * Transcribes pause-delimited segments while the user is still talking, so
 * that on release only the audio after the last pause is left to transcribe.
 * Anything short of that (no pause, a failed segment, a stream that does not
 * match the recording) transcribes the whole clip at release instead, so the
 * text is never assembled from partial results.
 */
export class LocalTranscriptionSession implements TranscriptionSession {
  private recording: SegmentedRecording | null = null;
  private unlisten: UnlistenFn | null = null;

  async onRecordingStart(sampleRate: number): Promise<void> {
    this.cleanup();
    this.prepareModel();

    const recording = new SegmentedRecording(sampleRate);
    this.recording = recording;
    try {
      this.unlisten = await listen<AudioChunkPayload>("audio_chunk", (event) =>
        recording.append(event.payload.samples),
      );
    } catch (error) {
      getLogger().warning(
        `[local-session] audio stream unavailable, transcribing at release only (${error})`,
      );
    }
  }

  async finalize(
    audio: StopRecordingResponse,
  ): Promise<TranscriptionSessionResult> {
    const releasedAt = performance.now();
    const recording = this.recording;
    this.cleanup();
    await recording?.stop();

    const samples = ensureFloat32Array(audio.samples ?? []);
    const canUseSegments =
      !!recording &&
      !recording.failed &&
      recording.segments.length > 0 &&
      audio.sampleRate === recording.sampleRate &&
      recording.transcribedAudioMatches(samples);

    const result = canUseSegments
      ? await this.transcribeTail(recording, samples, releasedAt, audio)
      : await this.transcribeWholeClip(audio);

    getLogger().info(
      `[local-session] transcript ready ${Math.round(performance.now() - releasedAt)}ms after release (${canUseSegments ? recording.segments.length : 0} segments transcribed while recording)`,
    );
    return result;
  }

  cleanup(): void {
    this.unlisten?.();
    this.unlisten = null;
    void this.recording?.stop();
    this.recording = null;
  }

  supportsStreaming(): boolean {
    return false;
  }

  setInterimResultCallback(): void {}

  private async transcribeTail(
    recording: SegmentedRecording,
    samples: Float32Array,
    releasedAt: number,
    audio: StopRecordingResponse,
  ): Promise<TranscriptionSessionResult> {
    try {
      const tail = await transcribeAudio({
        samples: samples.subarray(recording.consumed),
        sampleRate: recording.sampleRate,
      });
      return joinSegments(
        [...recording.segments, tail],
        Math.round(performance.now() - releasedAt),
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
    return await new BatchTranscriptionSession().finalize(audio);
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
