import { tmpdir } from "node:os"
import { basename } from "node:path"
import { fileURLToPath } from "node:url"
import type { Browser } from "playwright"
import { navigateTestPage } from "../testing/browser-navigation.js"
import { launchTracked } from "../testing/browser-processes.js"
import { BrowserRunnerLifecycle, engines } from "../testing/browser-runner-lifecycle.js"
import {
  stopBrowserResource,
  type BrowserResourceOwner,
} from "../testing/process-recycling-browser-runner-control.js"

type Engine = "chromium" | "firefox" | "webkit"

const CHROMIUM_AUDIO_ARGS = [
  "--autoplay-policy=no-user-gesture-required",
  "--use-fake-ui-for-media-stream",
  "--use-fake-device-for-media-stream",
]

const FIREFOX_AUDIO_PREFS = {
  "media.autoplay.default": 0,
  "media.autoplay.blocking_policy": 0,
  "media.navigator.streams.fake": true,
  "media.navigator.permission.disabled": true,
}

class AudioBrowserLifecycle extends BrowserRunnerLifecycle {
  private readonly audioBrowsers = new Set<BrowserResourceOwner>()
  private audioCleaning?: Promise<void>

  override async launch(engine: Engine): Promise<Browser> {
    if (engine === "webkit") return super.launch(engine)
    if (this.audioCleaning || !this.scratch) throw new Error("Audio browser runner is not live")
    const launchOptions =
      engine === "chromium"
        ? {
            headless: true,
            args: CHROMIUM_AUDIO_ARGS,
            downloadsPath: this.scratch,
            tracesDir: this.scratch,
          }
        : {
            headless: true,
            firefoxUserPrefs: FIREFOX_AUDIO_PREFS,
            downloadsPath: this.scratch,
            tracesDir: this.scratch,
          }
    const { creation, processes } = launchTracked(engine, launchOptions, (options) =>
      engines[engine].launch(options),
    )
    const owner: BrowserResourceOwner = { creation, processes, stopped: false }
    this.audioBrowsers.add(owner)
    const browser = await creation
    if (this.audioCleaning) throw new Error("Audio browser runner stopped during launch")
    return browser
  }

  override close(): Promise<void> {
    return (this.audioCleaning ??= this.closeAudio())
  }

  override async closeBrowser(browser: Browser): Promise<void> {
    for (const owner of this.audioBrowsers) {
      if ((await owner.creation.catch(() => undefined)) !== browser) continue
      await stopBrowserResource(this.audioBrowsers, owner)
      return
    }
    await super.closeBrowser(browser)
  }

  override async removeDirectory(path: string): Promise<void> {
    if (this.audioBrowsers.size) {
      throw new Error(`Retain scratch for unclosed audio browser: ${path}`)
    }
    await super.removeDirectory(path)
  }

  private async closeAudio(): Promise<void> {
    const failures: unknown[] = []
    for (const owner of this.audioBrowsers) {
      try {
        await stopBrowserResource(this.audioBrowsers, owner)
      } catch (error) {
        failures.push(error)
      }
    }
    try {
      await super.close()
    } catch (error) {
      failures.push(error)
    }
    if (failures.length) throw new AggregateError(failures, "Audio browser cleanup failed")
  }
}

interface AudioRoutesBundle {
  readonly routes: Record<string, Blob>
  readonly workletUrl: string
  readonly workerUrl: string
}

async function buildAudioRoutes(): Promise<AudioRoutesBundle> {
  const pageBuild = await Bun.build({
    entrypoints: [
      fileURLToPath(new URL("./fixtures/audio/audio-browser-page.ts", import.meta.url)),
      fileURLToPath(new URL("./fixtures/audio/audio-producer-worker.ts", import.meta.url)),
    ],
    target: "browser",
    format: "esm",
    splitting: true,
    naming: { entry: "[name].js", chunk: "[name]-[hash].js" },
  })
  if (!pageBuild.success) {
    throw new AggregateError(pageBuild.logs, "Audio browser page bundle failed")
  }
  const workletBuild = await Bun.build({
    entrypoints: [fileURLToPath(new URL("../browser/audio/worklet.ts", import.meta.url))],
    target: "browser",
    format: "esm",
    splitting: false,
    naming: { entry: "[name].js" },
  })
  if (!workletBuild.success) {
    throw new AggregateError(workletBuild.logs, "Audio worklet bundle failed")
  }

  const routes: Record<string, Blob> = {}
  for (const output of pageBuild.outputs) routes[`/${basename(output.path)}`] = output
  for (const output of workletBuild.outputs) routes[`/${basename(output.path)}`] = output

  return {
    routes,
    workletUrl: "/worklet.js",
    workerUrl: "/audio-producer-worker.js",
  }
}

const pageHtml = `<!doctype html>
<html>
  <body>
    <script type="module">
      import { runAudioBrowserTest } from "/audio-browser-page.js";
      window.__runAudioBrowserTest = runAudioBrowserTest;
    </script>
  </body>
</html>`

async function runEngine(
  runner: AudioBrowserLifecycle,
  url: string,
  bundle: AudioRoutesBundle,
  engine: Engine,
) {
  const browser = await runner.launch(engine)
  const context = await browser.newContext()
  const page = await context.newPage()
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(String(error)))
  try {
    await navigateTestPage(page, url)
    const report = await page.evaluate(
      async ({ targetEngine, workletUrl, workerUrl }) => {
        const fn = (
          window as unknown as {
            __runAudioBrowserTest: (opts: {
              engine: Engine
              workletUrl: string
              workerUrl: string
            }) => Promise<unknown>
          }
        ).__runAudioBrowserTest
        return fn({ engine: targetEngine, workletUrl, workerUrl })
      },
      { targetEngine: engine, workletUrl: bundle.workletUrl, workerUrl: bundle.workerUrl },
    )
    if (errors.length > 0) {
      throw new Error(`${engine} page errors: ${errors.join("; ")}`)
    }
    return report
  } catch (error) {
    throw new Error(`${engine} audio browser test failed`, { cause: error })
  } finally {
    await runner.closeBrowser(browser)
  }
}

async function main() {
  const requested = process.argv
    .slice(2)
    .filter((arg): arg is Engine => arg === "chromium" || arg === "firefox" || arg === "webkit")
  const targets: Engine[] = requested.length ? requested : ["chromium", "firefox", "webkit"]
  const runner = new AudioBrowserLifecycle()
  try {
    await runner.init(process.env.STORAGE_SCRATCH_ROOT ?? tmpdir())
    const bundle = await buildAudioRoutes()
    const url = runner.serve({ "/": pageHtml, ...bundle.routes })
    const reports = []
    for (const engine of targets) reports.push(await runEngine(runner, url, bundle, engine))
    console.log(JSON.stringify({ status: "passed", reports }, null, 2))
  } finally {
    await runner.close()
  }
}

if (import.meta.main) await main()
