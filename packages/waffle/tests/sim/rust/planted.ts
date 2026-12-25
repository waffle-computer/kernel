/** What is different in the kernel's core in Rust when the simulator runs it. */
import { type Mutant, type SuiteMutant, ThreadProperty } from "../engine.ts"
import { fault } from "../lock/changes.ts"
import { LivesProperty } from "../lock/lives/rules.ts"
import { LockProperty } from "../lock/properties.ts"
import { TurnProperty } from "../lock/turns/properties.ts"
import { Crate } from "./crates.ts"
import { fileLockFaults } from "./file-lock-faults.ts"
import { pipeFaults } from "./pipe-faults.ts"

const { BURIAL, LOCK } = Crate
const { ALONE, WHOLE, WOKEN } = LockProperty
const { COUNTED, EARNED, PAGE } = TurnProperty

/** As `few-spins` in `lock/changes.ts`. */
export const RUST_CHANGES: readonly Mutant[] = [
  {
    name: "few-spins-in-rust",
    file: LOCK,
    find: "const SPINS: u32 = 200;\n",
    replace: "const SPINS: u32 = 3;\n",
  },
]
/**
 * `find` is a `let`, or other whole statements, or an expression that can stand in parentheses, and `replace` is what stands
 * there instead. One module has all of them, and is told with its start which one counts. The same fault in the TypeScript core
 * has the same name. There are more of those, and each of the others has its reason. None is missing because nothing found it.
 *
 * With both cores the same code in TypeScript waits for the lock, steps aside, gives up a system, and sees to what the disk Worker
 * has left. That is most of `lock/turns/faults.ts`, and in `lock/lives/faults.ts`:
 *
 * - `given-up-while-one-is-gone-with-the-lock`, `undone-before-its-end`, `page-gives-up-and-keeps-the-lock`, `names-stay-closed`
 * - `told-to-stop-and-takes-the-lock-to-free-files`: only a wait in a promise gets the lock there.
 * - `told-to-stop-and-keeps-what-it-had-left`: a call in Rust that finds its own lock leaves it to TypeScript.
 *
 * These do no harm here, because somebody puts it right at once:
 *
 * - `others-who-sleep-forgotten`: once the page has buried a Worker, it wakes everybody who sleeps for the lock.
 * - `freed-for-a-stopped-one-and-nobody-told` and `told-to-stop-and-keeps-the-lock`: that Worker asks for the lock once more in
 *   TypeScript. When it hears there that it has to stop, it gives the lock back and wakes the next one.
 * - `broken-call-keeps-the-lock`: what tidies up asks the core in TypeScript next, and that one gives the lock back.
 *
 * And these cannot be written in Rust, because the types refuse them:
 *
 * - `system-given-up-without-the-lock`: only the proof that the lock is taken lets a call tell a Worker to stop.
 * - `blocks-set-aside-instead-of-given-back`: it names nobody as the owner of a block, and a `BlockOwner` is always somebody.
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
  // The lock stays with one that is gone when somebody notes in that moment that they wait.
  fault(
    "given-back-once",
    ThreadProperty.PROGRESS,
    LOCK,
    "        if lock.exchange(seen, word) {\n            return true;\n        }\n",
    "        return lock.exchange(seen, word);\n",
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
    "broken-call-tells-nobody",
    WOKEN,
    LOCK,
    "        // It may have been a call in TypeScript, which says that it is at work.\n        head().at_work().put(0);\n",
    "        head().at_work().put(0);\n        settle();\n        head().lock().store(0);\n        return wake_marked(worker);\n",
  ),
  fault(
    "changed-before-it-is-written-down",
    WHOLE,
    LOCK,
    "        let mut notes = Notes::so_far(self.quiet);\n        let word = notes.note_hot(word);\n        notes.mark_alone().put(word, value);\n",
    "        let mut notes = Notes::so_far(self.quiet);\n        notes.note_hot(word);\n        word.put(value);\n        notes.mark_alone();\n",
  ),
  fault(
    "freed-and-nobody-told",
    WOKEN,
    LOCK,
    "    if lock.swap(0) & store::LOCK_WAITERS != 0 {\n        lock.notify(1);\n    }\n",
    "    lock.store(0);\n",
  ),
  fault(
    "number-free-with-its-mark",
    LivesProperty.STOPPED,
    LOCK,
    "(life.load() | store::IS_RETIRED) + 1",
    "(life.load() | store::IS_RETIRED) + 2",
  ),
  fault(
    "another-one-told-to-stop",
    LivesProperty.STOPPED,
    LOCK,
    "        let life = life_of(worker.into());\n        life.store(life.load() | store::IS_RETIRED);\n",
    "        let life = life_of(WorkerId::at(worker.index() ^ 1).into());\n        life.store(life.load() | store::IS_RETIRED);\n",
  ),
  fault(
    "given-up-and-some-not-told",
    LivesProperty.GIVEN_UP,
    BURIAL,
    "            locked.retire(worker);\n",
    "            if worker != WorkerId::at(1) {\n                locked.retire(worker);\n            }\n",
  ),
]
/** Somebody else than the page says that the page no longer waits. */
const TAKES_MARK_BACK =
  "    let seen = head().turns().load();\n    head().turns().exchange(seen, seen & !store::PAGE_WAITS);\n"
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
  fault(
    "turn-of-a-worker-takes-the-mark-back",
    PAGE,
    LOCK,
    "    head().turns().wake_by(store::ONE_TURN);\n",
    `    head().turns().wake_by(store::ONE_TURN);\n${TAKES_MARK_BACK}`,
  ),
  fault("had-a-turn-and-counts-none", COUNTED, LOCK, "        count_turn();\n", ""),
  fault(
    "turn-counted-before-it-comes",
    EARNED,
    LOCK,
    "    area.has_waited().put(true);\n",
    "    area.has_waited().put(true);\n    count_turn();\n",
  ),
  fault(
    "winner-takes-the-mark-back",
    PAGE,
    LOCK,
    "    if !head().lock().exchange(0, mine) && !spin(worker, mine) {\n        return false;\n    }\n",
    `    if !(head().lock().exchange(0, mine) || spin(worker, mine)) {\n        return false;\n    }\n${TAKES_MARK_BACK}`,
  ),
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
export const RustFaults = {
  LIVES: lives,
  TURNS: turns,
  PIPE: pipeFaults,
  FILE_LOCKS: fileLockFaults,
} as const
export const RUST_FAULTS: readonly SuiteMutant[] = Object.values(RustFaults).flat()
