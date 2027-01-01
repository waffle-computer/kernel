/** The copies for a fork, as a page makes them of a packed program when it can't get the files of the build. */
import { loadWafflifyCompanion } from "../../../interrupt/wafflify.ts"
import { companionOf } from "../../../kernel/worker/compile.ts"
import type { Copies, Forking } from "../../../kernel/worker/options.ts"
import { forkInside } from "../../../kernel/worker/packed.ts"
import { undone } from "../../../kernel/worker/undo.ts"
import { WAFFLIFY } from "../places.ts"

/** What Chromium says when it has no memory for the tool. */
export const NO_MEMORY = new RangeError("WebAssembly.Memory(): could not allocate memory")

export async function madeCopies({ module, bytes }: Forking): Promise<Copies> {
  // A small program brings them along.
  const inside = forkInside(module)
  if (inside) return { module: await WebAssembly.compile(inside), hasAll: false }
  const synthesize = await loadWafflifyCompanion(Bun.pathToFileURL(WAFFLIFY))
  const copies = companionOf(undone(bytes()!), (from) => synthesize(from).bytes)
  return { module: await WebAssembly.compile(copies), hasAll: true }
}
