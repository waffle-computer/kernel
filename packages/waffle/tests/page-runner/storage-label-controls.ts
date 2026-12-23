import { join } from "node:path"
import { browserBundle, type engines } from "../../testing/browser-runner-lifecycle.js"
import { PlaywrightDriver } from "../../testing/page-runner/playwright-driver.js"
import { record } from "../../testing/page-runner/protocol.js"
import { runStorage } from "../../testing/page-runner/storage-host.js"

/** The storage page refuses the answer of a Worker that ran another case. */
export async function storagePageLabelControl(
  engine: keyof typeof engines,
  label: "wrong" | "missing",
  root: string,
): Promise<void> {
  const worker = await Bun.build({
    entrypoints: [join(import.meta.dir, "storage-page-control-worker.ts")],
    target: "browser",
    define: { STORAGE_PAGE_LABEL: JSON.stringify(label) },
  })
  if (!worker.success || !worker.outputs[0])
    throw new AggregateError(worker.logs, "Worker bundle failed")
  const result = await runStorage((scratch) => new PlaywrightDriver(engine, scratch), {
    resultPath: join(root, `production-storage-${label}-label.json`),
    scratchRoot: process.env.STORAGE_SCRATCH_ROOT,
    filter: "OPFS a saved file",
    assets: {
      "/page.js": await browserBundle(
        join(import.meta.dir, "../../testing/page-runner/storage-page.ts"),
      ),
      "/worker.js": worker.outputs[0],
    },
  })
  const outcome = result.outcomes[result.selected[0] ?? ""]
  if (
    result.exit !== 4 ||
    !result.runComplete ||
    result.failures.length ||
    outcome?.status !== "fail" ||
    !outcome.detail.includes("Wrong Worker label") ||
    Object.values(result.cleanup).some((step) => record(step) && step.status === "unconfirmed")
  )
    throw new Error(`Production storage page lost ${label} label check: ${JSON.stringify(result)}`)
}
