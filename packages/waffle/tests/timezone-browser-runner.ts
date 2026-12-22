import { basename, resolve } from "node:path"
import { engines, runIsolatedPages } from "./isolated-page-runner.js"

const BLOBS_MARKER = "TZ_BLOBS_GZIP_BASE64"

interface SplitWorkerBundle {
  readonly files: ReadonlyMap<string, string>
  readonly blobsChunkName: string
}

async function buildSplitFsWorker(): Promise<SplitWorkerBundle> {
  const built = await Bun.build({
    entrypoints: [resolve(import.meta.dir, "../browser/fs-worker.ts")],
    target: "browser",
    format: "esm",
    splitting: true,
  })
  if (!built.success) {
    const logs = built.logs.map((log) => log.message).join("\n")
    throw new Error(`split fs-worker build failed:\n${logs}`)
  }
  const files = new Map<string, string>()
  let blobsChunkName: string | undefined
  for (const output of built.outputs) {
    const fileName = basename(output.path)
    const code = await output.text()
    files.set(fileName, code)
    if (fileName !== "fs-worker.js" && code.includes(BLOBS_MARKER)) {
      blobsChunkName = fileName
    }
  }
  const entryCode = files.get("fs-worker.js")
  if (!entryCode) throw new Error("split fs-worker build did not emit fs-worker.js")
  if (entryCode.includes(BLOBS_MARKER)) {
    throw new Error(
      "fs-worker.js eagerly bundled TZ_BLOBS_GZIP_BASE64 instead of lazy-splitting it",
    )
  }
  if (!blobsChunkName) {
    throw new Error("split fs-worker build did not emit a separate lazy blobs chunk")
  }
  return { files, blobsChunkName }
}

const splitWorker = await buildSplitFsWorker()
const statsByEngine = new Map<string, { workerRequests: number; blobsRequests: number }>()

function engineStats(engine: string): { workerRequests: number; blobsRequests: number } {
  let stats = statsByEngine.get(engine)
  if (!stats) {
    stats = { workerRequests: 0, blobsRequests: 0 }
    statsByEngine.set(engine, stats)
  }
  return stats
}

await runIsolatedPages({
  label: "timezone-browser",
  port: 0,
  sources: {
    "/tests.js": "timezone-browser.ts",
    "/preview1-worker.js": "../browser/preview1-worker.ts",
    "/notification-worker.js": "../browser/notification-worker.ts",
    "/process-owner-worker.js": "../browser/process-owner-worker.ts",
    "/opfs-io-worker.js": "../browser/opfs-io-worker.ts",
  },
  route(path, headers) {
    const match = /^\/split\/([^/]+)\/(.+)$/.exec(path)
    if (!match) return undefined
    const [, engine, file] = match
    if (!engine || !file) return undefined
    if (file === "reset") {
      statsByEngine.set(engine, { workerRequests: 0, blobsRequests: 0 })
      return new Response(JSON.stringify({ ok: true }), {
        headers: {
          ...headers,
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        },
      })
    }
    if (file === "stats.json") {
      const stats = engineStats(engine)
      return new Response(
        JSON.stringify({ ...stats, blobsChunkName: splitWorker.blobsChunkName }),
        {
          headers: {
            ...headers,
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
          },
        },
      )
    }
    const code = splitWorker.files.get(file)
    if (code === undefined) return undefined
    const stats = engineStats(engine)
    if (file === "fs-worker.js") stats.workerRequests += 1
    if (file === splitWorker.blobsChunkName) stats.blobsRequests += 1
    return new Response(code, {
      headers: {
        ...headers,
        "content-type": "text/javascript; charset=utf-8",
        "cache-control": "no-store",
      },
    })
  },
  names: process.argv.length > 2 ? process.argv.slice(2) : Object.keys(engines),
  parallelEngines: true,
  // An ephemeral WebKit context has no OPFS.
  persistentEngines: ["webkit"],
  async evaluate(page, context) {
    const engine = context.engine
    const report = await page.evaluate(async (engineName) => {
      const path = "/tests.js"
      const fixture: typeof import("./timezone-browser.js") = await import(path)
      return fixture.runTimezoneBrowser(engineName, "Asia/Tokyo")
    }, engine)
    console.log(JSON.stringify({ engine, ...report }))
    if (report.violations.length > 0) {
      throw new Error(`${engine}: timezone browser violations: ${JSON.stringify(report)}`)
    }
    return { engine, ...report }
  },
})
