/** Why the page could not use a file of the runtime. */
export const RuntimeFileFailure = Object.freeze({
  /** No complete response arrived, or Node could not read the file. Trying again may work. */
  UNREACHABLE: "unreachable",
  /** The server answered with an error `status`. After an update, 404 means the page is outdated. */
  REFUSED: "refused",
  /** The server sent something else, such as its fallback page. Trying again gets the same. */
  INVALID: "invalid",
  /**
   * The server answers, but has no such script for this page any more. It mostly has another version of the app by then, so the
   * page has to be loaded again.
   */
  OTHER_VERSION: "other-version",
  /** The page's Content Security Policy lets it compile no WebAssembly. Neither a retry nor a reload changes that. */
  FORBIDDEN: "forbidden",
} as const)
export type RuntimeFileFailure = (typeof RuntimeFileFailure)[keyof typeof RuntimeFileFailure]

const descriptions: Record<RuntimeFileFailure, string> = {
  [RuntimeFileFailure.UNREACHABLE]: "it did not arrive",
  [RuntimeFileFailure.REFUSED]: "the server refused it",
  [RuntimeFileFailure.INVALID]: "the response is not the expected file",
  [RuntimeFileFailure.OTHER_VERSION]:
    "the server has no script for it that this page can use, probably because it has another version by now. Load the page again",
  [RuntimeFileFailure.FORBIDDEN]:
    "the page's Content Security Policy forbids WebAssembly. Add 'wasm-unsafe-eval' to its script-src",
}

/** A running system needed one of the runtime's own files and could not load it. */
export class RuntimeFileError extends Error {
  override readonly name = "RuntimeFileError"
  readonly url: string
  readonly reason: RuntimeFileFailure
  /** The HTTP status, when the server answered. */
  readonly status: number | undefined
  constructor(
    url: URL,
    reason: RuntimeFileFailure,
    { status, cause }: { readonly status?: number; readonly cause?: unknown } = {},
  ) {
    const answer = status === undefined ? "" : ` (HTTP ${status})`
    super(`Could not load ${url.href}: ${descriptions[reason]}${answer}`, { cause })
    this.url = url.href
    this.reason = reason
    this.status = status
  }
}
