import { AUTO_LANGUAGE } from "./language.utils";

export const buildDeepgramWebSocketUrl = (args: {
  sampleRate: number;
  language?: string;
}): string => {
  const params = new URLSearchParams({
    encoding: "linear16",
    sample_rate: String(args.sampleRate),
    model: "nova-3",
    punctuate: "true",
    smart_format: "true",
    interim_results: "true",
    endpointing: "300",
    language:
      args.language && args.language !== AUTO_LANGUAGE
        ? args.language
        : "multi",
  });

  return `wss://api.deepgram.com/v1/listen?${params.toString()}`;
};
