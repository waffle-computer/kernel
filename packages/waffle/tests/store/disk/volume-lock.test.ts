/** The lock by which one disk Worker has a volume. */
import { expect, test } from "bun:test"
import { FakeLocks } from "../../../../../tools/waffle-sim/origin/locks.ts"
import { holdLock } from "../../../store/disk/web-locks.ts"
import { HeldTasks } from "../../fixtures/held-tasks.ts"

const LOCK = "volume:one"
/** Longer than any answer takes here. */
const settled = (): Promise<void> => Bun.sleep(5)

test("a wait that is given up just as the lock comes is over only when others can have the lock", async () => {
  const tasks = new HeldTasks()
  const locks = new FakeLocks(tasks)
  const first = Promise.withResolvers<void>()
  void locks.as("first", () => locks.request(LOCK, {}, () => first.promise))
  tasks.run("first")
  const over = new AbortController()
  let isOver = false
  const waiting = holdLock(locks.manager("second"), LOCK, over.signal).finally(
    () => (isOver = true),
  )
  waiting.catch(() => {})
  first.resolve()
  await settled()
  // The browser has given it the lock, and it hasn't heard of that.
  expect([locks.holder(LOCK), tasks.clients]).toEqual(["second", ["second"]])
  over.abort()
  await settled()
  // If it went to sleep now, nobody else could ever have the lock.
  expect([isOver, locks.held(LOCK)]).toEqual([false, true])
  while (tasks.clients.length > 0) {
    tasks.run("second")
    await settled()
  }
  expect([isOver, locks.held(LOCK)]).toEqual([true, false])
  await expect(waiting).rejects.toThrow()
})
