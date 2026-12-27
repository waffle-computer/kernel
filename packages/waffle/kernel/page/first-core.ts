/**
 * The core in Rust, which comes while the page still loads what uses it. It is asked for and compiled once, and every Worker gets that
 * module.
 */
import type { Compiling, GetModule } from "../core/source.ts"
import {
  RuntimeFileError,
  RuntimeFileFailure as Failure,
} from "../../core/control/runtime-file-error.ts"
import { fetchBytes } from "./runtime-files.ts"

async function compiled(address: string, bytes: BufferSource): Promise<WebAssembly.Module> {
  try {
    return await WebAssembly.compile(bytes)
  } catch (cause) {
    // It came, but it is no longer what this page expects.
    throw new RuntimeFileError(new URL(address), Failure.OTHER_VERSION, { cause })
  }
}
export const fetchModule: GetModule = async (address, signal, onPiece) => {
  const bytes = await fetchBytes(address, signal, onPiece)
  const module = compiled(address, bytes as Uint8Array<ArrayBuffer>)
  // Whoever takes it hears of that. Maybe nobody does.
  module.catch(() => {})
  return { module }
}

interface First {
  readonly address: string
  readonly file: Promise<Compiling>
}
export class FirstCore {
  private readonly over = new AbortController()
  private first: First | undefined
  /** Hears of the pieces once somebody waits for them. */
  private onPiece = (): void => {}

  /** One that fails before somebody takes it is forgotten. Whoever wants it asks again then, and hears why that fails. */
  begin(address: string): void {
    const file = fetchModule(address, this.over.signal, () => this.onPiece())
    const first = { address, file }
    this.first = first
    file.catch(() => this.forget(first))
  }
  readonly get: GetModule = (address, signal, onPiece = () => {}) => {
    const { first } = this
    if (first?.address !== address) return fetchModule(address, signal, onPiece)
    this.first = undefined
    this.onPiece = onPiece
    signal?.addEventListener("abort", this.end, { once: true })
    return first.file
  }
  /** What hasn't come by now doesn't come any more. */
  readonly end = (): void => this.over.abort()
  private forget(first: First): void {
    if (this.first === first) this.first = undefined
  }
}
