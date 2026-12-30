import { basename } from "node:path"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { MEDIA_ERRNO, MEDIA_LIMITS } from "../browser/media/protocol.js"
import { navigateTestPage } from "../testing/browser-navigation.js"
import { GpuQualificationLifecycle } from "./gpu-browser-qualification.js"

interface MediaBundle {
  readonly routes: Record<string, Blob>
  readonly serviceWorkerEntry: string
  readonly guestWorkerEntry: string
}

async function buildMediaRoutes(): Promise<MediaBundle> {
  const build = await Bun.build({
    entrypoints: [
      fileURLToPath(new URL("./fixtures/media/media-browser-page.ts", import.meta.url)),
      fileURLToPath(new URL("./fixtures/media/media-guest-worker.ts", import.meta.url)),
      fileURLToPath(new URL("../browser/media/service-worker.ts", import.meta.url)),
    ],
    target: "browser",
    format: "esm",
    splitting: true,
    metafile: true,
    naming: { entry: "[name].js", chunk: "[name]-[hash].js" },
  })
  if (!build.success || !build.metafile)
    throw new AggregateError(build.logs, "Media browser bundle failed")
  const routes: Record<string, Blob> = {}
  for (const output of build.outputs) routes[`/${basename(output.path)}`] = output
  return {
    routes,
    serviceWorkerEntry: "/service-worker.js",
    guestWorkerEntry: "/media-guest-worker.js",
  }
}

const pageHtml = `<!doctype html>
<html>
  <body>
    <script type="module">
      import { runMediaBrowserTest } from "/media-browser-page.js";
      window.__runMediaBrowser = runMediaBrowserTest;
    </script>
  </body>
</html>`

async function runEngine(
  runner: GpuQualificationLifecycle,
  url: string,
  bundle: MediaBundle,
  engine: "chromium" | "firefox" | "webkit",
) {
  const browser = await runner.launch(engine)
  const context = await browser.newContext({ viewport: { width: 320, height: 240 } })
  const page = await context.newPage()
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(String(error)))
  try {
    await navigateTestPage(page, url)
    const result = (await page.evaluate(
      async ({ serviceWorkerEntry, guestWorkerEntry }) => {
        const fn = (
          window as unknown as {
            __runMediaBrowser: (serviceWorker: string, guestWorker: string) => Promise<unknown>
          }
        ).__runMediaBrowser
        return fn(serviceWorkerEntry, guestWorkerEntry)
      },
      {
        serviceWorkerEntry: bundle.serviceWorkerEntry,
        guestWorkerEntry: bundle.guestWorkerEntry,
      },
    )) as {
      readonly status: string
      readonly mainResult: {
        readonly opus: { readonly supported: boolean; readonly decodedSamples: number }
        readonly video: {
          readonly supported: boolean
          readonly readBytes: number
          readonly validLayout: boolean
          readonly nonZeroPixels: number
        }
        readonly pastLimit: {
          readonly supported: boolean
          readonly accepted: number
          readonly delivered: number
        }
      }
      readonly stripResult: {
        readonly stripResult: {
          readonly supported: boolean
          readonly fullFrameErrno: number
          readonly readBytes: number
          readonly validLayout: boolean
          readonly nonZeroPixels: number
        }
      }
    }
    if (errors.length > 0) throw new Error(`${engine} page errors: ${errors.join("; ")}`)
    if (result.status !== "passed") throw new Error(`${engine} unexpected status: ${result.status}`)
    // Opus audio roundtrip must succeed on all three engines.
    if (!result.mainResult.opus.supported || result.mainResult.opus.decodedSamples <= 0) {
      throw new Error(`${engine} Opus roundtrip did not produce decoded audio samples`)
    }
    // Chromium and Firefox must support video roundtrip + exact -EFBIG strip-based readback + valid PlaneLayout + bright pixels.
    if (engine === "chromium" || engine === "firefox") {
      const video = result.mainResult.video
      if (
        !video.supported ||
        video.readBytes <= 0 ||
        !video.validLayout ||
        video.nonZeroPixels <= 0
      ) {
        throw new Error(`${engine} video roundtrip failed validation: ${JSON.stringify(video)}`)
      }
      const pastLimit = result.mainResult.pastLimit
      if (
        !pastLimit.supported ||
        pastLimit.accepted <= MEDIA_LIMITS.maxHeldOutputsUnbounded ||
        pastLimit.delivered !== pastLimit.accepted
      ) {
        throw new Error(
          `${engine} decoder lost frames past the limit: ${JSON.stringify(pastLimit)}`,
        )
      }
      const strip = result.stripResult.stripResult
      if (
        !strip.supported ||
        strip.fullFrameErrno !== MEDIA_ERRNO.fbig ||
        strip.readBytes <= 0 ||
        !strip.validLayout ||
        strip.nonZeroPixels <= 0
      ) {
        throw new Error(
          `${engine} strip-based readback did not verify exact -EFBIG + valid PlaneLayout + bright pixels: ${JSON.stringify(strip)}`,
        )
      }
    }
    return { engine, result }
  } catch (error) {
    throw new Error(`${engine} media browser test failed`, { cause: error })
  } finally {
    await runner.closeBrowser(browser)
  }
}

const ALL_ENGINES = new Set<"chromium" | "firefox" | "webkit">(["chromium", "firefox", "webkit"])

function parseEngines(args: readonly string[]): ("chromium" | "firefox" | "webkit")[] {
  const selected: ("chromium" | "firefox" | "webkit")[] = []
  for (const arg of args) {
    if (ALL_ENGINES.has(arg as "chromium" | "firefox" | "webkit")) {
      selected.push(arg as "chromium" | "firefox" | "webkit")
    }
  }
  return selected.length > 0 ? selected : ["chromium"]
}

if (import.meta.main) {
  const runner = new GpuQualificationLifecycle()
  try {
    await runner.init(process.env.STORAGE_SCRATCH_ROOT ?? tmpdir())
    const bundle = await buildMediaRoutes()
    const url = runner.serve({ "/": pageHtml, ...bundle.routes })
    const reports = []
    for (const engine of parseEngines(process.argv.slice(2))) {
      reports.push(await runEngine(runner, url, bundle, engine))
    }
    console.log(JSON.stringify({ status: "passed", reports }, null, 2))
  } finally {
    await runner.close()
  }
}
