/** The page reads programs into files. A Worker can read one straight into the compiler instead. */
export interface Download {
  readonly href: string
  readonly limit: number
}
export const tooMuch = ({ href, limit }: Download): RangeError =>
  new RangeError(`Program download exceeds ${limit} bytes: ${href}`)

export function checkResponse(response: Response, url?: Download): number {
  if (!response.ok)
    throw new Error(`Program fetch failed: ${url?.href ?? response.url} (${response.status})`)
  const said = Number(response.headers.get("Content-Length"))
  if (url && said > url.limit) throw tooMuch(url)
  return Number.isSafeInteger(said) && said > 0 ? said : 0
}

/** A fetch can give the entire file as one chunk. Bound both port transfers and the pieces inspected for the Wasm header. */
const PIECE_BYTES = 256 * 1024
export function piecesOf(source: ReadableStreamDefaultReader<Uint8Array> | Uint8Array) {
  let left = source instanceof Uint8Array ? source : undefined
  return async (): Promise<Uint8Array | undefined> => {
    if (!left?.length) {
      if (source instanceof Uint8Array) return undefined
      const next = await source.read()
      if (next.done) return undefined
      left = next.value
    }
    const piece = left.length > PIECE_BYTES ? left.subarray(0, PIECE_BYTES) : left
    left = left.length > piece.length ? left.subarray(piece.length) : undefined
    return piece
  }
}

/** The page sends one of these for each request from the compiler. */
export const End = { DONE: "done", STOP: "stop" } as const
export type Piece = Uint8Array | (typeof End)[keyof typeof End]

/** Ordinary load errors cross the Worker boundary without the Worker's stack or diagnostic log. */
export const Failure = {
  DOWNLOAD: "download",
  TYPE: "type",
  RANGE: "range",
  INVALID: "invalid",
  REFUSED: "refused",
  ENGINE: "engine",
} as const
export interface StreamFailure {
  readonly failure: (typeof Failure)[keyof typeof Failure]
  readonly message: string
}
export class WorkerEnded extends Error {}
