import { fault, Source } from "../changes.ts"
import { LockProperty } from "../properties.ts"
import { LivesProperty } from "./rules.ts"

const { ALONE, FREE } = LockProperty
const { GIVEN_UP, STOPPED } = LivesProperty
const { BURIAL, LIVES, LOCK, OWNER } = Source

/**
 * The lock is free when the call hears that its Worker has to stop, and taken when the Worker says so. What waits
 * for the lock does that in TypeScript.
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
  "Worker to stop.\n    tidied(tables, context)\n",
  `Worker to stop.
    tidied(tables, context)
    const { mutex } = tables.kernel
    if (isTold) Atomics.compareExchange(mutex.words, Head.LOCK, 0, mutex.mine)
`,
)

/** Beside the core: how the page ends a Worker, and how a Worker asks whether it has to stop. */
export const livesHostFaults = [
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
    "undone-before-its-end",
    ALONE,
    BURIAL,
    "    await gone\n    return this.bury(number, started, undefined)\n",
    "    void gone\n    return this.bury(number, started, undefined)\n",
  ),
  fault(
    "asks-and-goes-on",
    STOPPED,
    OWNER,
    "  heed(): void {\n    if (this.mutex.isRetired) this.mutex.onRetired()\n",
    "  heed(): void {\n    if (this.mutex.isRetired) return\n",
  ),
]
