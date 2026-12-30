/** A Worker whose script is from another build than the page has other tables, and must leave the page's alone. */
import { afterEach, expect, test } from "bun:test"
import type { DiskSetup } from "../../../kernel/page/disk-messages.ts"
import { TABLES_VERSION } from "../../../kernel/tables-version.ts"
import { DiskNews } from "../../../kernel/tabs/news.ts"
import type { WorkerSetup } from "../../../kernel/worker/join.ts"
import { kernelLayout } from "../../../kernel/tables/memory.ts"
import { memoryFor } from "../page/api/memory.ts"

const at = kernelLayout({ pages: 256, processes: 64 })
const version = TABLES_VERSION + 1
let worker: Worker | undefined
afterEach(() => worker?.terminate())

const own = (setup: Partial<WorkerSetup>): unknown => ({ setup, lanes: { spare: 0 } })
const REFUSED = { otherBuild: true }
const MOUNT = "The script of the disk Worker is from another build than this page"
test.each([
  ["runs programs", "worker/worker.ts", own, REFUSED],
  ["answers lanes", "lane/worker.ts", own, REFUSED],
  ["runs one program", "lane/runner.ts", (setup: object) => ({ ...setup, lane: {} }), REFUSED],
  ["has the disk", "page/disk-worker.ts", (setup: Partial<DiskSetup>) => setup, REFUSED],
  [
    "has the disk of tabs",
    "tabs/disk-worker.ts",
    (mount: Partial<DiskSetup>) => ({ mount }),
    { news: DiskNews.FAILED, error: expect.stringContaining(MOUNT) },
  ],
] as const)("the Worker that %s refuses tables of another build", async (_, path, ask, answer) => {
  const { memory } = memoryFor(at)
  const before = new Uint8Array(memory).slice()
  const made = new Worker(new URL(`../../../kernel/${path}`, import.meta.url))
  worker = made
  const said = await new Promise((resolve, reject) => {
    made.onmessage = ({ data }) => resolve(data)
    made.onerror = ({ message }) => reject(new Error(message))
    made.postMessage(
      ask({ version, memory, at, number: 0, life: "life", pageLock: "page" } as never),
    )
  })
  expect(said).toEqual(answer)
  expect(Buffer.compare(before, new Uint8Array(memory))).toBe(0)
})
