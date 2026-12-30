/** The page's own process is over in the middle of its start, while somebody else keeps the lock. */
import { inTypeScript } from "../../../../../kernel/page/own/page-in-typescript.ts"
import { afterAll, expect, spyOn, test } from "bun:test"
import { Notices } from "../../../../../kernel/page/own/notices.ts"
import { PageProcess } from "../../../../../kernel/page/own/process.ts"
import { isInRust } from "../../../core/files.ts"
import { LockKeeper } from "../../../lock-keeper.ts"
import { noteBroken, uncaughtIn } from "../../broken-note.ts"
import { machineOf } from "./machine.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

const HOLDER = 7
const OVER = "the page's process is over"

/** Somebody has the lock before the process is ready. */
async function openWithLock() {
  const { core, kernel, files, image } = machineOf()
  const holder = new LockKeeper(kernel, HOLDER)
  const host: Pick<ReturnType<typeof inTypeScript>, "createHost"> = core?.needed ?? inTypeScript(kernel)
  const create = host.createHost.bind(host)
  const creating = spyOn(host, "createHost").mockImplementation((...given) => {
    // As soon as the page has given it back.
    queueMicrotask(() => holder.take())
    return create(...given)
  })
  const start = new AbortController()
  const life = { signal: start.signal, ending: start.signal }
  const notices = new Notices(kernel.words)
  const opening = PageProcess.open(kernel, files, image, notices, life, core).catch(String)
  await Bun.sleep(1)
  expect(creating).toHaveBeenCalled()
  return { kernel, notices, opening, giveUp: () => start.abort() }
}

test("a page's process that is given up in its start waits no more for the lock", async () => {
  const { notices, opening, giveUp } = await openWithLock()
  giveUp()
  expect(await opening).toContain(OVER)
  notices.stop()
})
test.skipIf(!isInRust())(
  "it is given up, and then whoever has the lock finds a broken table: nobody waits for its end, so nobody hears of that",
  async () => {
    const { kernel, notices, opening, giveUp } = await openWithLock()
    const uncaught = await uncaughtIn(async () => {
      giveUp()
      expect(await opening).toContain(OVER)
      noteBroken(kernel)
    })
    expect(uncaught).toEqual([])
    notices.stop()
  },
)
