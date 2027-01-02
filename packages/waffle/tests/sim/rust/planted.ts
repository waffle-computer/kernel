/** What is different in the kernel's core in Rust when the simulator runs it. */
import { type Mutant, type SuiteMutant, ThreadProperty } from "../engine.ts"
import { fault, Source } from "../lock/changes.ts"
import { takesTheLockAtItsEnd, winsTheLockAgain } from "../lock/lives/faults.ts"
import { LivesProperty } from "../lock/lives/rules.ts"
import { TurnProperty } from "../lock/turns/properties.ts"
import { LockProperty } from "../lock/properties.ts"
import { Crate } from "./crates.ts"
import { diskFaults } from "./disk-faults.ts"
import { diskRestFaults } from "./disk-rest-faults.ts"
import { epollFaults } from "./epoll-faults.ts"
import { familyFaults } from "./family-faults.ts"
import { fastFaults } from "./fast-faults.ts"
import { fifoFaults } from "./fifo-faults.ts"
import { fileLockFaults } from "./file-lock-faults.ts"
import { forkSignalFaults } from "./fork-signal-faults.ts"
import { keptFileFaults } from "./kept-file-faults.ts"
import { NAMES_MOST } from "./limits.ts"
import { maskFaults } from "./mask-faults.ts"
import { nameFaults } from "./name-faults.ts"
import { openFileFaults } from "./open-file-faults.ts"
import { pipeFaults } from "./pipe-faults.ts"
import { socketFaults } from "./socket-faults.ts"
import { terminalFaults } from "./terminal-faults.ts"

const { BRIDGE, BURIAL, HELD, LOCK, NAMES, NEEDS, UNDO } = Crate
const { NO_ERROR, PROGRESS } = ThreadProperty
const { ALONE, FREE, WHOLE, WOKEN } = LockProperty

export const RUST_CHANGES: readonly Mutant[] = [
  // As `few-spins` in `lock/changes.ts`.
  {
    name: "few-spins-in-rust",
    file: LOCK,
    find: "const SPINS: u32 = 200;\n",
    replace: "const SPINS: u32 = 3;\n",
  },
  {
    name: "few-tries-for-names",
    file: NEEDS,
    find: "    const MOST_NAMES: u32 = 4096;\n",
    replace: `    const MOST_NAMES: u32 = ${NAMES_MOST};\n`,
  },
  // A program hears `EIO` of a call that the core can't make, and of a disk that fails too. With a trap the disk suites know which.
  {
    name: "refused-call-traps",
    file: BRIDGE,
    find: "fn no_answer() -> Failure {\n    Errno::EIO.into()\n}\n",
    replace: "fn no_answer() -> Failure {\n    core::arch::wasm32::unreachable()\n}\n",
  },
]
/** Every change takes the lock in the same place and gives it back in the same place, so two suites have to find these. */
const takesTheLockWithItsMark = fault(
  "told-to-stop-and-takes-the-lock",
  ALONE,
  LOCK,
  "    if life(worker) & store::IS_RETIRED != 0 {\n        release_for(mine);\n        return false;\n    }\n",
  "",
)
const freesTheLockAndTellsNobody = fault(
  "freed-and-nobody-told",
  WOKEN,
  LOCK,
  "    if lock.swap(0) & store::LOCK_WAITERS != 0 {\n        lock.notify(1);\n    }\n",
  "    lock.store(0);\n",
)
export const keepsRetiredLock = fault(
  "told-to-stop-and-keeps-the-lock",
  FREE,
  LOCK,
  "        release_for(mine);\n",
  "",
)
export const stopsAnotherOne = fault(
  "another-one-told-to-stop",
  LivesProperty.STOPPED,
  LOCK,
  "        let life = life_of(worker.into());\n        life.store(life.load() | store::IS_RETIRED);\n",
  "        let life = life_of(WorkerId::at(worker.index() ^ 1).into());\n        life.store(life.load() | store::IS_RETIRED);\n",
)
/**
 * `find` is a `let`, or other whole statements, or an expression that can stand in parentheses, and `replace` is what stands
 * there instead. Faults in Rust sources go into one module, which selects a fault at startup. Faults in TypeScript
 * sources go into the bundled program, and those beside the core are registered in suites.ts.
 *
 * The core never hands a held lock across a promise. Its retirement check runs inside the same call that takes the lock, also when
 * freeing files.
 *
 * The waiter-bit fault runs in lock-turns, where burial cannot hide it.
 */
const lives = [
  {
    ...fault(
      "freed-for-a-stopped-one-and-nobody-told",
      WOKEN,
      LOCK,
      "        head().lock().notify(1);\n",
      "",
    ),
    expectedCause: "a stopped Worker released the lock and took it again without waking a waiter",
  },
  {
    ...fault(
      "freed-for-a-stopped-one-and-nobody-woken",
      WOKEN,
      LOCK,
      "        head().lock().notify(1);\n",
      "        head().lock().notify(0);\n",
    ),
    expectedCause: "nobody said that the lock was free",
  },
  takesTheLockWithItsMark,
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
    PROGRESS,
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
  // The next call of this Worker puts it right, so there is a look at the lock before that one.
  fault(
    "broken-call-keeps-the-lock",
    FREE,
    LOCK,
    "        return held.finish();\n",
    "        core::mem::forget(held);\n",
  ),
  fault(
    "broken-call-left-half-done",
    WHOLE,
    LOCK,
    "        settle();\n",
    "        head().undo().put(0);\n",
  ),
  // Here too only that look finds it.
  keepsRetiredLock,
  fault("refused-change-stays", WHOLE, UNDO, "        entry.word().put(entry.before.get());\n", ""),
  // Then a word that has changed twice says what it said in between.
  fault(
    "put-back-oldest-first",
    WHOLE,
    UNDO,
    "    for index in (0..count).rev() {\n        let entry = entry(index);\n        if !is_sequence(entry.word()) {\n            entry.word().store(entry.before.get());\n        }\n    }\n",
    "    for index in 0..count {\n        let entry = entry(index);\n        if !is_sequence(entry.word()) {\n            entry.word().store(entry.before.get());\n        }\n    }\n",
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
  freesTheLockAndTellsNobody,
  fault(
    "number-free-with-its-mark",
    LivesProperty.STOPPED,
    LOCK,
    "(life.load() | store::IS_RETIRED) + 1",
    "(life.load() | store::IS_RETIRED) + 2",
  ),
  stopsAnotherOne,
  // It may be at work under the lock, and whoever waits takes the lock from one with this mark.
  fault(
    "system-given-up-without-the-lock",
    ALONE,
    BURIAL,
    "for_everybody(caller, |locked| {\n        for worker in WorkerId::first(WorkerId::MOST) {\n            locked.retire(worker);\n        }\n        Ok(())\n    })",
    `{
        for worker in WorkerId::first(WorkerId::MOST) {
            let lives = ground::tables::store::head().retired();
            let life = ground::Cut::at(lives, Owner::from(worker).word() as u32);
            life.without_lock().store(life.get() | abi::layout::store::IS_RETIRED);
        }
        let (crate::calls::Caller { worker, .. }, mut outside) = begin(caller);
        lock::wake_everybody(&mut outside, worker);
        Answer::DONE
    }`,
  ),
  // Beside the exception for a system that was given up, whose tables nobody looks at any more.
  fault(
    "blocks-set-aside-instead-of-given-back",
    LivesProperty.TABLES,
    BURIAL,
    "        hand_over(locked, BlockOwner::from(gone), None, 0, 0);\n",
    `        for block in ground::ids::BlockId::first(ground::ids::BlockId::count()) {
            if block.owner().is(None) {
                locked.set(block.owner(), Some(BlockOwner::from(gone)));
            }
        }
`,
  ),
  fault(
    "goes-on-with-what-it-had-left",
    WHOLE,
    LOCK,
    "    if is_owned_as(mine) {\n        return false;\n    }\n",
    "    if is_owned_as(mine) {\n        return true;\n    }\n",
  ),
  // Only the look at each answer finds these.
  fault(
    "stop-left-to-typescript",
    NO_ERROR,
    BURIAL,
    "        locked.retire(gone);\n",
    "        return Err(Refusal::NotHere);\n",
  ),
  fault(
    "burial-left-to-typescript",
    NO_ERROR,
    BURIAL,
    "        recovery::recover(locked, gone);\n",
    "        return Err(Refusal::NotHere);\n",
  ),
  fault(
    "given-up-and-some-not-told",
    LivesProperty.GIVEN_UP,
    BURIAL,
    "            locked.retire(worker);\n",
    "            if worker != WorkerId::at(1) {\n                locked.retire(worker);\n            }\n",
  ),
  fault(
    "page-leaves-handles-of-an-ended-worker-open",
    LivesProperty.CLEARED,
    BURIAL,
    "            release_handle(me, handle);\n",
    "",
  ),
  // What the disk Worker leaves when it ends in the middle of a change.
  fault(
    "names-stay-closed",
    LockProperty.SETTLED,
    UNDO,
    "entry.before.get().wrapping_add(2)",
    "entry.before.get().wrapping_add(1)",
  ),
  // The change was whole, and only readers were not let in yet.
  fault(
    "names-of-a-finished-change-stay-closed",
    LockProperty.SETTLED,
    UNDO,
    "            word.store(word.get().wrapping_add(1));\n",
    "",
  ),
  fault(
    "kept-file-stays-open",
    LivesProperty.CLEARED,
    HELD,
    "            drop_use(locked, me.thread, word);\n",
    "            locked.set(word, None);\n",
  ),
  fault(
    "frees-one-file-and-forgets-the-others",
    LivesProperty.TABLES,
    NAMES,
    "    edit.set(head().dying(), row.next_dying().get());\n",
    "    edit.set(head().dying(), None);\n",
  ),
]
/**
 * This one is in the TypeScript that waits for the lock, so it is not in the module. A Worker gives the lock back in
 * Rust, wins it again while it waits, hears that it has to stop, and keeps it. In the orders of `ends-after-stop-in-rust` a Worker may
 * leave its lock to the page, and there too this one has to be found.
 */
export const keepsWhatItWaitedFor = fault(
  "told-to-stop-and-keeps-the-lock-it-waited-for",
  FREE,
  Source.LOCK,
  "    this.releaseFor(this.owner)\n    this.onRetired()\n",
  "    this.onRetired()\n",
)
/** These are in no module. */
export const faultsInTypeScript = [keepsWhatItWaitedFor, winsTheLockAgain, takesTheLockAtItsEnd]
export const pageGivesUp = fault(
  "page-gives-up-without-a-limit",
  TurnProperty.ANSWERED,
  Source.WAIT,
  "performance.now() - begin > limitMs || isPointless()",
  "performance.now() - begin > Math.min(limitMs, 1) || isPointless()",
)
export const pageKeepsLock = fault(
  "page-gives-up-and-keeps-the-lock",
  FREE,
  Source.LIVES,
  "    if (isWhole) await this.closeVolume()\n",
  "    if (isWhole) await this.closeVolume()\n    Atomics.compareExchange(kernel.mutex.words, Head.LOCK, 0, kernel.mutex.mine)\n",
)
const turns = [
  fault(
    "taken-in-two-steps",
    ALONE,
    LOCK,
    "lock.load() == 0 && lock.exchange(0, mine)",
    "lock.load() == 0 && lock.swap(mine) != i32::MIN",
  ),
  freesTheLockAndTellsNobody,
]
/** Which suite finds which of them. */
export const RustFaults = {
  // Plant the faulty takeover first. Its correct arm still contains the notify that LIVES removes.
  FAST: fastFaults.concat(takesTheLockWithItsMark, freesTheLockAndTellsNobody),
  LIVES: lives,
  TURNS: turns,
  PIPE: pipeFaults,
  EPOLL: epollFaults,
  KEPT_FILES: keptFileFaults,
  OPEN_FILES: openFileFaults,
  FIFO: fifoFaults,
  FILE_LOCKS: fileLockFaults,
  SOCKET: socketFaults,
  TERMINAL: terminalFaults,
  MASK: maskFaults,
  FORK_SIGNALS: forkSignalFaults,
  FAMILIES: familyFaults,
  DISK: diskFaults,
  MANY_NAMES: nameFaults,
  DISK_REST: diskRestFaults,
} as const
/** Each of them once. */
export const RUST_FAULTS: readonly SuiteMutant[] = Array.from(
  new Set<SuiteMutant>(Object.values(RustFaults).flat()),
)
