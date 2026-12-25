/** What the random programs of `together.ts` do with `inotify`. What they read, open, write and close is told then. */
import { Flag } from "../../../kernel/core-ts/terminals/event-calls.ts"
import { ALL_CHANGES, Bit } from "../../../kernel/core-ts/terminals/kernel/watches.ts"
import { Change } from "../../../kernel/core-ts/files/src/shared/witness.ts"
import type { Dice } from "./dice.ts"
import type { Given, Step } from "./together.ts"

const PATHS = ["/open", "/open", "/", "/open/a", "/open/b", "/etc/passwd", "/none"] as const
const MASKS = [
  ALL_CHANGES,
  ALL_CHANGES,
  Change.READ | Change.WRITTEN,
  Change.OPENED | Bit.ONESHOT,
  ALL_CHANGES | Bit.RECURSIVE,
  Change.CLOSED_READER | Bit.MASK_ADD,
  Change.CREATED | Bit.ONLYDIR,
  Change.DELETED | Bit.MASK_CREATE,
  0,
] as const
/** The numbers of the first watches. */
const NUMBERS = 6

export function watchStep(dice: Dice, given: Given, textAt: number): Step {
  const inotify = dice.below(9)
  switch (dice.below(5)) {
    case 0:
      return given("inotify", "", [dice.of([0, Flag.NONBLOCK, Flag.CLOEXEC])])
    case 1: {
      const number = dice.below(NUMBERS)
      return given("forget", `${inotify} ${number}`, [inotify, number])
    }
    default: {
      const [path, mask] = [dice.of(PATHS), dice.of(MASKS)]
      const text = `${inotify} ${path} ${mask.toString(16)}`
      return given("observe", text, [inotify, textAt, path.length, mask], ({ buffer }) => {
        // Browsers don't let `encodeInto` write to shared memory.
        new Uint8Array(buffer, textAt).set(new TextEncoder().encode(path))
      })
    }
  }
}
