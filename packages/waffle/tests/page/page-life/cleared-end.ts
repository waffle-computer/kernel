/** For the suite `page-life`: the site's data is cleared while the end of a runtime asks a full disk again and again. */
import { createRuntime } from "../../../kernel/page/api/start.ts"
import type { RuntimeOptions } from "../../../runtime.ts"
import { sleep } from "../../kernel/page/api/case.ts"
import { codeOf, openBeside, sh } from "../../kernel/page/api/life/in-page.ts"
import { encoder, MARK } from "../../kernel/page/api/life/tools.ts"
import { fullForNow, noRoom } from "./disks.ts"

/** By then the disk Worker has tried more than once. */
const TRIES_MS = 700
/** Much longer than a page needs to hear of a clear, and shorter than the end tries. */
const HEARS_MS = 15_000
const SAVED = { filesystem: { storage: "opfs", name: "life", shutdownTimeoutMs: 20_000 } } as const
const FULL: RuntimeOptions = {
  ...SAVED,
  workers: { disk: () => fullForNow(noRoom()) },
}

/** Tells what the end said, whether it still went on when the site was cleared and long after that, and what a page finds that another one has saved then. */
async function clearedEnd(path: string) {
  const runtime = createRuntime(FULL)
  await sh(runtime, "sync")
  await runtime.filesystem.writeFile("/work/unsaved", encoder.encode(MARK))
  const refused = await codeOf(runtime.filesystem.sync())
  let isEnding = true
  const ending = codeOf(runtime.dispose()).finally(() => (isEnding = false))
  await sleep(TRIES_MS)
  const wasEnding = isEnding
  await fetch(path)
  await Promise.race([ending, sleep(HEARS_MS)])
  const stillEnding = isEnding
  const other = await openBeside()
  const started = await other.life.begin(SAVED)
  await other.life.sh("echo new >/work/file; sync")
  // Chromium before 161 deletes that file if the one from before the clear closes only now.
  const said = await ending
  const ended = await other.life.end()
  other.close()
  const next = await openBeside()
  const again = await next.life.begin(SAVED)
  const found = again === undefined ? await next.life.sh("cat /work/file") : undefined
  await next.life.end()
  next.close()
  return { refused, wasEnding, stillEnding, said, started, ended, again, found }
}
export type ClearedEnd = typeof clearedEnd
Object.assign(globalThis, { clearedEnd })
