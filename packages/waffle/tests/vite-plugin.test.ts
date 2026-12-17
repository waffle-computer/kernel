import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { build, createServer } from "vite"
import { waffle } from "../vite.js"

test("the Vite plugin keeps package workers out of optimizeDeps and sets isolation on 304", async () => {
  const root = await mkdtemp(join(tmpdir(), "waffle-vite-plugin-"))
  let server: Awaited<ReturnType<typeof createServer>> | undefined
  try {
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({
        dependencies: { "@waffle-os/test-program": "1.0.0" },
      }),
    )
    await writeFile(join(root, "main.ts"), "export const ready = true;")
    server = await createServer({
      configFile: false,
      root,
      logLevel: "silent",
      plugins: [waffle({ excludeOptimizeDeps: ["another-worker"] })],
      optimizeDeps: { exclude: ["existing"] },
      server: { host: "127.0.0.1", port: 0 },
    })
    await server.listen()
    expect(server.config.optimizeDeps.exclude).toEqual(
      expect.arrayContaining([
        "existing",
        "@waffle-os/runtime",
        "@waffle-os/test-program",
        "another-worker",
      ]),
    )
    expect(server.config.worker.format).toBe("es")
    const url = new URL("/main.ts", server.resolvedUrls!.local[0])
    const asset = await fetch(url)
    expect(asset.status).toBe(200)
    const etag = asset.headers.get("etag")
    expect(etag).toBeTruthy()
    await asset.text()
    const cached = await fetch(url, { headers: { "If-None-Match": etag! } })
    expect(cached.status).toBe(304)
    expect(cached.headers.get("Cross-Origin-Opener-Policy")).toBe("same-origin")
    expect(cached.headers.get("Cross-Origin-Embedder-Policy")).toBe("require-corp")
    expect(cached.headers.get("Cross-Origin-Resource-Policy")).toBe("same-origin")
  } finally {
    await server?.close()
    await rm(root, { recursive: true, force: true })
  }
})

test("an app's split Worker ships as one file with the app's own output options and plugins", async () => {
  const root = await mkdtemp(join(tmpdir(), "waffle-vite-worker-"))
  try {
    await writeFile(
      join(root, "main.js"),
      // Split so that the scan for stale bundle entries does not read this source as a load.
      `new Worker(new ${"URL"}("./job-worker.js", import.meta.url), { type: "module" })`,
    )
    await writeFile(join(root, "job-worker.js"), 'import("./job.js").then(({ run }) => run())')
    await writeFile(join(root, "job.js"), "export const run = () => postMessage(APP_ANSWER)")
    const result = await build({
      configFile: false,
      root,
      logLevel: "silent",
      plugins: [waffle({ isolationHeaders: false })],
      worker: {
        plugins: () => [{ name: "app-worker", banner: () => "/*! app banner */" }],
        rolldownOptions: {
          transform: { define: { APP_ANSWER: "42" } },
          output: { codeSplitting: true, entryFileNames: "workers/[name].js" },
        },
      },
      build: { write: false, rolldownOptions: { input: join(root, "main.js") } },
    })
    if (!("output" in result)) throw new Error("Expected one build output")
    const workers = result.output.filter(({ fileName }) => fileName.includes("job"))
    expect(workers.map(({ fileName }) => fileName)).toEqual(["workers/job-worker.js"])
    const [worker] = workers
    if (worker?.type !== "asset") throw new Error("Expected Vite to emit the Worker as an asset")
    expect(String(worker.source)).toContain("postMessage(42)")
    expect(String(worker.source)).toStartWith("/*! app banner */")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test.each([
  ["a manifest of another package", JSON.stringify({ name: "app" })],
  ["a manifest with a byte-order mark", `\uFEFF${JSON.stringify({ name: "app" })}`],
])(
  "an app's own Worker at the display service's path ships as one file, under %s",
  async (_name, manifest) => {
    const root = await mkdtemp(join(tmpdir(), "waffle-vite-display-"))
    try {
      // Nested, because the plugin has to be able to read the app's own manifest.
      const nested = join(root, "nested")
      const directory = join(nested, "browser/display")
      await mkdir(directory, { recursive: true })
      await writeFile(join(root, "package.json"), JSON.stringify({ name: "app" }))
      await writeFile(join(nested, "package.json"), manifest)
      await writeFile(
        join(root, "main.js"),
        `new Worker(new ${"URL"}("./nested/browser/display/service-worker.js", import.meta.url), { type: "module" })`,
      )
      await writeFile(
        join(directory, "service-worker.js"),
        'import("./lazy.js").then(({ run }) => run())',
      )
      await writeFile(join(directory, "lazy.js"), "export const run = () => postMessage(42)")
      const result = await build({
        configFile: false,
        root,
        logLevel: "silent",
        plugins: [waffle({ isolationHeaders: false })],
        build: { write: false, rolldownOptions: { input: join(root, "main.js") } },
      })
      if (!("output" in result)) throw new Error("Expected one build output")
      const assets = result.output.filter(({ type }) => type === "asset")
      expect(assets.map(({ fileName }) => fileName)).toEqual([
        expect.stringMatching(/^assets\/service-worker-.*\.js$/),
      ])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
)
