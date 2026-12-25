/** Programs that nobody vouches for: they are checked, and they get what lets others have their turn. */
import { InterruptProfile, type InterruptRewriteProfile } from "../../../core/interrupt-profile.ts"
import { isFailedAllocation } from "../../../proc/intrinsics/allocation.ts"
import type { Prepared } from "../first-memory.ts"
import { prepare } from "../prepare/prepare.ts"
import { sharesMemory } from "../prepare/shared.ts"
import { HEADER_BYTES } from "../wasm-code.ts"

/**
 * Adds the checks that let the kernel stop a program, also in the middle of a loop. In a program with threads the kernel
 * also takes over the instructions that wait for another thread, which would stop the whole Worker.
 */
export type Admit = (
  source: Uint8Array<ArrayBuffer>,
  options: { readonly profile: InterruptRewriteProfile },
) => Uint8Array<ArrayBuffer>

/** Far more than compilers write: up to 26 were found, half of them with debug information. */
const MOST_SECTIONS = 1000
const LEB_BITS = 7
const MOST_LEB_BITS = 35
/** Whether there are more. Nobody has looked yet whether `bytes` are a module at all. */
function hasTooManySections(bytes: Uint8Array): boolean {
  let at = HEADER_BYTES
  for (let sections = 0; at < bytes.length; sections++) {
    if (sections === MOST_SECTIONS) return true
    at++
    let size = 0
    for (let shift = 0, more = true; more && shift < MOST_LEB_BITS; shift += LEB_BITS) {
      const byte = bytes[at++] ?? 0
      size += (byte & 0x7f) * 2 ** shift
      more = byte > 0x7f
    }
    at += size
  }
  return false
}
/** Whatever is added to a program gets the next free numbers. So a program that uses numbers it does not have is refused before that. */
export function admitted(
  source: Uint8Array<ArrayBuffer>,
  admit: Admit,
  checked: boolean,
): Prepared {
  if (hasTooManySections(source)) throw new WebAssembly.CompileError("too many sections")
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
