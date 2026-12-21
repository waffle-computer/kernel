import { expect, test } from "bun:test"
import { build, type Plugin } from "vite"
import { resolve } from "node:path"

// A whole Vite build takes about a second alone, but far longer on a busy machine.
const BUILD_TIMEOUT_MS = 30_000

// Both services have the same basename. Match the emitted asset to its actual entry module.
function serviceEntries(entries: Map<string, string>): Plugin {
  return {
    name: "service-worker-entries",
    generateBundle(_options, bundle) {
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== "chunk" || !chunk.isEntry || !chunk.facadeModuleId) continue
        const service = /\/browser\/(display|media)\/service-worker\.[jt]s$/.exec(
          chunk.facadeModuleId,
        )?.[1]
        if (service) entries.set(service, chunk.fileName)
      }
    },
  }
}

for (const [kind, entry] of [
  ["source", "browser/display/owner.ts"],
  ["prepared Node", "dist/browser/display/owner.js"],
] as const) {
  test(
    `${kind} display bundles a JavaScript GPU worker instead of a raw TypeScript asset`,
    async () => {
      const entries = new Map<string, string>()
      const result = await build({
        worker: { plugins: () => [serviceEntries(entries)] },
        configFile: false,
        logLevel: "silent",
        root: resolve(import.meta.dir, ".."),
        build: {
          write: false,
          minify: false,
          lib: { entry, formats: ["es"], fileName: "display" },
        },
      })
      const results = Array.isArray(result) ? result : [result]
      const outputs = results.flatMap((entry) => ("output" in entry ? entry.output : []))
      const display = outputs.find(
        (output) => output.type === "chunk" && output.fileName === "display.js",
      )
      if (!display || display.type !== "chunk") throw new Error("Vite display entry missing")
      const displayCode = display.code
      expect(displayCode.includes("data:video/mp2t")).toBe(false)
      const workers = outputs.filter((output) => /service-worker-.*\.js$/.test(output.fileName))
      expect(workers).toHaveLength(2)
      expect(new Set(workers.map((worker) => worker.fileName))).toEqual(new Set(entries.values()))
      function serviceSource(service: string) {
        const worker = workers.find((output) => output.fileName === entries.get(service))
        if (!worker) throw new Error(`Missing ${service} service Worker`)
        expect(displayCode).toContain(worker.fileName)
        const source = worker.type === "asset" ? String(worker.source) : worker.code
        expect(source).not.toContain('from "./service.js"')
        expect(source).not.toContain("data:video/mp2t")
        return source
      }
      const gpu = serviceSource("display")
      expect(gpu).toContain("requestAdapter")
      expect(gpu).toContain("createTexture")
      const media = serviceSource("media")
      expect(media).toContain("VideoDecoder")
      expect(media).toContain("AudioEncoder")
    },
    BUILD_TIMEOUT_MS,
  )
}
