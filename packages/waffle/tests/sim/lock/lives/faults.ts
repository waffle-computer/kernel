import { ThreadProperty } from "../../engine.ts"
import { fault, Source } from "../changes.ts"
import { LockProperty } from "../properties.ts"
import { LivesProperty } from "./rules.ts"

const { ALONE, FREE, WHOLE, WOKEN } = LockProperty
const { CLEARED, GIVEN_UP, STOPPED, TABLES } = LivesProperty
const { PROGRESS } = ThreadProperty
const { BURIAL, DISK_STATE, KERNEL, LAYOUT, LIVES, LOCK, STORE } = Source

/**
 * The lock is free when the call hears that its Worker has to stop, and taken when the Worker says so. The core in Rust waits for the
 * lock with the same code.
 */
export const winsTheLockAgain = fault(
  "told-to-stop-and-wins-the-lock-again",
  FREE,
  LOCK,
  "    this.releaseFor(this.owner)\n    this.onRetired()\n",
  `    this.releaseFor(this.owner)
    try {
      this.onRetired()
    } finally {
      Atomics.compareExchange(this.words, Head.LOCK, 0, this.mine)
    }
`,
)
/**
 * Beside the exception for a system that was given up. There the lock may stay taken only by a Worker that was told to stop before it
 * won, and that is gone or whose call was cut off with the lock. This one ends in good order.
 */
export const takesTheLockAtItsEnd = fault(
  "told-to-stop-and-takes-the-lock-at-its-end",
  FREE,
  LIVES,
  "    if (tables.kernel instanceof Kernel) tables.kernel.chaos = undefined\n    tidied(tables, context)\n",
  `    if (tables.kernel instanceof Kernel) tables.kernel.chaos = undefined
    tidied(tables, context)
    const { mutex } = tables.kernel
    if (isTold) Atomics.compareExchange(mutex.words, Head.LOCK, 0, mutex.mine)
`,
)

export const faults = [
  // As the lock was before the change "Never let two Workers have the kernel's lock when one of them is ended".
  fault(
    "looked-at-then-taken-over",
    ALONE,
    LOCK,
    "    const lost = replaceOwner(this.words, gone, this.mine | LOCK_WAITERS, this.chaos)\n    if (lost === 0) return false\n",
    `    const lost = gone
    if (this.holder !== gone) return false
    this.chaos?.()
    Atomics.store(this.words, Head.LOCK, this.mine | LOCK_WAITERS)
`,
  ),
  // As before the change "Give the lock back until it is free when a Worker is ended". The lock stays with one that is gone.
  fault(
    "given-back-once",
    PROGRESS,
    LOCK,
    "if (Atomics.compareExchange(w, Head.LOCK, seen, next) === seen) return seen",
    "return Atomics.compareExchange(w, Head.LOCK, seen, next) === seen ? seen : 0",
  ),
  fault(
    "number-without-its-count",
    ALONE,
    LAYOUT,
    "(((life >>> 1) << TURN_SHIFT) | number) & LOCK_OWNER",
    "(life & 0) | number",
  ),
  fault(
    "system-given-up-without-the-lock",
    ALONE,
    KERNEL,
    "    if (!this.core?.dismissAll()) this.change(this, this.dismissAllLocked)\n",
    "    this.dismissAllLocked()\n",
  ),
  fault(
    "given-up-while-one-is-gone-with-the-lock",
    GIVEN_UP,
    BURIAL,
    "    const { heldLock, undone } = await kernel.recover(number, this.isPointless)\n",
    "    if (this.isOver) return unburied(overMs)\n    const { heldLock, undone } = await kernel.recover(number, this.isPointless)\n",
  ),
  // The second wait would hide it.
  fault(
    "given-up-after-a-short-first-wait",
    GIVEN_UP,
    LIVES,
    "    let isWhole = await dismissAll(kernel)\n",
    "    let isWhole = await dismissAll(kernel, 1)\n",
  ),
  fault(
    "given-up-without-a-second-wait",
    GIVEN_UP,
    LIVES,
    "    if (!isWhole) isWhole = await this.getLockBack()\n",
    "",
  ),
  // Whoever is gone with the lock keeps it then.
  fault(
    "given-up-and-nothing-inherited",
    GIVEN_UP,
    LIVES,
    "        await undertaker.inherit(number)\n",
    "        void number\n",
  ),
  fault(
    "given-up-and-some-not-told",
    GIVEN_UP,
    KERNEL,
    "    for (let worker = 0; worker < MAX_WORKERS; worker++) this.mutex.retire(worker + 1)\n",
    "    for (let worker = 2; worker < MAX_WORKERS; worker++) this.mutex.retire(worker + 1)\n",
  ),
  // Beside the exception for a system that was given up. There the lock may stay taken only by a Worker that was told to stop before it
  // won, and that is gone or whose call was cut off with the lock. Nobody has told the page to stop.
  fault(
    "page-gives-up-and-keeps-the-lock",
    FREE,
    LIVES,
    "    if (isWhole) await this.closeVolume()\n",
    "    if (isWhole) await this.closeVolume()\n    kernel.mutex.tryTake()\n",
  ),
  fault(
    "half-a-change-left",
    WHOLE,
    KERNEL,
    "    const undone = heldLock ? this.mend() : 0\n",
    "    const undone = 0\n    this.words[this.count] = 0\n",
  ),
  // A call that breaks down has to undo its change and give the lock back at once.
  fault(
    "broken-call-keeps-the-lock",
    FREE,
    KERNEL,
    "      this.mend()\n      this.mutex.drop()\n",
    "      this.mend()\n",
  ),
  fault(
    "broken-call-left-half-done",
    WHOLE,
    KERNEL,
    "      this.mend()\n      this.mutex.drop()\n",
    "      Atomics.store(this.words, this.count, 0)\n      this.mutex.drop()\n",
  ),
  // Beside the exception for one that is cut off after it has freed the lock.
  fault(
    "broken-call-tells-nobody",
    WOKEN,
    KERNEL,
    "      this.mend()\n      this.mutex.drop()\n",
    "      this.mend()\n      this.mutex.drop.call(Object.create(this.mutex, { wakeOne: { value() {} } }))\n",
  ),
  fault(
    "broken-call-with-the-lock-of-another-one",
    ALONE,
    KERNEL,
    "    if (this.mutex.held() && this.mutex.take()) {\n",
    "    if (this.mutex.holder !== 0) {\n",
  ),
  fault(
    "others-who-sleep-forgotten",
    WOKEN,
    Source.WAIT,
    "if (Atomics.compareExchange(w, Head.LOCK, seen, worker.mine | LOCK_WAITERS) !== seen)",
    "if (Atomics.compareExchange(w, Head.LOCK, seen, worker.mine) !== seen)",
  ),
  // Beside the exception for whoever was told to stop and sleeps on without waking the next one.
  fault(
    "freed-for-a-stopped-one-and-nobody-told",
    WOKEN,
    LOCK,
    "  if (seen !== 0) Atomics.notify(w, Head.LOCK, 1)\n",
    "",
  ),
  fault(
    "freed-for-a-stopped-one-and-nobody-woken",
    WOKEN,
    LOCK,
    "  if (seen !== 0) Atomics.notify(w, Head.LOCK, 1)\n",
    "  if (seen !== 0) Atomics.notify(w, Head.LOCK, 0)\n",
  ),
  // One that was told to stop looks at its mark wherever it gets the lock: in a promise, after a broken call, and when it still has it.
  fault(
    "told-to-stop-and-takes-the-lock-to-free-files",
    ALONE,
    LOCK,
    "    if (this.words[Head.RETIRED + this.owner] !== this.alive) this.leave()\n    // After an earlier",
    "    // After an earlier",
  ),
  fault(
    "told-to-stop-and-tidies-up-under-the-lock",
    ALONE,
    KERNEL,
    "    if (this.mutex.held() && this.mutex.take()) {\n",
    "    if (this.mutex.held()) {\n",
  ),
  // Both are beside the exception for one that breaks down with a lock that it won after it was told to stop.
  fault(
    "told-to-stop-and-keeps-the-lock",
    FREE,
    LOCK,
    "    this.releaseFor(this.owner)\n    this.onRetired()\n",
    "    this.onRetired()\n",
  ),
  winsTheLockAgain,
  takesTheLockAtItsEnd,
  fault(
    "told-to-stop-and-keeps-what-it-had-left",
    ALONE,
    LOCK,
    "    if (this.words[Head.RETIRED + this.owner] !== this.alive) this.leave()\n    // It may have been cut short",
    "    if (!isLeft && this.words[Head.RETIRED + this.owner] !== this.alive) this.leave()\n    // It may have been cut short",
  ),
  fault(
    "number-free-with-its-mark",
    STOPPED,
    LOCK,
    "(Atomics.load(this.words, at) | IS_RETIRED) + 1)",
    "(Atomics.load(this.words, at) | IS_RETIRED) + 2)",
  ),
  fault(
    "page-leaves-handles-of-an-ended-worker-open",
    CLEARED,
    KERNEL,
    "await this.whenTaken(() => handles.close(handle), Infinity, isPointless)",
    "await this.whenTaken(() => 0 * handle, Infinity, isPointless)",
  ),
  fault(
    "undone-before-its-end",
    ALONE,
    BURIAL,
    "    await gone\n    return this.bury(number, started, undefined)\n",
    "    void gone\n    return this.bury(number, started, undefined)\n",
  ),
  fault(
    "names-stay-closed",
    CLEARED,
    DISK_STATE,
    "  for (const seq of [Head.NAMES, Head.MOVED])\n    if ((w[seq]! & 1) !== 0) Atomics.store(w, seq, w[seq]! + 1)\n",
    "",
  ),
  // Beside the exception for a system that was given up, whose tables nobody looks at any more.
  fault(
    "blocks-set-aside-instead-of-given-back",
    TABLES,
    KERNEL,
    "    this.retag(QUARANTINE_TAG + worker, 0)\n",
    "    this.retag(0, QUARANTINE_TAG + worker)\n",
  ),
  fault(
    "asks-and-goes-on",
    STOPPED,
    Source.OWNER,
    "  heed(): void {\n    if (this.mutex.isRetired) this.mutex.onRetired()\n",
    "  heed(): void {\n    if (this.mutex.isRetired) return\n",
  ),
  fault(
    "kept-handle-stays-open",
    CLEARED,
    STORE,
    "  closeKept(): void {\n    if (this.kept === 0) return\n",
    "  closeKept(): void {\n    if (this.kept >= 0) return\n",
  ),
  fault(
    "kept-handle-closed-without-the-lock",
    ALONE,
    STORE,
    "    if (this.kept === 0) return\n    this.begin()\n",
    "    if (this.kept === 0) return\n",
  ),
]
