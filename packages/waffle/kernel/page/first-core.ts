/**
 * The core in Rust, which comes while the page still loads what uses it. It is asked for and compiled once, and every Worker gets that
 * module.
 */
import type { GetModule } from "../core/source.ts"
import {
  RuntimeFileError,
  RuntimeFileFailure as Failure,
} from "../../core/control/runtime-file-error.ts"
import { fetchBytes, urlOf } from "./runtime-files.ts"

/**
 * Addresses that gave something of no use, or an error. The browser's own cache may keep either, so the next try asks the server.
 */
const useless = /* @__PURE__ */ new Set<string>()

/** A module with nothing in it. */
const EMPTY = /* @__PURE__ */ Uint8Array.of(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0)
/** Whether the page may compile nothing at all. Each engine has other words for that, so nobody reads them. */
function isForbidden(): boolean {
  try {
    return !new WebAssembly.Module(EMPTY)
  } catch {
    return true
  }
}
/** Why the page can't use a file that came. From then on it gets that one from the server, also in the next runtime. */
export function unusable(address: string, cause: unknown): RuntimeFileError {
  const url = urlOf(address)
  if (isForbidden()) return new RuntimeFileError(url, Failure.FORBIDDEN, { cause })
  useless.add(url.href)
  return new RuntimeFileError(url, Failure.OTHER_VERSION, { cause })
}
async function compiled(address: string, bytes: BufferSource): Promise<WebAssembly.Module> {
  try {
    return await WebAssembly.compile(bytes)
  } catch (cause) {
    throw unusable(address, cause)
  }
}
export const fetchModule: GetModule = async (address, signal, onPiece) => {
  const { href } = urlOf(address)
  const cache = useless.has(href) ? "reload" : undefined
  const bytes = await fetchBytes(address, signal, onPiece, cache).catch((error: unknown) => {
    if (error instanceof RuntimeFileError && error.reason === Failure.REFUSED) useless.add(href)
    throw error
  })
  useless.delete(href)
  const module = compiled(address, bytes as Uint8Array<ArrayBuffer>)
  // Whoever takes it hears of that. Maybe nobody does.
  module.catch(() => {})
  return { module }
}
