/**
 * The page cuts a file with more pages than one step takes away, and somebody else has the lock before one of the steps. The page can't
 * wait for them then. It says that the file is cut only when all of it is, and the open file of a program sees no half of it.
 */
import { afterAll, afterEach, expect, test } from "bun:test"
import { STEP_PAGES } from "../../../../../kernel/tables/store.ts"
import { TimedCore } from "../../../core/checked.ts"
import { Core } from "../../../core/builds.ts"
import { holderOf, LockKeeper } from "../../../lock-keeper.ts"
import { chooseForFile } from "../../../scene.ts"
import type { FileRuntime } from "../files/file-runtime.ts"
import { closing, endAll, start } from "./product.ts"

const core = await chooseForFile(afterAll)
afterEach(endAll)

const PAGE = 4096
/** Three steps for all of it. */
const LONG = 2 * STEP_PAGES * PAGE + 100
const SHORT = 3 * PAGE + 5
const ROOM = { pages: 4 * STEP_PAGES }
/** No Worker of the runtime has this number. */
const RIVAL = 7
/** Each step looks once on the clock before it takes the lock. No cut has more. */
const STEPS = 6

type Root = Awaited<ReturnType<FileRuntime["filesystem"]["root"]>>
const WAYS: Readonly<Record<string, readonly [size: number, (root: Root) => Promise<void>]>> = {
  "an open that empties it": [
    0,
    async (root) => (await root.open("log", { access: "write", truncate: true })).close(),
  ],
  "a truncate to nothing": [0, (root) => truncate(root, 0)],
  "a truncate to a part": [SHORT, (root) => truncate(root, SHORT)],
}
async function truncate(root: Root, size: number): Promise<void> {
  const file = await root.open("log", { access: "write" })
  await closing(file, file.truncate(BigInt(size)))
}
function clockOf({ core: page }: FileRuntime): TimedCore {
  const clock = page?.forNotes
  if (clock instanceof TimedCore) return clock
  throw new Error("no clock for the page")
}

const cases = Object.entries(WAYS).flatMap(([what, [size, cut]]) =>
  Array.from({ length: STEPS }, (_, busy) => ({ what, size, cut, busy })),
)
for (const { what, size, cut, busy } of cases)
  test.skipIf(core === Core.TYPESCRIPT)(
    `${what} is whole though somebody has the lock at look ${busy + 1} on the clock`,
    async () => {
      const runtime = await start(ROOM)
      const { filesystem, memory, at } = runtime
      const root = await filesystem.root("/")
      const bytes = new Uint8Array(LONG).fill(7)
      await filesystem.writeFile("/log", bytes)
      const reader = await root.open("log", { access: "read" })
      const lock = new LockKeeper({ memory, at }, RIVAL)
      const clock = clockOf(runtime)
      let [looks, taken] = [0, 0]
      clock.beforeTime = () => {
        if (looks++ !== busy || holderOf({ memory, at }) !== 0) return
        taken++
        lock.take()
        // When the step is over. The disk shares this thread and would sleep for the lock in its next turn.
        queueMicrotask(() => lock.drop())
      }
      await cut(root)
      clock.beforeTime = undefined
      if (busy === 0) expect(taken).toBe(1)
      expect((await reader.stat()).size).toBe(BigInt(size))
      const left = (await filesystem.readFile("/log"))!
      expect(Buffer.compare(left, bytes.subarray(0, size))).toBe(0)
      await reader.close()
      await root.close()
    },
  )
