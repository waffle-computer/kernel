/** Once this file is loaded, every look at a small kernel of `../world.ts` includes its terminals. */
import { Cc, CC_BYTE, defaultTermios, TermiosWord } from "../../../kernel/tables/termios.ts"
import { audits } from "../world.ts"
import { auditTerminals } from "../audit/terminals.ts"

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
