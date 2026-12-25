/** What is different in the kernel's core in Rust when the simulator runs it. */
import { join } from "node:path"
import type { Mutant, SuiteMutant } from "../engine.ts"
import { LivesProperty } from "../lock/lives/rules.ts"
import { LockProperty } from "../lock/properties.ts"
import { TurnProperty } from "../lock/turns/properties.ts"

export const CRATES = join(import.meta.dir, "../../../../../crates/kernel")
export const RustSource = {
  LOCK: join(CRATES, "ground/src/lock.rs"),
  BURIAL: join(CRATES, "core/src/burial.rs"),
} as const
const { ALONE, WHOLE, WOKEN } = LockProperty
const { LOCK, BURIAL } = RustSource

/** As `few-spins` in `lock/changes.ts`. */
export const RUST_CHANGES: readonly Mutant[] = [
  {
    name: "few-spins-in-rust",
    file: LOCK,
    find: "const SPINS: u32 = 200;\n",
    replace: "const SPINS: u32 = 3;\n",
  },
]
const fault = (
  name: string,
  caughtBy: string,
  file: string,
  find: string,
  replace: string,
): SuiteMutant => ({ name, caughtBy, file, find, replace })
const { COUNTED, EARNED } = TurnProperty
/**
 * `find` is a `let`, or other whole statements, or an expression that can stand in parentheses, and `replace` is what stands
 * there instead. One module has all of them, and is told with its start which one counts. The same fault in the TypeScript core
 * has the same name.
 */
const lives = [
  fault(
    "told-to-stop-and-takes-the-lock",
    ALONE,
    LOCK,
    "    if life(worker) & store::IS_RETIRED != 0 {\n        release_for(mine);\n        return false;\n    }\n",
    "",
  ),
  fault(
    "told-to-stop-and-tidies-up-under-the-lock",
    ALONE,
    LOCK,
    "is_owned_as(mine) && may_keep(worker, mine)",
    "is_owned_as(mine)",
  ),
  fault(
    "looked-at-then-taken-over",
    ALONE,
    LOCK,
    "        if lock.exchange(seen, word) {\n            return true;\n        }\n",
    "        lock.store(word);\n        return true;\n",
  ),
  fault(
    "number-without-its-count",
    ALONE,
    LOCK,
    "(turns as i32 | worker.word()) & store::LOCK_OWNER",
    "worker.word() | (turns & 0) as i32",
  ),
  fault(
    "half-a-change-left",
    WHOLE,
    LOCK,
    "    let settled = settle();\n",
    "    let settled = 0;\n",
  ),
  fault(
    "broken-call-left-half-done",
    WHOLE,
    LOCK,
    "        settle();\n",
    "        head().undo().put(0);\n",
  ),
  fault(
    "broken-call-with-the-lock-of-another-one",
    ALONE,
    LOCK,
    "head().lock().load() & store::LOCK_OWNER == mine",
    "head().lock().load() != 0",
  ),
  fault(
    "changed-before-it-is-written-down",
    WHOLE,
    LOCK,
    "        let mut notes = Notes::so_far(self.quiet);\n        let word = notes.note_hot(word);\n        notes.mark_alone().put(word, value);\n",
    "        let mut notes = Notes::so_far(self.quiet);\n        notes.note_hot(word);\n        word.put(value);\n        notes.mark_alone();\n",
  ),
  fault(
    "given-back-and-nobody-told",
    WOKEN,
    LOCK,
    "    if lock.swap(0) & store::LOCK_WAITERS != 0 {\n        lock.notify(1);\n    }\n",
    "    lock.store(0);\n",
  ),
  fault(
    "others-who-sleep-forgotten",
    WOKEN,
    LOCK,
    "owner_word(worker, life(worker)) | store::LOCK_WAITERS",
    "owner_word(worker, life(worker))",
  ),
  fault(
    "freed-for-a-stopped-one-and-nobody-told",
    WOKEN,
    LOCK,
    "    if replace(store::LOCK_OWNER, mine, 0) {\n        head().lock().notify(1);\n    }\n",
    "    replace(store::LOCK_OWNER, mine, 0);\n",
  ),
  fault(
    "number-free-with-its-mark",
    LivesProperty.STOPPED,
    LOCK,
    "(life.load() | store::IS_RETIRED) + 1",
    "(life.load() | store::IS_RETIRED) + 2",
  ),
  fault(
    "given-up-and-some-not-told",
    LivesProperty.GIVEN_UP,
    BURIAL,
    "            locked.retire(worker);\n",
    "            if worker != WorkerId::at(1) {\n                locked.retire(worker);\n            }\n",
  ),
]
const turns = [
  fault(
    "taken-in-two-steps",
    ALONE,
    LOCK,
    "lock.load() == 0 && lock.exchange(0, mine)",
    "lock.load() == 0 && lock.swap(mine) != i32::MIN",
  ),
  fault(
    "turn-counted-and-not-told",
    WOKEN,
    LOCK,
    "    head().turns().wake_by(store::ONE_TURN);\n",
    "    head().turns().store(head().turns().load().wrapping_add(store::ONE_TURN));\n",
  ),
  fault("had-a-turn-and-counts-none", COUNTED, LOCK, "        count_turn();\n", ""),
  // Whoever has the lock at once says so too.
  fault(
    "turn-counted-without-a-wait",
    EARNED,
    LOCK,
    "    if !head().lock().exchange(0, mine) && !spin(worker, mine) {\n        return false;\n    }\n",
    "    if !head().lock().exchange(0, mine) && !spin(worker, mine) {\n        return false;\n    }\n    worker.area().has_waited().put(true);\n    worker.area().has_wakes().put(true);\n",
  ),
]
/** Which suite finds which of them. */
export const RustFaults = { LIVES: lives, TURNS: turns } as const
export const RUST_FAULTS: readonly SuiteMutant[] = lives.concat(turns)
