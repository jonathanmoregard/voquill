import { invoke } from "@tauri-apps/api/core";
import { getAppState } from "../store";
import { AudioSamples } from "../types/audio.types";
import { isLinux, isMacOS, isWindows11 } from "./env.utils";
import { getMyUser } from "./user.utils";

const writeString = (view: DataView, offset: number, text: string) => {
  for (let index = 0; index < text.length; index += 1) {
    view.setUint8(offset + index, text.charCodeAt(index));
  }
};

const floatTo16BitPCM = (
  view: DataView,
  offset: number,
  input: Float32Array,
) => {
  for (let index = 0; index < input.length; index += 1) {
    const sample = Math.max(-1, Math.min(1, input[index] ?? 0));
    const value = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
    view.setInt16(offset + index * 2, value, true);
  }
};

export const ensureFloat32Array = (
  samples: number[] | Float32Array,
): Float32Array =>
  samples instanceof Float32Array ? samples : Float32Array.from(samples ?? []);

export const buildWaveFile = (
  samples: Float32Array,
  sampleRate: number,
): ArrayBuffer => {
  const dataLength = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataLength);
  const view = new DataView(buffer);

  writeString(view, 0, "RIFF");
  view.setUint32(4, 36 + dataLength, true);
  writeString(view, 8, "WAVE");
  writeString(view, 12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeString(view, 36, "data");
  view.setUint32(40, dataLength, true);

  floatTo16BitPCM(view, 44, samples);
  return buffer;
};

export const normalizeSamples = (samples: AudioSamples): number[] =>
  Array.isArray(samples) ? samples : Array.from(samples ?? []);

/**
 * Whether the capture device produced no signal at all.
 *
 * A working microphone always dithers: across the recorded clips, even a
 * deliberate tap-and-release with nothing said peaks at 0.05 with 0.5% of its
 * samples at exactly zero. A device that is muted, suspended, or exposing no
 * input stream — a Bluetooth headset in a2dp, say — returns every sample as
 * exactly zero instead. The two cases do not overlap, so this needs no
 * threshold and does not drift with input gain.
 *
 * Worth distinguishing because the two demand opposite responses: silence is a
 * no-op the user intended, no signal is a fault they need told about.
 */
export const hasNoSignal = (samples: AudioSamples): boolean => {
  const values = samples ?? [];
  for (let index = 0; index < values.length; index += 1) {
    if (values[index] !== 0) {
      return false;
    }
  }
  return true;
};

export const resampleAudio = (
  input: Float32Array,
  inputRate: number,
  outputRate: number,
): Float32Array => {
  if (inputRate === outputRate) return input;
  const ratio = inputRate / outputRate;
  const outputLength = Math.ceil(input.length / ratio);
  const output = new Float32Array(outputLength);
  for (let i = 0; i < outputLength; i++) {
    const srcIndex = i * ratio;
    const srcFloor = Math.floor(srcIndex);
    const frac = srcIndex - srcFloor;
    const a = input[srcFloor] ?? 0;
    const b = input[Math.min(srcFloor + 1, input.length - 1)] ?? 0;
    output[i] = a + frac * (b - a);
  }
  return output;
};

export const VAD_SAMPLE_RATE = 16_000;

export const VAD_SPEECH_PROBABILITY = 0.3;

/**
 * Speech frames (32 ms each) a clip needs to count as speech. Measured on real
 * dictation fed to the VAD at its recorded level: a single quiet word yields 11
 * or more, taps, clicks and room noise none.
 */
export const VAD_MIN_SPEECH_FRAMES = 3;

export type SpeechMeasurement = {
  speechFrames: number;
  maxProbability: number;
  containsSpeech: boolean;
};

export const assessSpeech = (probabilities: number[]): SpeechMeasurement => {
  const speechFrames = probabilities.filter(
    (probability) => probability >= VAD_SPEECH_PROBABILITY,
  ).length;
  return {
    speechFrames,
    maxProbability: probabilities.reduce(
      (max, probability) => Math.max(max, probability),
      0,
    ),
    containsSpeech: speechFrames >= VAD_MIN_SPEECH_FRAMES,
  };
};

/** Silero VAD scores one frame per 512 samples at 16 kHz (32 ms). */
export const VAD_FRAME_SAMPLES = 512;

/**
 * Silence a pause needs before a recording is split there. Gaps between words
 * inside a phrase stay well below this; sentence ends and breaths exceed it.
 * Every split risks a spurious sentence break in the text, and transcribing
 * while recording only needs a split every few seconds, so the threshold sits
 * at the conservative end.
 */
export const SEGMENT_PAUSE_MS = 500;

/**
 * Shortest segment split off a recording. Whisper runs a full 30 s window per
 * call and loses accuracy without context, so tiny segments cost more than
 * they save.
 */
export const SEGMENT_MIN_MS = 3_000;

const msToVadFrames = (ms: number): number =>
  Math.ceil((ms * VAD_SAMPLE_RATE) / 1000 / VAD_FRAME_SAMPLES);

/**
 * Sample offset (at `sampleRate`) where a recording can be split: halfway into
 * the last pause of SEGMENT_PAUSE_MS that leaves at least `minSegmentMs`
 * before it, so one segment takes all the audio that is ready. The offset
 * depends only on where the pause starts, so it stays the same however much
 * more of the pause is analysed later.
 */
export const findSegmentCut = (
  probabilities: number[],
  sampleRate: number,
  minSegmentMs: number = SEGMENT_MIN_MS,
): number | null => {
  const pauseFrames = msToVadFrames(SEGMENT_PAUSE_MS);
  const minFrames = msToVadFrames(minSegmentMs);
  let pauseStart = 0;
  let lastCutFrame: number | null = null;

  for (let frame = 0; frame < probabilities.length; frame += 1) {
    if ((probabilities[frame] ?? 0) >= VAD_SPEECH_PROBABILITY) {
      pauseStart = frame + 1;
      continue;
    }

    const cutFrame = pauseStart + Math.floor(pauseFrames / 2);
    if (frame + 1 - pauseStart === pauseFrames && cutFrame >= minFrames) {
      lastCutFrame = cutFrame;
    }
  }

  return lastCutFrame === null
    ? null
    : Math.round(
        (lastCutFrame * VAD_FRAME_SAMPLES * sampleRate) / VAD_SAMPLE_RATE,
      );
};

export const detectSpeechProbabilities = async (
  samples: AudioSamples,
  sampleRate: number,
): Promise<number[]> =>
  await invoke<number[]>("detect_speech_probabilities", {
    samples: Array.from(
      resampleAudio(
        ensureFloat32Array(samples ?? []),
        sampleRate,
        VAD_SAMPLE_RATE,
      ),
    ),
  });

/**
 * Transcription models have no "silence" output class: handed a clip with no
 * speech they emit their highest-prior continuation, often the glossary
 * prompt itself. Not calling the model is the only reliable fix.
 */
export const measureSpeech = async (
  samples: AudioSamples,
  sampleRate: number,
): Promise<SpeechMeasurement> =>
  assessSpeech(await detectSpeechProbabilities(samples, sampleRate));

/**
 * Trailing silence appended to a clip before transcription so speech that
 * runs right up to the stop keypress isn't clipped by the model.
 */
export const TRAILING_SILENCE_MS = 500;

/**
 * Leading window excluded from peak measurement. The interaction chime can
 * bleed into the first moments of a recording and would otherwise set the
 * scale, leaving quiet speech unamplified.
 */
export const PEAK_EXCLUDED_LEADING_MS = 600;

/** Normalization target peak of roughly -3 dBFS. */
export const NORMALIZATION_TARGET_PEAK = 0.708;

/** Maximum normalization gain (+20 dB) so near-silent clips aren't turned into pure noise. */
export const NORMALIZATION_MAX_GAIN = 10;

/**
 * Appends silence to the end of a clip. Whisper-style models tend to drop the
 * final words when speech ends exactly at the clip boundary.
 */
export const appendTrailingSilence = (
  samples: Float32Array,
  sampleRate: number,
  silenceMs: number = TRAILING_SILENCE_MS,
): Float32Array => {
  const padCount = Math.round((sampleRate * silenceMs) / 1000);
  if (samples.length === 0 || padCount <= 0) {
    return samples;
  }
  const padded = new Float32Array(samples.length + padCount);
  padded.set(samples, 0);
  return padded;
};

/**
 * Peak-normalizes a clip for transcription, measuring the peak while
 * excluding the leading chime window so a loud interaction-chime bleed at
 * t=0 doesn't prevent quiet speech from being amplified. Gain is clamped to
 * NORMALIZATION_MAX_GAIN and the output is clamped to [-1, 1] (the excluded
 * leading window may clip, which is acceptable for chime bleed).
 */
export const peakNormalizeForTranscription = (
  samples: Float32Array,
  sampleRate: number,
): Float32Array => {
  if (samples.length === 0) {
    return samples;
  }

  const excludedCount = Math.floor(
    (sampleRate * PEAK_EXCLUDED_LEADING_MS) / 1000,
  );
  // If the whole clip fits inside the excluded window, measure everything.
  const measureStart = excludedCount >= samples.length ? 0 : excludedCount;

  let peak = 0;
  for (let index = measureStart; index < samples.length; index += 1) {
    const magnitude = Math.abs(samples[index] ?? 0);
    if (magnitude > peak) {
      peak = magnitude;
    }
  }

  // Digital silence: amplifying would only manufacture noise.
  if (peak < 1e-6) {
    return samples;
  }

  const gain = Math.min(
    NORMALIZATION_TARGET_PEAK / peak,
    NORMALIZATION_MAX_GAIN,
  );
  if (Math.abs(gain - 1) < 1e-3) {
    return samples;
  }

  const normalized = new Float32Array(samples.length);
  for (let index = 0; index < samples.length; index += 1) {
    normalized[index] = Math.max(-1, Math.min(1, (samples[index] ?? 0) * gain));
  }
  return normalized;
};

export type AudioClip =
  | "start_recording_clip"
  | "stop_recording_clip"
  | "alert_linux_clip"
  | "alert_macos_clip"
  | "alert_windows_10_clip"
  | "alert_windows_11_clip";

export function tryPlayAudioChime(clip: AudioClip): void {
  const state = getAppState();
  const user = getMyUser(state);
  const playInteractionChime = user?.playInteractionChime ?? true;

  if (!playInteractionChime) {
    return;
  }

  invoke<void>("play_audio", { clip }).catch(console.error);
}

function getAlertClip(): AudioClip {
  if (isMacOS()) {
    return "alert_macos_clip";
  }
  if (isLinux()) {
    return "alert_linux_clip";
  }
  if (isWindows11()) {
    return "alert_windows_11_clip";
  }
  return "alert_windows_10_clip";
}

export function playAlertSound(): void {
  const clip = getAlertClip();
  tryPlayAudioChime(clip);
}
