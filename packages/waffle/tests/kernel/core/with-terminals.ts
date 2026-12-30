/** Once this file is loaded, each small kernel of `../world.ts` has terminals, which it has not by itself. */
import {
  terminalImports,
  addTerminalCalls,
} from "../../../kernel/core-ts/terminals/terminal-calls.ts"
import { Cc, CC_BYTE, defaultTermios, TermiosWord } from "../../../kernel/tables/termios.ts"
import { Terminals } from "../../../kernel/core-ts/terminals/kernel/tty.ts"
import type { Kernel } from "../core.ts"
import { modules } from "../../../kernel/modules.ts"
import { audits } from "../world.ts"
import { auditTerminals } from "../audit/terminals.ts"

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
audits.push(({ kernel }) => auditTerminals(kernel))

/** Settings without line mode, where a read has a least count and a time limit in tenths of a second. */
export function raw(least: number, tenths: number, local = 0): Uint8Array {
  const words = defaultTermios()
  words[TermiosWord.LFLAG] = local
  words[TermiosWord.OFLAG] = 0
  const bytes = new Uint8Array(words.buffer)
  bytes[CC_BYTE + Cc.MIN] = least
  bytes[CC_BYTE + Cc.TIME] = tenths
  return bytes
}
