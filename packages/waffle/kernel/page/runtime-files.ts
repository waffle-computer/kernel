/** The runtime's own files, as the page's server gives them. */
import { unlessAborted } from "../late/aborts.ts"
import { StartClock, type StartLimit, TookTooLong } from "./start-limit.ts"
import {
  RuntimeFileError,
  RuntimeFileFailure as Failure,
} from "../../core/control/runtime-file-error.ts"

/** Gets one file, as `fetchBytes` and `fetchJson` do. `onPiece` is called for whatever comes of it. */
type Get<T> = (path: string, signal?: AbortSignal, onPiece?: () => void) => Promise<T>
export type Load = <T>(get: Get<T>, path: string) => Promise<T>

/** What `loading` may be told. */
export interface HowToLoad {
  readonly signal?: AbortSignal
  readonly startLimit?: StartLimit
}
const urlOf = (path: string): URL => new URL(path, globalThis.location?.href ?? "file:///")

/** Rejects with a `RuntimeFileError` that says what the page can do about it, or with the signal's reason. */
export async function fetchBytes(
  path: string,
  signal?: AbortSignal,
  onPiece = (): void => {},
): Promise<Uint8Array> {
  const url = urlOf(path)
  try {
    const response = await fetch(url, { signal })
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
  work: (load: Load) => Promise<T>,
  { signal, startLimit }: HowToLoad = {},
): Promise<T> {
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
    return await unlessAborted(clock.wait(work(load)), signal)
  } catch (cause) {
    if (!(cause instanceof TookTooLong)) throw cause
    const [first = ""] = missing
    throw new RuntimeFileError(urlOf(first), Failure.UNREACHABLE, { cause })
  } finally {
    over.abort()
  }
}

/** A page whose own script the server doesn't have any more is older than the server. */
const GONE: readonly number[] = [404, 410]
/**
 * What is wrong with the connection or the server, when the script `by` couldn't get another one. The browser says neither which one
 * that was nor what the server has answered, so this asks the server for `by` itself. Undefined when all is right with both.
 */
async function troubleWith(
  by: string,
  cause: unknown,
  signal?: AbortSignal,
): Promise<Error | undefined> {
  const url = urlOf(by)
  try {
    const { ok, status, body } = await fetch(url, { cache: "no-store", signal })
    await body?.cancel()
    if (ok || GONE.includes(status)) return undefined
    return new RuntimeFileError(url, Failure.REFUSED, { status, cause })
  } catch {
    return new RuntimeFileError(url, Failure.UNREACHABLE, { cause })
  }
}
/** The connection may have failed only for a moment. So the server lacks a script only if it still doesn't come once that is over. */
async function importing<T>(get: () => Promise<T>, by: string, signal?: AbortSignal): Promise<T> {
  try {
    return await get()
  } catch (cause) {
    const trouble = await troubleWith(by, cause, signal)
    if (trouble) throw trouble
  }
  try {
    return await get()
  } catch (cause) {
    throw new RuntimeFileError(urlOf(by), Failure.OTHER_VERSION, { cause })
  }
}
/**
 * `loading` for one script of the runtime, which `get` imports. `by` is the `import.meta.url` of whoever asks: the error names that
 * one. The browser doesn't tell of pieces either, so the script has the limit for all of it.
 */
export const loadScript = <T>(get: () => Promise<T>, by: string, how?: HowToLoad): Promise<T> =>
  loading((load) => load((_, signal) => importing(get, by, signal), by), how)
