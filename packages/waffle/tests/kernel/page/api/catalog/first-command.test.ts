/** When work for later may begin, so that the first command of a page doesn't come later because of it. */
import { expect, test } from "bun:test"
import { afterFirstCommand } from "../../../../../kernel/page/api/catalog/first-command.ts"

type Given = Parameters<typeof afterFirstCommand>[0]
/** What a page is for this: its first command runs, and hasn't said anything. */
function pageWith(hasBegun = true) {
  const speaking = Promise.withResolvers<void>()
  const end = new AbortController()
  const page = {
    started: Promise.resolve({ process: { spoken: speaking.promise } }),
    use: { hasBegun },
    ending: { hasBegun: false, signal: end.signal },
  } as unknown as Given
  let isOver = false
  const over = afterFirstCommand(page).then(() => void (isOver = true))
  return { speak: speaking.resolve, end, over, isOver: () => isOver }
}
/** All that is ready now has run then. A timer for later can't come before it. */
const nextTask = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

test("the work doesn't begin in the moment in which the command says something, because the screen comes first", async () => {
  const { speak, over, isOver } = pageWith()
  await nextTask()
  speak()
  await nextTask()
  expect(isOver()).toBe(false)
  await over
})
test("the end of the runtime waits for neither the command nor the moment after it", async () => {
  const [silent, spoken] = [pageWith(), pageWith()]
  await nextTask()
  spoken.speak()
  await nextTask()
  for (const { end } of [silent, spoken]) end.abort()
  await nextTask()
  expect([silent.isOver(), spoken.isOver()]).toEqual([true, true])
})
test("without a command there is nothing to wait for", async () => {
  const { isOver } = pageWith(false)
  await nextTask()
  expect(isOver()).toBe(true)
})
