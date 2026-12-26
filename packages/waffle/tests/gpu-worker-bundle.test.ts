import { expect, test } from "bun:test"
import { build, type Plugin } from "vite"
import { resolve } from "node:path"

// A whole Vite build takes about a second alone, but far longer on a busy machine.
const BUILD_TIMEOUT_MS = 30_000

function serviceEntries(entries: string[]): Plugin {
  return {
    name: "service-worker-entries",
    generateBundle(_options, bundle) {
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== "chunk" || !chunk.isEntry || !chunk.facadeModuleId) continue
        if (/\/browser\/media\/service-worker\.[jt]s$/.test(chunk.facadeModuleId))
          entries.push(chunk.fileName)
      }
    },
  }
}

for (const [kind, entry] of [
  ["source", "browser/media/owner.ts"],
  ["prepared Node", "dist/browser/media/owner.js"],
] as const) {
  test(
    `${kind} media bundles a JavaScript Worker instead of a raw TypeScript asset`,
    async () => {
      const entries: string[] = []
      const result = await build({
        worker: { plugins: () => [serviceEntries(entries)] },
        configFile: false,
        logLevel: "silent",
        root: resolve(import.meta.dir, ".."),
        build: {
          write: false,
          minify: false,
          lib: { entry, formats: ["es"], fileName: "media" },
        },
      })
      const results = Array.isArray(result) ? result : [result]
      const outputs = results.flatMap((entry) => ("output" in entry ? entry.output : []))
      const media = outputs.find(
        (output) => output.type === "chunk" && output.fileName === "media.js",
      )
      if (!media || media.type !== "chunk") throw new Error("Vite media entry missing")
      expect(media.code.includes("data:video/mp2t")).toBe(false)
      const workers = outputs.filter((output) => /service-worker-.*\.js$/.test(output.fileName))
      expect(workers.map(({ fileName }) => fileName)).toEqual(entries)
      const [worker] = workers
      if (!worker) throw new Error("Missing media service Worker")
      expect(media.code).toContain(worker.fileName)
      const source = worker.type === "asset" ? String(worker.source) : worker.code
      expect(source).not.toContain('from "./service.js"')
      expect(source).not.toContain("data:video/mp2t")
      expect(source).toContain("VideoDecoder")
      expect(source).toContain("AudioEncoder")
    },
    BUILD_TIMEOUT_MS,
  )
}
