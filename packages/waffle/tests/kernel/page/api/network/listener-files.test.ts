/** The files of a listener on the page's real reader of pixels: a call that is under way when the listener or the page ends. */
import { afterAll, afterEach, expect, spyOn, test } from "bun:test"
import { ECANCELED } from "../../../../../core/control/errno.ts"
import { Making } from "../../../../../kernel/core/making.ts"
import { filesOfListeners } from "../../../../../kernel/page/api/network/listener-files.ts"
import type { Bring } from "../../../../../kernel/page/own/supplies.ts"
import { SOURCE_WORDS } from "../../../../../kernel/tables/files.ts"
import { nextTurn } from "../../../../../kernel/tables/sleep.ts"
import { isInRust } from "../../../core/files.ts"
import { chooseForFile } from "../../../scene.ts"
import { codeOf } from "../../own/network/listener-world.ts"
import { endAfter, FOLDER, patternOf, world } from "../../own/network/transfers/world.ts"

await chooseForFile(afterAll)
endAfter(afterEach)

const testInRust = test.skipIf(!isInRust())
const NAME = "tool"
const OWNER = { uid: 0, gid: 0 }
const CONTENTS = patternOf(5000)
const OLD = new Int32Array(SOURCE_WORDS).fill(8)
const NEW = new Int32Array(SOURCE_WORDS).fill(9)

const spies: { mockRestore(): void }[] = []
afterEach(async () => {
  // A report comes a turn late, and may not reach the next test.
  await nextTurn()
  for (const spy of spies.splice(0)) spy.mockRestore()
})
/** What the page's `error` event tells of. */
function errorsOfPage(): readonly unknown[] {
  const errors: unknown[] = []
  const report = spyOn(globalThis, "reportError")
  spies.push(report.mockImplementation((error) => void errors.push(error)))
  return errors
}

/** A listener with a program of the system, which is installed anew once the listener has its ID. The new contents never come. */
async function scene() {
  const { counts, directory, outside, root, source, supplies } = await world()
  const { page } = source
  const files = filesOfListeners(await page.started, page, outside)(OWNER)
  page.ending.onClose(() => files.end())
  const install = (contents: Int32Array): void => {
    root.make({
      kind: Making.LATER,
      path: `${FOLDER}/${NAME}`,
      mode: 0o644,
      size: CONTENTS.length,
      source: contents,
      isOfImage: true,
    })
  }
  const asked = Promise.withResolvers<AbortSignal>()
  const never: Bring = (_source, signal) => {
    asked.resolve(signal)
    return new Promise(() => {})
  }
  supplies.add(OLD, () => Promise.resolve(CONTENTS.slice()))
  supplies.add(NEW, never)
  install(OLD)
  const before = counts()
  const id = await files.openFile(directory, NAME)
  install(NEW)
  /** The page closes its own hold on the file a moment after a download has ended. */
  const allClosed = async (): Promise<void> => {
    while (!Bun.deepEquals(counts(), before)) await Bun.sleep(1)
  }
  return { allClosed, asked: asked.promise, endPage: () => source.end(), files, id, page }
}

testInRust("a listener that closes doesn't wait for the contents of a retained file", async () => {
  const errors = errorsOfPage()
  const { allClosed, asked, files, id } = await scene()
  const retaining = codeOf(files.retainReadFileHandle(id))
  const download = await asked
  await files.end()
  expect(await retaining).toBe(ECANCELED)
  expect(download.aborted).toBe(true)
  await allClosed()
  await nextTurn()
  expect(errors).toEqual([])
})
testInRust("the end of the page cancels a retain that waits for contents", async () => {
  const errors = errorsOfPage()
  const { asked, endPage, files, id } = await scene()
  const retaining = codeOf(files.retainReadFileHandle(id))
  const download = await asked
  await endPage()
  expect(await retaining).toBe(ECANCELED)
  expect(download.aborted).toBe(true)
  await nextTurn()
  expect(errors).toEqual([])
})
testInRust("the end of the page cancels a retain that waits for the reader", async () => {
  const errors = errorsOfPage()
  const { endPage, files, id, page } = await scene()
  const early = codeOf(files.retainReadFileHandle(id))
  const ending = endPage()
  const late = codeOf(files.retainReadFileHandle(id))
  const both = Promise.all([early, late])
  // The page closes the youngest first, so the listener is still open when they get their answers.
  page.ending.onClose(async () => void (await both))
  expect(await both).toEqual([ECANCELED, ECANCELED])
  await ending
  await nextTurn()
  expect(errors).toEqual([])
})
