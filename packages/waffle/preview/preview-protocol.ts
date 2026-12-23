// Preview framing helpers and host relay frame types.

const PREVIEW_FRAMING_HEADERS = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-length",
])

export function isPreviewFramingHeader(name: string): boolean {
  return PREVIEW_FRAMING_HEADERS.has(name.toLowerCase())
}

/** The `type` of each frame on an authenticated preview host exchange. */
export const PreviewFrame = Object.freeze({
  Pull: "pull",
  Accepted: "accepted",
  Head: "head",
  Data: "data",
  End: "end",
  Error: "error",
} as const)
