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

async function compiled(address: string, bytes: BufferSource): Promise<WebAssembly.Module> {
  try {
    return await WebAssembly.compile(bytes)
  } catch (cause) {
    // It came, but it is no longer what this page expects.
    throw new RuntimeFileError(urlOf(address), Failure.OTHER_VERSION, { cause })
  }
}
export const fetchModule: GetModule = async (address, signal, onPiece, cache) => {
  const bytes = await fetchBytes(address, signal, onPiece, cache)
  const module = compiled(address, bytes as Uint8Array<ArrayBuffer>)
  // Whoever takes it hears of that. Maybe nobody does.
  module.catch(() => {})
  return { module }
}
