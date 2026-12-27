/** Programs that nobody vouches for: they are checked, and they get what lets others have their turn. */
import { InterruptProfile, type InterruptRewriteProfile } from "../../../core/interrupt-profile.ts"
import { isFailedAllocation } from "../../../proc/intrinsics/allocation.ts"
import type { Prepared } from "../first-memory.ts"
import { prepare } from "../prepare/prepare.ts"
import { sharesMemory } from "../prepare/shared.ts"
import { sectionsOfStranger } from "../wasm-code.ts"

/**
 * Adds the checks that let the kernel stop a program, also in the middle of a loop. In a program with threads the kernel
 * also takes over the instructions that wait for another thread, which would stop the whole Worker.
 */
export type Admit = (
  source: Uint8Array<ArrayBuffer>,
  options: { readonly profile: InterruptRewriteProfile },
) => Uint8Array<ArrayBuffer>

/** Whatever is added to a program gets the next free numbers. So a program that uses numbers it does not have is refused before that. */
export function admitted(
  source: Uint8Array<ArrayBuffer>,
  admit: Admit,
  checked: boolean,
): Prepared {
  if (!sectionsOfStranger(source)) throw new WebAssembly.CompileError("too many sections")
  if (!WebAssembly.validate(source)) throw new WebAssembly.CompileError("not a valid module")
  try {
    const profile = sharesMemory(source) ? InterruptProfile.Supervised : InterruptProfile.Ordinary
    return prepare(admit(source, { profile }), checked, true)
  } catch (error) {
    if (isFailedAllocation(error) || error instanceof WebAssembly.CompileError) throw error
    // There was memory, so the program is wrong and stays it.
    throw new WebAssembly.CompileError(String(error))
  }
}
