/** Where a Worker gets the second module of a program, which its forked processes go on in. */
import { companionOf, fetchCopies, forkInside, isPacked } from "./compile.ts"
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
  if (isPacked(source)) return fetchCopies(module, file, (name) => `/programs/${name}`, signal)
  return WebAssembly.compile(companionOf(source, await forkTool(signal)))
}
