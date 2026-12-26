export type MediaKind = "video" | "audio" | "image";

export function mediaKind(file: string): MediaKind {
  if (/\.(png|jpe?g|webp|avif|gif|svg)$/i.test(file)) return "image";
  if (/\.(wav|mp3|m4a|aac|aiff?|caf|flac|ogg)$/i.test(file)) return "audio";
  return "video";
}
