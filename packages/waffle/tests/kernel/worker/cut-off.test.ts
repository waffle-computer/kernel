/** A call of a program that is cut off in the middle of a change: others get the lock as soon as the program has left it. */
import { expect } from "bun:test"
import { whenStepped } from "../../../kernel/worker/stepped.ts"
import { sh } from "../../../kernel/worker/driver.ts"
import { after, Mishap } from "../../../../../lab/combined/core/mishap.ts"
import { bootReleased } from "../check.ts"
import { Core, coreNamed } from "../core/builds.ts"
import { testReleased } from "../program-tests.ts"

/** The build that a page gets has no place where it could be cut off. */
const canStop = coreNamed(process.env.LAB_CORE) !== Core.RUST
const test = canStop ? testReleased : testReleased.skip

test("a program that traps with the lock has given it back before anything else happens", async () => {
  /** Who had the lock when the Worker said that a program had failed. */
  const holders: number[] = []
  const host = await bootReleased({
    stepped: true,
    diagnostic: () => void holders.push(host.kernel.mutex.holder),
  })
  const { kernel } = host
  let traps = 0
  const trap = after(0, Mishap.TRAP, kernel.words, kernel.worker, () => {
    whenStepped(undefined)
    traps++
  })
  whenStepped(() => {
    if (kernel.mutex.held()) trap()
  })
  const { out } = await sh(host, "cat /etc/passwd | wc -c; echo went on")
  whenStepped(undefined)
  expect(out).toEndWith("went on\n")
  expect(traps).toBe(1)
  expect(holders).toEqual([0])
  expect(kernel.audit()).toEqual([])
})
