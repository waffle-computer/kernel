/** Once this file is loaded, each small kernel of `../world.ts` has terminals, which it has not by itself. */
import {
  terminalImports,
  addTerminalCalls,
} from "../../../kernel/core-ts/terminals/terminal-calls.ts"
import { Terminals } from "../../../kernel/core-ts/terminals/kernel/tty.ts"
import { type Kernel, modules } from "../core.ts"
import { audits } from "../world.ts"

const known = new WeakMap<Kernel, Terminals>()
export const terminalsOf = (kernel: Kernel): Terminals => known.get(kernel)!

modules.kernel.push((kernel) => void known.set(kernel, new Terminals(kernel)))
modules.calls.push((calls) => {
  // The file store has the same lock, so whoever changes a file looks at the notes of the page too.
  calls.files.lock.onDropped = calls.kernel.mutex.onDropped
  addTerminalCalls(calls, terminalsOf(calls.kernel))
})
modules.imports.push((seat, guest, calls) =>
  terminalImports(seat, guest, calls, terminalsOf(calls.kernel)),
)
audits.push(({ kernel }) => terminalsOf(kernel).audit())
