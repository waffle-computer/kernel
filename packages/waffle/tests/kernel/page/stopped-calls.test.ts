/** What becomes of a page's call about a file when its system is stopped. Nobody has told this one of an end that begins before. */
import { afterEach, beforeEach, expect, test } from "bun:test"
import { System } from "../../../kernel/page/system.ts"
import { Errno, isVfsErrnoError } from "../../../vfs/errno.ts"
import { Head, ROOT_INO } from "../core.ts"
import { PlayedLocks, PlayedWorker, playNoPrograms } from "./played.ts"

let restore = (): void => {}
beforeEach(() => {
  restore = playNoPrograms()
})
afterEach(() => restore())

const LIMIT_MS = 50
/** Somebody has the lock and never gives it back. */
const STUCK = 99

test("a call that waits for a lock that never comes ends a while after its system was stopped", async () => {
  const worker = new PlayedWorker()
  const booting = System.boot({
    locks: new PlayedLocks(),
    saveLimitMs: LIMIT_MS,
    sources: { program: () => worker as unknown as Worker },
  })
  while (!worker.onmessage) await Bun.sleep(1)
  worker.onmessage({ data: { ready: true } })
  const system = await booting
  const { files } = system
  Atomics.store(files.w, Head.LOCK, STUCK)
  const call = files
    .patient(() => files.unlink(ROOT_INO, "/nothing"))
    .catch((error: unknown) => (isVfsErrnoError(error) ? error.errno : error))
  // While the system runs, a call waits for as long as it takes.
  expect(await Promise.race([call, Bun.sleep(4 * LIMIT_MS)])).toBeUndefined()
  await system.stop()
  expect(await call).toBe(Errno.ECANCELED)
})
