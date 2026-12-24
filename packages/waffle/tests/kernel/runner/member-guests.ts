/** C programs that run at any address, so that several of them can be in one memory. */
import { join } from "node:path"
import type { Run } from "./linked-guests.ts"

/** Whether the source of a program says that it runs in a memory group. */
export const isMember = (text: string): boolean => /#include "group\.h"/.test(text)

/** The kernel's page decides how large the memory may become, up to this. */
const MOST_MEMORY = 4_294_967_296

/** Compiles one, without the C library, which can't run at any address. `clang` is the compiler with its target. */
export async function buildMember(
  source: string,
  clang: readonly string[],
  to: string,
  run: Run,
): Promise<void> {
  const object = `${to}.o`
  const freely = ["-O2", "-ffreestanding", "-fPIC", "-matomics", "-mbulk-memory"]
  await run(clang.concat(freely, ["-c", source, "-o", object]))
  await run(
    [join(clang[0]!, "../wasm-ld"), "-pie", "--experimental-pic", "--no-entry"].concat(
      ["--import-memory", "--shared-memory", `--max-memory=${MOST_MEMORY}`, "--import-table"],
      ["--export=_start", object, "-o", to],
    ),
  )
}
