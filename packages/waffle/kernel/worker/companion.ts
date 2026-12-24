/** Where a Worker gets the second module of a program, which its forked processes go on in. */
import { companionOf, fetchCopies, forkFile, forkInside, isPacked, packedOf } from "./compile.ts"
import { forkTool } from "./fork-tool.ts"

/** It comes with a program that the build has prepared, and is made here for any other one. */
export async function companion(
  source: Uint8Array<ArrayBuffer>,
  module: WebAssembly.Module,
  file: number,
  signal: AbortSignal,
): Promise<WebAssembly.Module> {
  const inside = forkInside(module)
  if (inside) return WebAssembly.compile(inside)
  if (isPacked(source))
    return fetchCopies(`/programs/${forkFile(packedOf(module).id, file)}`, signal)
  return WebAssembly.compile(companionOf(source, await forkTool(signal)))
}
