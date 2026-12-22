// A program is killed after it was given to a Worker and before the Worker took it: bun kill/unstarted.ts
import { Kernel, WaitFor } from "../kernel/kernel.ts"
import { FileKind, Job, KERNEL_BYTES, PAGE_OWNER } from "../kernel/layout.ts"

const DRIVER = 0
const POOL = 1
const BYTES = 70_000
const out = new Int32Array(2)
const results: Record<string, string> = {}

for (const how of ["terminated", "marked, then terminated"]) {
  const shared = new SharedArrayBuffer(KERNEL_BYTES)
  const [driver, pool, page] = [DRIVER, POOL, PAGE_OWNER].map((worker) => new Kernel(shared, worker)) as [Kernel, Kernel, Kernel]
  pool.addModule(0)
  pool.nextJob()
  const slot = driver.createHost(DRIVER)
  const input = driver.open(slot, FileKind.Null, 0)
  const before = JSON.stringify(driver.counts())
  const block = driver.reserve(slot, BYTES)
  const pid = driver.spawn(slot, [input], { kind: Job.Exec, module: 0, block, value: 0, bytes: BYTES, arena: 0, from: 0 })
  if (how !== "terminated") await page.condemnAsync(POOL)
  await page.recover(POOL)
  driver.wait(slot, WaitFor.Pid, pid, true, out)
  const after = JSON.stringify(driver.counts())
  const wrong = driver.auditNow()
  results[how] = out[0] === pid && out[1] === 9 && after === before && wrong.length === 0 ? "right" : `status ${out[1]}, before ${before}, after ${after}, ${wrong}`
}
console.log(JSON.stringify(results, null, 1))
process.exit(Object.values(results).every((result) => result === "right") ? 0 : 1)
