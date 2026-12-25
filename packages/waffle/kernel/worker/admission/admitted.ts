/** Programs that nobody vouches for: they are checked, and they get what lets others have their turn. */
import { isFailedAllocation } from "../../../proc/intrinsics/allocation.ts"
import { prepare, type Prepared } from "../prepare.ts"

/** Adds the checks that let the kernel stop a program, also in the middle of a loop. */
export type Admit = (source: Uint8Array<ArrayBuffer>) => Uint8Array<ArrayBuffer>

/** Whatever is added to a program gets the next free numbers. So a program that uses numbers it does not have is refused before that. */
export function admitted(
  source: Uint8Array<ArrayBuffer>,
  admit: Admit,
  checked: boolean,
): Prepared {
  if (!WebAssembly.validate(source)) throw new WebAssembly.CompileError("not a valid module")
  try {
    return prepare(admit(source), checked, true)
  } catch (error) {
    if (isFailedAllocation(error) || error instanceof WebAssembly.CompileError) throw error
    // There was memory, so the program is wrong and stays it.
    throw new WebAssembly.CompileError(String(error))
  }
}
