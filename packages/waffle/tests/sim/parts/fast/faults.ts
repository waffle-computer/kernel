import { fault } from "../../lock/changes.ts"
import { LockProperty } from "../../lock/properties.ts"
import { Source } from "../changes.ts"
import { TABLES } from "../rules.ts"

const { FAST } = Source
const { ALONE, WOKEN } = LockProperty

export const faults = [
  // As before the change "Never let two Workers have the kernel's lock when one of them is ended".
  fault(
    "gives-back-a-lock-that-was-taken-over",
    ALONE,
    FAST,
    "    step?.()\n    kernel.mutex.releaseFor(owner)\n    return false\n",
    "    drop()\n    return false\n",
  ),
  fault(
    "goes-on-after-its-mark",
    ALONE,
    FAST,
    "    if (w[HEAD + Head.RETIRED + owner] === alive) {\n",
    "    if (alive !== 0 || w[HEAD + Head.RETIRED + owner] === alive) {\n",
  ),
  fault(
    "gives-the-lock-back-and-tells-nobody",
    WOKEN,
    FAST,
    "    if ((Atomics.exchange(words, HEAD + Head.LOCK, 0) & LOCK_WAITERS) !== 0) Atomics.notify(words, HEAD + Head.LOCK, 1)\n",
    "    Atomics.exchange(words, HEAD + Head.LOCK, 0)\n",
  ),
  fault(
    "counts-one-more-before-it-is-noted",
    TABLES,
    FAST,
    "      mark(3)\n      w[refs] = w[refs]! + 1\n",
    "      w[refs] = w[refs]! + 1\n      mark(3)\n",
  ),
]
