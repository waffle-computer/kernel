/** Where a Worker gets the second module of a program, which its forked processes go on in. */
import { loadWafflifyCompanion } from "../../interrupt/wafflify.ts"
import { endsAsPrepared } from "../late/source.ts"
import { companionOf, forkFile, forkInside, packedOf, type Synthesize } from "./compile.ts"

/** A program waits for this, and a connection that has died without a word would keep it for minutes. */
const FETCH_MS = 60_000

let synthesizer: Promise<Synthesize> | undefined
async function loadSynthesizer(): Promise<Synthesize> {
  const synthesize = await loadWafflifyCompanion(new URL("/wafflify.wasm", location.origin))
  return (source) => synthesize(source).bytes
}
/** The tool that makes such modules. It is large, so it is loaded when somebody needs it. */
export const synthesized = (): Promise<Synthesize> =>
  (synthesizer ??= loadSynthesizer().catch((error: unknown) => {
    // The next fork asks for it again.
    synthesizer = undefined
    throw error
  }))
/** It comes with a program that the build has prepared, and is made here for any other one. */
export async function companion(
  source: Uint8Array<ArrayBuffer>,
  module: WebAssembly.Module,
  file: number,
  signal: AbortSignal,
): Promise<WebAssembly.Module> {
  const inside = forkInside(module)
  if (inside) return WebAssembly.compile(inside)
  if (endsAsPrepared(source))
    return WebAssembly.compileStreaming(
      fetch(`/programs/${forkFile(packedOf(module).id, file)}`, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(FETCH_MS)]),
      }),
    )
  return WebAssembly.compile(companionOf(source, await synthesized()))
}
