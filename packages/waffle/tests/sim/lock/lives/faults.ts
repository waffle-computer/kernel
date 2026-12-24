import { fault, Source } from "../changes.ts"
import { LockProperty } from "../properties.ts"
import { LivesProperty } from "./rules.ts"

const { ALONE, FREE, WHOLE, WOKEN } = LockProperty
const { CLEARED, STOPPED } = LivesProperty
const { BURIAL, CARE, DISK_STATE, KERNEL, LAYOUT, LOCK } = Source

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
    CARE,
    "    await this.kernel.whenTaken(() => this.kernel.dismissAll(), LOCK_LIMIT_MS)\n",
    "    this.kernel.dismissAll()\n",
  ),
  // Beside the exception for a system that was given up: there only one that is gone may leave the lock taken.
  fault(
    "page-gives-up-and-keeps-the-lock",
    FREE,
    CARE,
    "    await this.kernel.whenTaken(() => this.kernel.dismissAll(), LOCK_LIMIT_MS)\n",
    "    await this.kernel.whenTaken(() => this.kernel.dismissAll(), LOCK_LIMIT_MS)\n    this.kernel.mutex.tryTake()\n",
  ),
  fault(
    "half-a-change-left",
    WHOLE,
    KERNEL,
    "    const undone = heldLock ? this.mend() : 0\n",
    "    const undone = 0\n    this.words[this.count] = 0\n",
  ),
  // Beside the exception for sleepers whose waker is gone: once the page is done with that one, there is no excuse.
  fault(
    "recovered-and-nobody-told",
    WOKEN,
    KERNEL,
    `    else await this.whenTaken(() => this.clearAfter(worker, undone), Infinity, isPointless)
    this.wakeEveryone()
`,
    "    else await this.whenTaken(() => this.clearAfter(worker, undone), Infinity, isPointless)\n",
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
]
