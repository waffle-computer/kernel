/**
 * Writes the answers of the cases anew, for somebody who then reads what has changed:
 *
 *   LAB_CORE_MODULES=/tmp/core bun tests/kernel/compare/write-answers.ts [--side-by-side N] [WORDS...]
 *
 * Only cases with one of the words in their name. An answer is not written when the core breaks a rule of the tables, or when this
 * computer's Linux does something else and the case doesn't say why. When the world with which all cases begin is another one, only a
 * run without words writes that.
 */
import { standInForBuild } from "../runner/stand-in.ts"

standInForBuild()
await import("./writing.ts")
