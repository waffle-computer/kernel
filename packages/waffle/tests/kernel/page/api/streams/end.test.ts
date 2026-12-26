/** The end of a runtime ends all that the streams of a command still wait for. */
import { afterAll, expect, test } from "bun:test"
import { openStreams } from "../../../../../kernel/page/api/streams.ts"
import type { PageProcess } from "../../../../../kernel/page/own/process.ts"
import { LockKeeper } from "../../../lock-keeper.ts"
import { openPage } from "./page-process.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

const PIPE_BYTES = 65_536
const HOLDER = 7
const OVER = "the page's process is over"
/** Many more than a call needs from its beginning until it waits. */
const STEPS = 40
/** Far less than the second for which the end itself waits for the lock. */
const SOON_MS = 300
const NEVER = new Promise<never>(() => {})

type Wait = (process: PageProcess, read: number, write: number) => Promise<unknown>
const WAITS: readonly (readonly [string, Wait])[] = [
  ["a read", (process, read) => process.take(read, PIPE_BYTES)],
  ["a write", (process, _, write) => process.give(write, new Uint8Array(1))],
  ["the wait for the last reader", (process, _, write) => process.unread(write, () => false)],
]
async function fill(process: PageProcess, write: number): Promise<void> {
  while ((await process.give(write, new Uint8Array(PIPE_BYTES))) < PIPE_BYTES);
}
const answerOf = (wait: Promise<unknown>): Promise<string> =>
  Promise.race([wait.then(() => "it went on", String), Bun.sleep(SOON_MS).then(() => "it waits")])

/** When a Worker keeps the lock, the end can't change the tables, and so it wakes nobody that way. */
const AT_ANY_STEP = [false, true].flatMap((isKept) =>
  WAITS.map(([name, wait]) => ({ name, wait, isKept })),
)
test.each(AT_ANY_STEP)(
  "$name ends with the page's process at whatever step that comes, lock kept: $isKept",
  async ({ name, wait, isKept }) => {
    for (let step = 0; step < STEPS; step++) {
      const page = await openPage()
      const { process, kernel } = page
      const [read, write] = (await process.pipes(1))[0]!
      if (name === "a write") await fill(process, write)
      const holder = new LockKeeper(kernel, HOLDER)
      const answer = answerOf(wait(process, read, write))
      for (let at = 0; at < step; at++) await undefined
      if (isKept) holder.take()
      const stopped = page.stop()
      expect([step, await answer]).toEqual([step, expect.stringContaining(OVER)])
      if (isKept) holder.drop()
      await stopped
    }
  },
)
test("none of them waits any longer for somebody who keeps the lock", async () => {
  const page = await openPage()
  const { process, kernel } = page
  const [read, write] = (await process.pipes(1))[0]!
  const holder = new LockKeeper(kernel, HOLDER)
  holder.take()
  const answers = WAITS.map(([, wait]) => answerOf(wait(process, read, write)))
  answers.push(
    answerOf(process.isUnread(write)),
    answerOf(process.pipes(3)),
    answerOf(process.close(read)),
  )
  await Bun.sleep(5)
  const stopped = page.stop()
  for (const answer of await Promise.all(answers)) expect(answer).toContain(OVER)
  holder.drop()
  await stopped
})
test("a source that never answers is told, and nothing else is heard of it", async () => {
  const page = await openPage()
  let cancels = 0
  const stdin = new ReadableStream<Uint8Array>({
    pull: () => NEVER,
    cancel() {
      cancels++
      return NEVER
    },
  })
  const streams = await openStreams(page.process, { stdin })
  const carried = answerOf(streams.carry(NEVER))
  // The page has begun to watch who reads.
  await Bun.sleep(20)
  await page.stop()
  expect(await carried).toContain(OVER)
  expect(await answerOf(streams.close())).toContain(OVER)
  expect(cancels).toBe(1)
  expect(stdin.locked).toBe(true)
})
