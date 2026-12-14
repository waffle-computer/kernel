import { cleanupStorage } from "../../testing/page-runner/storage-cleanup.js"
import { Reporter } from "../../testing/page-runner/reporter.js"
import { withStorageCleanup, type StorageEntry } from "../../testing/storage-allocation.js"
declare const PAGE_RUNNER_STORAGE_FAILURE: boolean
const config = window.__suiteConfiguration
const reporter = new Reporter(config.run)
function encodeOpfsDirectory(logical: string): string {
  return `bun-wasm-${btoa(JSON.stringify(logical))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "")}`
}
async function allocation(
  entry: StorageEntry,
  worker: Worker,
  ledger: StorageEntry[],
): Promise<void> {
  await reporter.send({ kind: "allocation", entry })
  ledger.push(entry)
  worker.postMessage({ kind: "ack" })
}
function interruptedReply(
  event: MessageEvent,
  worker: Worker,
  ledger: StorageEntry[],
  timer: ReturnType<typeof setTimeout>,
  resolve: () => void,
  reject: (error: unknown) => void,
): void {
  if (event.data.interrupted) {
    clearTimeout(timer)
    worker.terminate()
    resolve()
    return
  }
  void allocation(event.data.allocation, worker, ledger).catch(reject)
}
async function observeInterrupted(
  worker: Worker,
  name: string,
  ledger: StorageEntry[],
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Interrupted fixture did not allocate")), 5000)
    worker.onmessage = (event) => interruptedReply(event, worker, ledger, timer, resolve, reject)
    worker.onerror = (event) => {
      clearTimeout(timer)
      reject(new Error(event.message))
    }
    worker.postMessage({ name })
  })
}
async function interruptedCase(name: string, ledger: StorageEntry[]): Promise<void> {
  const worker = new Worker("/control-worker.js", { type: "module" })
  try {
    await observeInterrupted(worker, name, ledger)
  } finally {
    worker.terminate()
  }
}
async function run(): Promise<void> {
  const caseId = "opfs: control"
  await reporter.send({ kind: "hello", token: config.token, group: config.group })
  reporter.startHeartbeat(100)
  await reporter.send({ kind: "case-start", caseId })
  const foreignDirectory = `bun-wasm-foreign-${crypto.randomUUID()}`
  const root = await navigator.storage.getDirectory()
  const ledger: StorageEntry[] = []
  await withStorageCleanup(
    async () => {
      await root.getDirectoryHandle(foreignDirectory, { create: true })
      const interruptedBase = `bun-wasm-opfs-test-${config.run}-interrupted`
      await interruptedCase(interruptedBase, ledger)
      const ownDirectory = {
        kind: "opfs-directory",
        name: encodeOpfsDirectory(`bun-wasm-opfs-test-${config.run}-own`),
      } satisfies StorageEntry
      await reporter.send({ kind: "allocation", entry: ownDirectory })
      ledger.push(ownDirectory)
      await root.getDirectoryHandle(ownDirectory.name, { create: true })
      if (PAGE_RUNNER_STORAGE_FAILURE)
        await reporter.send({
          kind: "case-end",
          caseId,
          status: "fail",
          error: "Injected failure before exact cleanup",
        })
      const remaining = await cleanupStorage(ledger)
      if (remaining.length) throw new Error(`Own storage remains ${JSON.stringify(remaining)}`)
      await root.getDirectoryHandle(foreignDirectory)
      const expectedInterrupted = encodeOpfsDirectory(`${interruptedBase}-1`)
      if (!ledger.some((entry) => entry.name === expectedInterrupted))
        throw new Error("Derived interrupted OPFS allocation absent from ledger")
      if (!PAGE_RUNNER_STORAGE_FAILURE)
        await reporter.send({ kind: "case-end", caseId, status: "pass" })
    },
    async () => {
      const remaining = await cleanupStorage(
        ledger.concat([{ kind: "opfs-directory", name: foreignDirectory }]),
      )
      if (remaining.length)
        throw new Error(`Control teardown retained ${JSON.stringify(remaining)}`)
    },
  )
  await reporter.send({ kind: "doc-complete" })
  await reporter.readyForRetirement()
}
void run().catch((error: unknown) => {
  void reporter.send({ kind: "error", message: String(error) }).catch(() => {})
})
