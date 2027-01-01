/** The copies for a fork, as a page makes them of a program that the build has not prepared. */
import { loadWafflifyCompanion } from "../../../interrupt/wafflify.ts"
import { companionOf } from "../../../kernel/worker/compile.ts"
import type { Copies, Forking } from "../../../kernel/worker/options.ts"
import { WAFFLIFY } from "../places.ts"

/** What Chromium says when it has no memory for the tool. */
export const NO_MEMORY = new RangeError("WebAssembly.Memory(): could not allocate memory")

export async function madeCopies({ bytes }: Pick<Forking, "bytes">): Promise<Copies> {
  const synthesize = await loadWafflifyCompanion(Bun.pathToFileURL(WAFFLIFY))
  const copies = companionOf(bytes()!, (from) => synthesize(from).bytes)
  return { module: await WebAssembly.compile(copies), hasAll: true }
}
