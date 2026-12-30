/** The runtime's own files, as the page's server gives them. */
import { unlessAborted } from "../late/aborts.ts"
import { ScriptRequests } from "./script-requests.ts"
import { StartClock, type StartLimit, TookTooLong } from "./start-limit.ts"
import {
  RuntimeFileError,
  RuntimeFileFailure as Failure,
} from "../../core/control/runtime-file-error.ts"

/** Gets one file, as `fetchBytes` and `fetchJson` do. `onPiece` is called for whatever comes of it. */
type Get<T> = (path: string, signal?: AbortSignal, onPiece?: () => void) => Promise<T>
export type Load = <T>(get: Get<T>, path: string) => Promise<T>

/** The program list, then the core. Both can start before the script that uses them arrives. */
export class FirstFiles {
  private readonly over = new AbortController()
  private previous: Promise<void> | undefined

  /** A failed speculative request is forgotten. Once claimed, its progress and any error go to the waiting start. */
  begin<T>(get: Get<T>, address: string): Get<T> {
    let moved = (): void => {}
    const ask = (): Promise<T> => {
      this.over.signal.throwIfAborted()
      return get(address, this.over.signal, () => moved())
    }
    let first: Promise<T> | undefined = this.previous ? this.previous.then(ask) : ask()
    this.previous = first.then(
      () => {},
      () => {
        first = undefined
      },
    )
    return (path, signal, onPiece = () => {}) => {
      if (!first || path !== address) return get(path, signal, onPiece)
      const file = first
      first = undefined
      moved = onPiece
      signal?.addEventListener("abort", this.end, { once: true })
      return file
    }
  }
  readonly end = (): void => this.over.abort()
}

/** What `loading` may be told. */
export interface HowToLoad {
  readonly signal?: AbortSignal
  readonly startLimit?: StartLimit
  /** Only a test has its own one. */
  readonly requestsTo?: RequestsTo
}
type RequestsTo = (origin: string) => Pick<ScriptRequests, "urls" | "stop">
const browserRequests: RequestsTo = (origin) => new ScriptRequests(origin)
export const urlOf = (path: string): URL => new URL(path, globalThis.location?.href ?? "file:///")

/** Rejects with a `RuntimeFileError` that says what the page can do about it, or with the signal's reason. */
export async function fetchBytes(
  path: string,
  signal?: AbortSignal,
  onPiece = (): void => {},
  cache?: RequestCache,
): Promise<Uint8Array> {
  const url = urlOf(path)
  try {
    const response = await fetch(url, { signal, ...(cache && { cache }) })
    if (!response.ok) throw new RuntimeFileError(url, Failure.REFUSED, { status: response.status })
    onPiece()
    return new Uint8Array(await new Response(told(response.body, onPiece)).arrayBuffer())
  } catch (cause) {
    signal?.throwIfAborted()
    if (cause instanceof RuntimeFileError) throw cause
    throw new RuntimeFileError(url, Failure.UNREACHABLE, { cause })
  }
}
export async function fetchJson(
  path: string,
  signal?: AbortSignal,
  onPiece?: () => void,
): Promise<unknown> {
  const bytes = await fetchBytes(path, signal, onPiece)
  try {
    return JSON.parse(new TextDecoder().decode(bytes))
  } catch (cause) {
    throw new RuntimeFileError(urlOf(path), Failure.INVALID, { cause })
  }
}

type Body = ReadableStream<Uint8Array<ArrayBuffer>>
const told = (body: Body | null, onPiece: () => void): Body | null =>
  body &&
  body.pipeThrough(
    new TransformStream({
      transform(piece, out) {
        onPiece()
        out.enqueue(piece)
      },
    }),
  )

/**
 * `work` loads what a start needs, all at the same time if it likes. The browser asks for some files only after others, so all have
 * time for as long as something comes for any of them. When nothing does, the first one that is missing is unreachable. What `work`
 * does with files that are there, such as compiling them, has no limit.
 */
export async function loading<T>(
  work: (load: Load, over: AbortSignal) => Promise<T>,
  { signal, startLimit }: HowToLoad = {},
): Promise<T> {
  signal?.throwIfAborted()
  const over = new AbortController()
  const missing = new Set<string>()
  const clock = new StartClock("the server", startLimit, () => missing.size > 0)
  const load: Load = async (get, path) => {
    missing.add(path)
    const file = await get(path, over.signal, clock.moved)
    missing.delete(path)
    return file
  }
  try {
    return await unlessAborted(clock.wait(work(load, over.signal)), signal)
  } catch (cause) {
    if (!(cause instanceof TookTooLong)) throw cause
    const [first = ""] = missing
    throw new RuntimeFileError(urlOf(first), Failure.UNREACHABLE, { cause })
  } finally {
    // Nobody can stop a hash, a compile or an import. The clock would go on for as long as those.
    clock.stop()
    over.abort()
  }
}

/** A page whose script the server doesn't have any more is older than the server. */
const GONE: readonly number[] = [404, 410]
/** What a browser takes for a script. */
const JAVASCRIPT = /^(?:text|application)\/(?:x-)?(?:java|ecma)script\b/i

/** What the server says about one of the scripts. Undefined when it has it. */
async function troubleWith(
  url: URL,
  cause: unknown,
  signal?: AbortSignal,
): Promise<Error | undefined> {
  try {
    const { ok, status, headers, body } = await fetch(url, { cache: "no-store", signal })
    await body?.cancel()
    const isOther = ok && !JAVASCRIPT.test(headers.get("content-type") ?? "")
    if (isOther || GONE.includes(status))
      return new RuntimeFileError(url, Failure.OTHER_VERSION, { cause })
    return ok ? undefined : new RuntimeFileError(url, Failure.REFUSED, { status, cause })
  } catch {
    return new RuntimeFileError(url, Failure.UNREACHABLE, { cause })
  }
}
/** The same for the script `by` and all that the browser has asked for since. */
async function troubleOf(
  by: URL,
  requests: ReturnType<RequestsTo>,
  cause: unknown,
  signal?: AbortSignal,
): Promise<Error | undefined> {
  // The script came, but it is no longer what this page expects.
  if (cause instanceof SyntaxError)
    return new RuntimeFileError(by, Failure.OTHER_VERSION, { cause })
  const own = await troubleWith(by, cause, signal)
  if (own) return own
  const others = requests.urls.filter(({ href }) => href !== by.href)
  const all = await Promise.all(others.map((url) => troubleWith(url, cause, signal)))
  return all.find((trouble) => trouble !== undefined)
}
const TRIES = 2
/**
 * Imports a script. The browser doesn't say why one didn't come, so this asks the server. When that has all of them, the connection has
 * failed only for a moment, and the import is tried once more. After that the page may try again, but need not be loaded again.
 */
async function importing<T>(
  get: () => Promise<T>,
  by: URL,
  requests: ReturnType<RequestsTo>,
  signal?: AbortSignal,
): Promise<T> {
  let failure: unknown
  for (let tries = 0; tries < TRIES; tries++) {
    try {
      return await get()
    } catch (cause) {
      const trouble = await troubleOf(by, requests, cause, signal)
      if (trouble) throw trouble
      failure = cause
    }
  }
  throw new RuntimeFileError(by, Failure.UNREACHABLE, { cause: failure })
}
/**
 * `loading` for one script of the runtime, which `get` imports. `by` is the `import.meta.url` of whoever asks: the error names that
 * one, or the one that is missing. The browser doesn't tell of pieces either, so the script has the limit for all of it.
 */
export async function loadScript<T>(
  get: () => Promise<T>,
  by: string,
  { requestsTo = browserRequests, ...how }: HowToLoad = {},
): Promise<T> {
  const url = urlOf(by)
  const requests = requestsTo(url.origin)
  try {
    return await loading(
      (load) => load((_, signal) => importing(get, url, requests, signal), by),
      how,
    )
  } finally {
    // The import itself may go on for longer.
    requests.stop()
  }
}
