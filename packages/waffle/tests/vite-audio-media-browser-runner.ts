import { mkdir, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { build } from "vite"
import { hardwareGuest, playbackGuest } from "./fixtures/hardware-guest.js"
import { EMFILE } from "../core/control/errno.js"
import { waffle } from "../vite.js"
import { navigateTestPage } from "../testing/browser-navigation.js"
import type { Browser } from "playwright"
import { BrowserRunnerLifecycle } from "../testing/browser-runner-lifecycle.js"

const cases = [
  { base: "/app-base/", path: "/app-base/" },
  { base: "./", path: "/rel-app/" },
] as const

const consumer = `
import { createRuntime } from "@waffle-os/runtime"
import MediaWorker from "@waffle-os/runtime/workers/media?worker"
import workletUrl from "@waffle-os/runtime/workers/audio-worklet?worker&url"

async function exercise(workers) {
  const runtime = createRuntime({ filesystem: { storage: "memory" }, workers })
  try {
    const { runHardwareCommands } = await import(${JSON.stringify(resolve(import.meta.dir, "fixtures/vite-grants.ts"))})
    return await runHardwareCommands(runtime)
  } finally {
    await runtime.dispose()
  }
}

window.runConsumer = async () => {
  if (!crossOriginIsolated) throw new Error("Missing isolation headers")
  const defaults = await exercise()
  const exported = await exercise({ media: () => new MediaWorker(), audioWorklet: workletUrl })
  return { defaults, exported, workletUrl }
}
`

async function buildConsumer(root: string, base: string, path: string) {
  const result = await build({
    configFile: false,
    logLevel: "silent",
    root,
    base,
    plugins: [waffle()],
    build: { write: false, target: "esnext" },
  })
  const results = Array.isArray(result) ? result : [result]
  const outputs = results.flatMap((output) => ("output" in output ? output.output : []))
  const routes: Record<string, Blob> = {}
  for (const output of outputs) {
    const file = output.fileName
    const contents = output.type === "chunk" ? output.code : output.source
    let type = "application/octet-stream"
    if (file.endsWith(".js")) type = "text/javascript"
    if (file.endsWith(".wasm")) type = "application/wasm"
    if (file === "index.html") type = "text/html"
    routes[file === "index.html" ? path : path + file] = new Blob(
      [typeof contents === "string" ? contents : Uint8Array.from(contents)],
      { type },
    )
  }
  return routes
}

async function runCase(runner: BrowserRunnerLifecycle, browser: Browser, url: string) {
  const context = await runner.newContext(browser)
  try {
    const page = await context.newPage()
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(String(error)))
    page.on("response", (response) => {
      if (!response.ok()) errors.push(`${response.status()} ${response.url()}`)
    })
    page.on("requestfailed", (request) =>
      errors.push(`${request.failure()?.errorText} ${request.url()}`),
    )
    await navigateTestPage(page, url)
    const report = await page.evaluate(() =>
      (window as unknown as { runConsumer(): Promise<unknown> }).runConsumer(),
    )
    if (errors.length) throw new Error(`Vite consumer ${url} failed: ${errors.join(", ")}`)
    return report
  } finally {
    await runner.closeContext(context)
  }
}

async function main() {
  const runner = new BrowserRunnerLifecycle()
  try {
    await runner.init(process.env.STORAGE_SCRATCH_ROOT ?? tmpdir())
    const root = await runner.directory(runner.scratch, "consumer-")
    const scope = join(root, "node_modules", "@waffle-os")
    await mkdir(scope, { recursive: true })
    await symlink(resolve(import.meta.dir, ".."), join(scope, "runtime"), "dir")
    await writeFile(join(root, "index.html"), '<script type="module" src="/main.ts"></script>')
    await writeFile(join(root, "main.ts"), consumer)
    const routes: Record<string, Blob> = {}
    const programs = {
      private: await hardwareGuest(),
      threaded: await hardwareGuest(undefined, undefined, true),
      holder: await playbackGuest({ streams: 8, hold: true }),
      refused: await playbackGuest({ status: -EMFILE }),
      player: await playbackGuest({ streams: 8 }),
    }
    for (const { base, path } of cases) {
      Object.assign(routes, await buildConsumer(root, base, path))
      for (const [name, bytes] of Object.entries(programs))
        routes[path + name + ".wasm"] = new Blob([bytes], { type: "application/wasm" })
    }
    const origin = runner.serve(routes)
    const targets = process.argv.slice(2)
    if (!targets.length) targets.push("chromium")
    for (const engine of targets) {
      if (engine !== "chromium" && engine !== "firefox" && engine !== "webkit")
        throw new Error(`Unknown browser ${engine}`)
      for (const { base, path } of cases) {
        const report = await runCase(
          runner,
          await runner.launch(engine),
          new URL(path, origin).href,
        )
        console.log(JSON.stringify({ engine, base, report }))
      }
    }
  } finally {
    await runner.close()
  }
}

if (import.meta.main) await main()
