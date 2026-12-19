import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { browserBundle } from "../testing/browser-runner-lifecycle.js"
import { navigateTestPage } from "../testing/browser-navigation.js"
import { verifiedGpuPresentFixture } from "../tooling/build-gpu-fixture.js"
import { GpuQualificationLifecycle } from "./gpu-browser-qualification.js"
import { runtimeHostEntries } from "./runtime-host-entries.js"

const HANG_CAP_MS = 300_000
const modules: Readonly<Record<string, string>> = {
  "/present-page.js": "./fixtures/gpu/present-page.ts",
  "/display/service-worker.ts": "./fixtures/gpu/integration-service-worker.ts",
  [`/${runtimeHostEntries.fs}`]: "../browser/fs-worker.ts",
  [`/${runtimeHostEntries.processOwner}`]: "../browser/process-owner-worker.ts",
  [`/${runtimeHostEntries.preview1}`]: "../browser/preview1-worker.ts",
  [`/${runtimeHostEntries.notification}`]: "../browser/notification-worker.ts",
}

async function routes(): Promise<Record<string, string | Blob>> {
  const directory = process.env.GPU_FIXTURE_DIR
  if (!directory) throw new Error("Set GPU_FIXTURE_DIR to the once-built producer output")
  const served: Record<string, string | Blob> = {
    "/": `<!doctype html><meta charset="utf-8"><title>GPU present modes</title>`,
    "/present.wasm": new Blob([verifiedGpuPresentFixture(resolve(directory))], {
      type: "application/wasm",
    }),
  }
  for (const [route, source] of Object.entries(modules))
    served[route] = await browserBundle(fileURLToPath(new URL(source, import.meta.url)))
  return served
}

/** A compiled guest presents on SwiftShader while the page commits its frames as a compositor. */
async function runPresentBrowser(engines: readonly string[]): Promise<void> {
  if (engines.length !== 1 || engines[0] !== "chromium")
    throw new Error("The present suite needs the SwiftShader adapter of Chromium")
  const runner = new GpuQualificationLifecycle(HANG_CAP_MS)
  try {
    await runner.init(process.env.GPU_SCRATCH_ROOT ?? process.env.TMPDIR)
    const url = runner.serve(await routes())
    const browser = await runner.launch("chromium")
    const page = await browser.newPage()
    page.on("console", (message) => console.log(message.text()))
    await navigateTestPage(page, url)
    const passed = await page.evaluate(async () => {
      const path = "/present-page.js"
      const module: typeof import("./fixtures/gpu/present-page.js") = await import(path)
      return module.runPresentSuite()
    })
    console.log(JSON.stringify({ status: "passed", browser: browser.version(), passed }))
  } finally {
    await runner.close()
  }
}

if (import.meta.main) await runPresentBrowser(process.argv.slice(2))
