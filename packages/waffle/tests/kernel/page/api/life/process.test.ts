/** The page's own process is over in the middle of its start, while somebody else keeps the lock. */
import { afterAll, expect, spyOn, test } from "bun:test"
import { Notices } from "../../../../../kernel/page/own/notices.ts"
import { PageProcess } from "../../../../../kernel/page/own/process.ts"
import { LockKeeper } from "../../../lock-keeper.ts"
import { machineOf } from "./machine.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

const HOLDER = 7
const OVER = "the page's process is over"

test("a page's process that is given up in its start waits no more for the lock", async () => {
  const { core, kernel, files, image } = machineOf()
  const holder = new LockKeeper(kernel, HOLDER)
  const host: Pick<typeof kernel, "createHost"> = core?.ready ?? kernel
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
  start.abort()
  expect(await opening).toContain(OVER)
  notices.stop()
})
