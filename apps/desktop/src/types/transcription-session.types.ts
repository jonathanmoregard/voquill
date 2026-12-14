import {
  PostProcessMetadata,
  TranscribeAudioMetadata,
} from "../actions/transcribe.actions";

export type StopRecordingResponse = {
  samples: number[] | Float32Array;
  sampleRate?: number;
};

export type TranscriptionSessionResult = {
  rawTranscript: string | null;
  processedTranscript?: string | null;
  metadata: TranscribeAudioMetadata;
  postProcessMetadata?: PostProcessMetadata;
  warnings: string[];
};

export type TranscriptionSessionFinalizeOptions = {
  toneId?: string | null;
  a11yInfo?: unknown;
};

export type InterimResultCallback = (segment: string) => void;

export interface TranscriptionSession {
  /**
   * Runs before the recorder starts. The recorder emits audio while
   * start_recording is still running, and Tauri drops events nobody listens
   * to, so a session that needs every chunk subscribes here.
   */
  onBeforeRecordingStart?(): Promise<void>;
  onRecordingStart(sampleRate: number): Promise<void>;
  finalize(
    audio: StopRecordingResponse,
    options?: TranscriptionSessionFinalizeOptions,
  ): Promise<TranscriptionSessionResult>;
  cleanup(): void;
  supportsStreaming(): boolean;
  setInterimResultCallback(callback: InterimResultCallback): void;
}
