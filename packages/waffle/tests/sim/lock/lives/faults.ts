import { ThreadProperty } from "../../engine.ts"
import { fault, Source } from "../changes.ts"
import { LockProperty } from "../properties.ts"
import { LivesProperty } from "./rules.ts"

const { ALONE, FREE, WHOLE, WOKEN } = LockProperty
const { CLEARED, GIVEN_UP, STOPPED, TABLES } = LivesProperty
const { PROGRESS } = ThreadProperty
const { BURIAL, DISK_STATE, KERNEL, LAYOUT, LIVES, LOCK } = Source

export const faults = [
  // As the lock was before the change "Never let two Workers have the kernel's lock when one of them is ended".
  fault(
    "looked-at-then-taken-over",
    ALONE,
    LOCK,
    "    if (replaceOwner(this.words, gone, this.mine | LOCK_WAITERS, this.chaos) === 0) return false\n",
    `    if (this.holder !== gone) return false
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
    "=> ((life >>> 1) << TURN_SHIFT | number) & LOCK_OWNER",
    "=> (life & 0) | number",
  ),
  fault(
    "system-given-up-without-the-lock",
    ALONE,
    LIVES,
    "    await kernel.whenTaken(dismiss, LAST_LOCK_MS)\n",
    "    dismiss()\n",
  ),
  fault(
    "given-up-while-one-is-gone-with-the-lock",
    GIVEN_UP,
    BURIAL,
    "    const { heldLock, undone } = await kernel.recover(number, this.isPointless)\n",
    "    if (this.isOver) return unburied(overMs)\n    const { heldLock, undone } = await kernel.recover(number, this.isPointless)\n",
  ),
  fault(
    "given-up-and-some-not-told",
    GIVEN_UP,
    KERNEL,
    "    for (let worker = 0; worker < MAX_WORKERS; worker++) this.mutex.retire(worker + 1)\n",
    "    for (let worker = 2; worker < MAX_WORKERS; worker++) this.mutex.retire(worker + 1)\n",
  ),
  // Beside the exception for a system that was given up: there only one that is gone may leave the lock taken.
  fault(
    "page-gives-up-and-keeps-the-lock",
    FREE,
    LIVES,
    "    await kernel.whenTaken(dismiss, LAST_LOCK_MS)\n",
    "    await kernel.whenTaken(dismiss, LAST_LOCK_MS)\n    kernel.mutex.tryTake()\n",
  ),
  fault(
    "half-a-change-left",
    WHOLE,
    KERNEL,
    "    const undone = heldLock ? this.mend() : 0\n",
    "    const undone = 0\n    this.words[this.count] = 0\n",
  ),
  // As before the change "End a program when one of its calls breaks down, and give the kernel's lock back at once".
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
    "  abandon(): void {\n    if (this.mutex.held()) {\n",
    "  abandon(): void {\n    if (this.mutex.holder !== 0) {\n",
  ),
  fault(
    "others-who-sleep-forgotten",
    WOKEN,
    LOCK,
    "return Atomics.compareExchange(w, Head.LOCK, seen, this.mine | LOCK_WAITERS) === seen",
    "return Atomics.compareExchange(w, Head.LOCK, seen, this.mine) === seen",
  ),
  // Beside the exception for whoever was told to stop and sleeps on without waking the next one.
  fault(
    "freed-for-a-stopped-one-and-nobody-told",
    WOKEN,
    LOCK,
    "  if (replaceOwner(w, number, 0, chaos) === 0) return false\n  Atomics.notify(w, Head.LOCK, 1)\n",
    "  if (replaceOwner(w, number, 0, chaos) === 0) return false\n",
  ),
  fault(
    "number-free-with-its-mark",
    STOPPED,
    LOCK,
    "(Atomics.load(this.words, at) | IS_RETIRED) + 1)",
    "(Atomics.load(this.words, at) | IS_RETIRED) + 2)",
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
    "  for (const seq of [Head.NAMES, Head.MOVED]) if ((w[seq]! & 1) !== 0) Atomics.store(w, seq, w[seq]! + 1)\n",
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
]
