import { basename } from "node:path"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import type { Browser, BrowserContext, Page } from "playwright"
import { navigateTestPage } from "../testing/browser-navigation.js"
import { launchTracked } from "../testing/browser-processes.js"
import { engines } from "../testing/browser-runner-lifecycle.js"
import {
  stopBrowserResource,
  type BrowserResourceOwner,
} from "../testing/process-recycling-browser-runner-control.js"
import { GpuQualificationLifecycle, swiftShaderArgs } from "./gpu-browser-qualification.js"
import { SurfaceFlag } from "../browser/display/protocol.js"

type Engine = "chromium" | "firefox" | "webkit"
type Rgba = readonly [number, number, number, number]

const HARDWARE_GPU_ARGS = [
  "--enable-unsafe-webgpu",
  "--ignore-gpu-blocklist",
  "--enable-features=Vulkan",
  "--use-angle=vulkan",
]

const BG_RGB: readonly [number, number, number] = [20, 22, 28]
const SETTLE_CAPTURES = 20
const PIXEL_TOLERANCE = 6

class RebindBrowserLifecycle extends GpuQualificationLifecycle {
  readonly #hardwareGpu: boolean
  readonly #hwBrowsers = new Set<BrowserResourceOwner>()

  constructor(hardwareGpu: boolean) {
    super(180_000)
    this.#hardwareGpu = hardwareGpu
  }

  override async launch(engine: Engine): Promise<Browser> {
    if (engine !== "chromium" || !this.#hardwareGpu) return super.launch(engine)
    if (!this.scratch) throw new Error("Rebind browser runner is not initialized")
    const { creation, processes } = launchTracked(
      "chromium",
      {
        headless: true,
        args: HARDWARE_GPU_ARGS,
        downloadsPath: this.scratch,
        tracesDir: this.scratch,
      },
      (options) => engines.chromium.launch(options),
    )
    const owner: BrowserResourceOwner = { creation, processes, stopped: false }
    this.#hwBrowsers.add(owner)
    return creation
  }

  override async closeBrowser(browser: Browser): Promise<void> {
    for (const owner of this.#hwBrowsers) {
      if ((await owner.creation.catch(() => undefined)) !== browser) continue
      await stopBrowserResource(this.#hwBrowsers, owner)
      return
    }
    await super.closeBrowser(browser)
  }

  override async close(): Promise<void> {
    for (const owner of this.#hwBrowsers) {
      await stopBrowserResource(this.#hwBrowsers, owner)
    }
    await super.close()
  }
}

interface RebindBundle {
  readonly routes: Record<string, Blob>
  readonly outputInputs: Record<string, string[]>
  readonly workerEntry: string
}

async function buildRebindBundle(): Promise<RebindBundle> {
  const build = await Bun.build({
    entrypoints: [
      fileURLToPath(new URL("./display-rebind-browser.ts", import.meta.url)),
      fileURLToPath(new URL("../browser/display/service-worker.ts", import.meta.url)),
    ],
    target: "browser",
    format: "esm",
    splitting: true,
    metafile: true,
    naming: { entry: "[name].js", chunk: "[name]-[hash].js" },
  })
  if (!build.success || !build.metafile) {
    throw new AggregateError(build.logs, "Display rebind browser bundle failed")
  }
  const routes: Record<string, Blob> = {}
  for (const output of build.outputs) routes[`/${basename(output.path)}`] = output
  const outputInputs = Object.fromEntries(
    Object.entries(build.metafile.outputs).map(([path, output]) => [
      `/${basename(path)}`,
      Object.keys(output.inputs),
    ]),
  )
  return { routes, outputInputs, workerEntry: "/service-worker.js" }
}

const mainPageHtml = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <style>
      html, body { margin: 0; padding: 0; background: rgb(20, 22, 28); }
      #stage { position: fixed; top: 0; left: 0; }
      #open-popup { position: fixed; bottom: 4px; right: 4px; }
    </style>
  </head>
  <body>
    <div id="stage"></div>
    <button id="open-popup" type="button">Open popup</button>
    <script type="module">
      import * as suite from "/display-rebind-browser.js";
      window.__rebind = suite;
      document.getElementById("open-popup").addEventListener("click", () => {
        suite.openPopupWindow("/popup");
      });
    </script>
  </body>
</html>`

const popupPageHtml = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <style>
      html, body { margin: 0; padding: 0; background: rgb(20, 22, 28); }
      #stage { position: fixed; top: 0; left: 0; }
    </style>
  </head>
  <body>
    <div id="stage"></div>
  </body>
</html>`

async function invokeSuite<T>(
  page: Page,
  method: string,
  args: readonly unknown[] = [],
): Promise<T> {
  return page.evaluate(
    async ({ fnName, fnArgs }) => {
      const target = (
        window as unknown as { __rebind: Record<string, (...a: unknown[]) => unknown> }
      ).__rebind
      const fn = target[fnName]
      if (typeof fn !== "function") throw new Error(`Missing browser suite method ${fnName}`)
      return fn(...fnArgs)
    },
    { fnName: method, fnArgs: args },
  ) as Promise<T>
}

async function openPopup(context: BrowserContext, mainPage: Page): Promise<Page> {
  const popupPromise = context.waitForEvent("page")
  await mainPage.click("#open-popup")
  const popup = await popupPromise
  await popup.waitForLoadState("domcontentloaded")
  await popup.setViewportSize({ width: 256, height: 192 })
  return popup
}

async function sampleScreenshotPixels(
  page: Page,
  points: readonly (readonly [number, number])[],
  clipWidth: number,
  clipHeight: number,
): Promise<number[][]> {
  const png = await page.screenshot({
    clip: { x: 0, y: 0, width: clipWidth, height: clipHeight },
    animations: "disabled",
  })
  return page.evaluate(
    async ({ data, coords }) => {
      const image = new Image()
      image.src = `data:image/png;base64,${data}`
      await image.decode()
      const canvas = document.createElement("canvas")
      canvas.width = image.width
      canvas.height = image.height
      const ctx = canvas.getContext("2d")
      if (!ctx) throw new Error("Screenshot decoder unavailable")
      ctx.drawImage(image, 0, 0)
      return coords.map(([x, y]) => Array.from(ctx.getImageData(x, y, 1, 1).data))
    },
    { data: png.toString("base64"), coords: points },
  )
}

function rgbClose(
  actual: readonly number[],
  expected: readonly number[],
  tolerance: number,
): boolean {
  for (let i = 0; i < expected.length; i++) {
    if (Math.abs((actual[i] ?? 0) - expected[i]!) > tolerance) return false
  }
  return true
}

async function waitForScreenshotPixels(
  page: Page,
  points: readonly (readonly [number, number])[],
  expected: readonly (readonly number[])[],
  label: string,
  clipWidth = 64,
  clipHeight = 64,
): Promise<number[][]> {
  let previous: number[][] | undefined
  for (let attempt = 0; attempt < SETTLE_CAPTURES; attempt++) {
    const current = await sampleScreenshotPixels(page, points, clipWidth, clipHeight)
    const matched = expected.every((exp, index) => rgbClose(current[index]!, exp, PIXEL_TOLERANCE))
    if (matched && previous && JSON.stringify(current) === JSON.stringify(previous)) {
      return current
    }
    previous = current
    await Bun.sleep(25)
  }
  throw new Error(
    `${label}: screenshot pixel mismatch; got ${JSON.stringify(previous)}, expected ${JSON.stringify(expected)}`,
  )
}

function assertExactRgba(actual: readonly number[], expected: Rgba, label: string): void {
  if (rgbClose(actual, expected, 0)) return
  throw new Error(`${label}: got [${actual.join(",")}], expected [${expected.join(",")}]`)
}

async function runShmVerification(context: BrowserContext, page: Page, workerEntry: string) {
  await invokeSuite(page, "shmStart", [workerEntry])
  const aInitial = await waitForScreenshotPixels(page, [[32, 32]], [[0, 255, 0]], "shm-A-green")

  const popup1 = await openPopup(context, page)
  const bMove = await invokeSuite<{ info: { flags: number } }>(page, "shmRebindToPopupZeroCommit")
  const bZeroCommit = await waitForScreenshotPixels(
    popup1,
    [[32, 32]],
    [[0, 255, 0]],
    "shm-B-green-zero-commit",
  )

  await invokeSuite(page, "shmCommitActiveAndDamageOnPopup")
  const bActive = await waitForScreenshotPixels(
    popup1,
    [
      [20, 20],
      [52, 52],
    ],
    [
      [255, 0, 0],
      [0, 0, 255],
    ],
    "shm-B-active-damage",
  )

  await invokeSuite(page, "shmHandbackToMainZeroCommit")
  const aHandback = await waitForScreenshotPixels(
    page,
    [
      [20, 20],
      [52, 52],
    ],
    [
      [255, 0, 0],
      [0, 0, 255],
    ],
    "shm-A-handback-zero-commit",
  )

  await invokeSuite(page, "shmCommitCyanAndMoveToPopup")
  const bCyan = await waitForScreenshotPixels(popup1, [[32, 32]], [[0, 255, 255]], "shm-B-cyan")

  const recovery = await invokeSuite<{ infoAfterClose: { flags: number } }>(
    page,
    "shmRecoverAfterAbruptPopupClose",
  )
  if ((recovery.infoAfterClose.flags & (SurfaceFlag.visible | SurfaceFlag.focused)) !== 0) {
    throw new Error(
      `shm-after-B-close: expected visible|focused flags cleared on foreign pagehide, got ${recovery.infoAfterClose.flags}`,
    )
  }
  const aAfterClose = await waitForScreenshotPixels(
    page,
    [[32, 32]],
    [[0, 255, 255]],
    "shm-A-after-B-close-zero-commit",
  )

  await invokeSuite(page, "shmCommitMagentaAfterClose")
  const aMagenta = await waitForScreenshotPixels(
    page,
    [[32, 32]],
    [[255, 0, 255]],
    "shm-A-magenta-post-close",
  )

  // Open a second popup to test detached previousElement + popup close mid-observeClear.
  await openPopup(context, page)
  const shutdown = await invokeSuite<{
    clearedPixel: number[]
    detachedClearMs: number
  }>(page, "shmVerifyShutdownClearAndCleanup", [workerEntry])
  assertExactRgba(shutdown.clearedPixel, [0, 0, 0, 0], "shm-shutdown-cleared-pixel")
  const aShutdownBg = await waitForScreenshotPixels(page, [[32, 32]], [BG_RGB], "shm-shutdown-bg")

  return {
    aInitial,
    bZeroCommit,
    bActive,
    aHandback,
    bCyan,
    aAfterClose,
    aMagenta,
    aShutdownBg,
    bMoveInfo: bMove.info,
    infoAfterClose: recovery.infoAfterClose,
    shutdown,
  }
}

async function runGpuVerification(
  context: BrowserContext,
  page: Page,
  workerEntry: string,
  requireHardware: boolean,
  engine: Engine,
) {
  const started = await invokeSuite<{
    hasAdapter: boolean
    adapterInfo: Record<string, unknown>
  }>(page, "gpuStart", [workerEntry])
  if (!started.hasAdapter) {
    if (engine === "chromium") {
      throw new Error(
        `Chromium WebGPU worker adapter missing: ${JSON.stringify(started.adapterInfo)}`,
      )
    }
    return { supported: false, adapterInfo: started.adapterInfo }
  }
  if (requireHardware && started.adapterInfo.isFallbackAdapter === true) {
    throw new Error(
      `Expected hardware GPU adapter, got fallback: ${JSON.stringify(started.adapterInfo)}`,
    )
  }
  const aGreen = await waitForScreenshotPixels(page, [[32, 32]], [[0, 255, 0]], "gpu-A-green")

  const popup1 = await openPopup(context, page)
  await invokeSuite(page, "gpuRebindToPopupZeroCommit")
  const bGreenZeroCommit = await waitForScreenshotPixels(
    popup1,
    [[32, 32]],
    [[0, 255, 0]],
    "gpu-B-green-zero-commit",
  )

  await invokeSuite(page, "gpuCommitBlueOnPopup")
  const bBlue = await waitForScreenshotPixels(popup1, [[32, 32]], [[0, 0, 255]], "gpu-B-blue")

  await invokeSuite(page, "gpuHandbackToMainZeroCommit")
  const aBlueZeroCommit = await waitForScreenshotPixels(
    page,
    [[32, 32]],
    [[0, 0, 255]],
    "gpu-A-blue-zero-commit",
  )

  await invokeSuite(page, "gpuStagePendingThenMoveToPopupAndCommit")
  const bPendingYellow = await waitForScreenshotPixels(
    popup1,
    [[32, 32]],
    [[255, 255, 0]],
    "gpu-B-pending-yellow",
  )

  const resized = await invokeSuite<{ width: number; height: number; staleRejected: boolean }>(
    page,
    "gpuResizeAndRebindGenOnPopup",
  )
  if (resized.width !== 128 || resized.height !== 96 || !resized.staleRejected) {
    throw new Error(`GPU resize/rebind check failed: ${JSON.stringify(resized)}`)
  }
  const bResizedMagenta = await waitForScreenshotPixels(
    popup1,
    [
      [32, 32],
      [110, 80],
    ],
    [
      [255, 0, 255],
      [255, 0, 255],
    ],
    "gpu-B-resized-magenta",
    128,
    96,
  )

  await invokeSuite(page, "gpuAbruptCloseMidPublication")
  const aAfterMidPubClose = await waitForScreenshotPixels(
    page,
    [
      [32, 32],
      [110, 80],
    ],
    [
      [255, 255, 255],
      [255, 255, 255],
    ],
    "gpu-A-after-mid-pub-close",
    128,
    96,
  )

  await openPopup(context, page)
  await invokeSuite(page, "gpuMoveToPopupThenStationaryAbruptClose")
  const aAfterStationaryClose = await waitForScreenshotPixels(
    page,
    [
      [32, 32],
      [110, 80],
    ],
    [
      [255, 255, 255],
      [255, 255, 255],
    ],
    "gpu-A-after-stationary-close",
    128,
    96,
  )

  const destroyed = await invokeSuite<{
    surfaceLostReceived: boolean
    acquireAfterDestroyStatus: number
    clearedPixel: number[]
  }>(page, "gpuVerifyDeviceDestroyAndShutdownClear")
  assertExactRgba(destroyed.clearedPixel, [0, 0, 0, 0], "gpu-shutdown-cleared-pixel")
  const aShutdownBg = await waitForScreenshotPixels(page, [[32, 32]], [BG_RGB], "gpu-shutdown-bg")

  return {
    supported: true,
    adapterInfo: started.adapterInfo,
    aGreen,
    bGreenZeroCommit,
    bBlue,
    aBlueZeroCommit,
    bPendingYellow,
    resized,
    bResizedMagenta,
    aAfterMidPubClose,
    aAfterStationaryClose,
    destroyed,
    aShutdownBg,
  }
}

async function runEngine(
  runner: RebindBrowserLifecycle,
  url: string,
  bundle: RebindBundle,
  engine: Engine,
  hardwareGpu: boolean,
) {
  const browser = await runner.launch(engine)
  const context = await browser.newContext({ viewport: { width: 256, height: 192 } })
  const page = await context.newPage()
  const requestedBeforeGpu: string[] = []
  const errors: string[] = []
  let recordingShmRequests = true
  page.on("request", (request) => {
    if (!recordingShmRequests) return
    requestedBeforeGpu.push(new URL(request.url()).pathname)
  })
  page.on("pageerror", (error) => errors.push(String(error)))
  try {
    await navigateTestPage(page, url)
    const shm = await runShmVerification(context, page, bundle.workerEntry)
    recordingShmRequests = false
    const shmInputs = requestedBeforeGpu.flatMap((path) => bundle.outputInputs[path] ?? [])
    const leakedGpuService = shmInputs.filter((path) => path.endsWith("browser/gpu/service.ts"))
    if (leakedGpuService.length > 0) {
      throw new Error(`${engine} loaded GPU service on SHM path: ${leakedGpuService.join(", ")}`)
    }
    const gpu = await runGpuVerification(context, page, bundle.workerEntry, hardwareGpu, engine)
    if (errors.length > 0) throw new Error(`${engine} page errors: ${errors.join("; ")}`)
    return {
      engine,
      browserVersion: browser.version(),
      chromiumMode: describeChromiumMode(engine, hardwareGpu),
      shm,
      gpu,
    }
  } catch (error) {
    throw new Error(`${engine} display rebind browser suite failed`, { cause: error })
  } finally {
    await runner.closeBrowser(browser)
  }
}

function describeChromiumMode(engine: Engine, hardwareGpu: boolean): string {
  if (engine !== "chromium") return "n/a"
  return hardwareGpu ? "hardware-gpu" : "swiftshader"
}

async function main() {
  const args = process.argv.slice(2)
  const hardwareGpu =
    args.includes("--hardware-gpu") || process.env.DISPLAY_REBIND_HARDWARE_GPU === "1"
  const requested = args.filter(
    (arg): arg is Engine => arg === "chromium" || arg === "firefox" || arg === "webkit",
  )
  const targets: Engine[] = requested.length ? requested : ["chromium", "firefox", "webkit"]
  const runner = new RebindBrowserLifecycle(hardwareGpu)
  try {
    await runner.init(process.env.STORAGE_SCRATCH_ROOT ?? tmpdir())
    const bundle = await buildRebindBundle()
    const url = runner.serve({ "/": mainPageHtml, "/popup": popupPageHtml, ...bundle.routes })
    const reports = []
    for (const engine of targets) {
      reports.push(await runEngine(runner, url, bundle, engine, hardwareGpu))
    }
    console.log(
      JSON.stringify(
        {
          status: "passed",
          hardwareGpu,
          chromiumArgs: hardwareGpu ? HARDWARE_GPU_ARGS : swiftShaderArgs,
          reports,
        },
        null,
        2,
      ),
    )
  } finally {
    await runner.close()
  }
}

if (import.meta.main) await main()
