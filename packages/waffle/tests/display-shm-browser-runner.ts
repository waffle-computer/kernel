import { basename } from "node:path"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { navigateTestPage } from "../testing/browser-navigation.js"
import { GpuQualificationLifecycle } from "./gpu-browser-qualification.js"

interface SplitBundle {
  readonly routes: Record<string, Blob>
  readonly outputInputs: Record<string, string[]>
  readonly workerEntry: string
  readonly tightWorkerEntry: string
}

async function buildDisplayShmRoutes(): Promise<SplitBundle> {
  const build = await Bun.build({
    entrypoints: [
      fileURLToPath(new URL("./fixtures/display/shm-browser-page.ts", import.meta.url)),
      fileURLToPath(new URL("../browser/display/service-worker.ts", import.meta.url)),
      fileURLToPath(new URL("../browser/fs-worker.ts", import.meta.url)),
      fileURLToPath(new URL("./fixtures/display/shm-tight-worker.ts", import.meta.url)),
    ],
    target: "browser",
    format: "esm",
    splitting: true,
    metafile: true,
    naming: { entry: "[name].js", chunk: "[name]-[hash].js" },
  })
  if (!build.success || !build.metafile)
    throw new AggregateError(build.logs, "Display SHM browser bundle failed")
  const routes: Record<string, Blob> = {}
  for (const output of build.outputs) routes[`/${basename(output.path)}`] = output
  const outputInputs = Object.fromEntries(
    Object.entries(build.metafile.outputs).map(([path, output]) => [
      `/${basename(path)}`,
      Object.keys(output.inputs),
    ]),
  )
  return {
    routes,
    outputInputs,
    workerEntry: "/service-worker.js",
    tightWorkerEntry: "/shm-tight-worker.js",
  }
}

const pageHtml = `<!doctype html>
<html>
  <body>
    <script type="module">
      import { runDisplayShmBrowserTest } from "/shm-browser-page.js";
      window.__runDisplayShm = runDisplayShmBrowserTest;
    </script>
  </body>
</html>`

async function runEngine(
  runner: GpuQualificationLifecycle,
  url: string,
  bundle: SplitBundle,
  engine: "chromium" | "firefox" | "webkit",
) {
  const browser = await runner.launch(engine)
  const context = await browser.newContext({ viewport: { width: 320, height: 240 } })
  const page = await context.newPage()
  const requestedPaths: string[] = []
  const errors: string[] = []
  page.on("request", (request) => {
    const pathname = new URL(request.url()).pathname
    requestedPaths.push(pathname)
  })
  page.on("pageerror", (error) => errors.push(String(error)))
  try {
    await navigateTestPage(page, url)
    const result = await page.evaluate(
      async ({ workerEntry, tightWorkerEntry }) => {
        const fn = (
          window as unknown as {
            __runDisplayShm: (worker: string, tightWorker: string) => Promise<unknown>
          }
        ).__runDisplayShm
        return fn(workerEntry, tightWorkerEntry)
      },
      { workerEntry: bundle.workerEntry, tightWorkerEntry: bundle.tightWorkerEntry },
    )
    const fetchedInputs = requestedPaths.flatMap((path) => bundle.outputInputs[path] ?? [])
    const gpuInputs = fetchedInputs.filter((path) => /browser\/gpu\//.test(path))
    if (gpuInputs.length > 0)
      throw new Error(`${engine} fetched GPU replay modules on SHM path: ${gpuInputs.join(", ")}`)
    if (errors.length > 0) throw new Error(`${engine} page errors: ${errors.join("; ")}`)
    return { engine, result, requestedPaths: Array.from(new Set(requestedPaths)), gpuInputs }
  } catch (error) {
    throw new Error(`${engine} display SHM test failed`, { cause: error })
  } finally {
    await context.close()
    await runner.closeBrowser(browser)
  }
}

async function main() {
  const requested = process.argv
    .slice(2)
    .filter(
      (arg): arg is "chromium" | "firefox" | "webkit" =>
        arg === "chromium" || arg === "firefox" || arg === "webkit",
    )
  const targets: ("chromium" | "firefox" | "webkit")[] = requested.length ? requested : ["chromium"]
  const runner = new GpuQualificationLifecycle()
  try {
    await runner.init(process.env.STORAGE_SCRATCH_ROOT ?? tmpdir())
    const bundle = await buildDisplayShmRoutes()
    const url = runner.serve({ "/": pageHtml, ...bundle.routes })
    const reports = []
    for (const engine of targets) reports.push(await runEngine(runner, url, bundle, engine))
    console.log(JSON.stringify({ status: "passed", reports }, null, 2))
  } finally {
    await runner.close()
  }
}

if (import.meta.main) await main()
