/**
 * Media & Engine Type Definitions (`runtime/src/kernel/media-cas.ts`).
 *
 * The open mind runtime keeps only portable type definitions here; remote media upload/hydration
 * workers (S3 / external darkroom stores) are intentionally excluded from the open core.
 */

export interface EncodedImage {
  mediaType: 'image/jpeg' | 'image/png' | 'image/webp'
  base64: string
  bytes: number
  sourcePath: string
}

export type ImageEngine = string

export type VideoEngine = string
