/** The runtime's own files, as the page's server gives them. */
import {
  RuntimeFileError,
  RuntimeFileFailure as Failure,
} from "../../core/control/runtime-file-error.ts"

const urlOf = (path: string): URL => new URL(path, globalThis.location?.href ?? "file:///")

/** Rejects with a `RuntimeFileError` that says what the page can do about it, or with the signal's reason. */
export async function fetchBytes(path: string, signal?: AbortSignal): Promise<Uint8Array> {
  const url = urlOf(path)
  try {
    const response = await fetch(url, { signal })
    if (!response.ok) throw new RuntimeFileError(url, Failure.REFUSED, { status: response.status })
    return new Uint8Array(await response.arrayBuffer())
  } catch (cause) {
    signal?.throwIfAborted()
    if (cause instanceof RuntimeFileError) throw cause
    throw new RuntimeFileError(url, Failure.UNREACHABLE, { cause })
  }
}
export async function fetchJson(path: string, signal?: AbortSignal): Promise<unknown> {
  const bytes = await fetchBytes(path, signal)
  try {
    return JSON.parse(new TextDecoder().decode(bytes))
  } catch (cause) {
    throw new RuntimeFileError(urlOf(path), Failure.INVALID, { cause })
  }
}
