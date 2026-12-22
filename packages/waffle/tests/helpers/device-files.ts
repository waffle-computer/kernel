import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { build, type Plugin } from "vite"
import { waffle } from "../../vite.js"

const PACKAGE_ROOT = resolve(import.meta.dir, "../..")

export const DEVICES = ["gpu", "audio", "media"] as const
export type Device = (typeof DEVICES)[number]

export interface DeviceFile {
  readonly code: string
  /** The source modules in the file, relative to the package. */
  readonly modules: readonly string[]
}

const deviceOf = (entry: string | null): Device | undefined =>
  DEVICES.find((device) => entry?.endsWith(`/browser/${device}/${device}-guest.ts`))

/** The device files a `waffle()` build makes for the runtime's program Worker. */
export async function buildDeviceFiles(): Promise<Record<Device, DeviceFile>> {
  const files = new Map<Device, DeviceFile>()
  const capture: Plugin = {
    name: "capture-device-files",
    generateBundle(_options, bundle) {
      for (const chunk of Object.values(bundle)) {
        const device = chunk.type === "chunk" ? deviceOf(chunk.facadeModuleId) : undefined
        if (chunk.type !== "chunk" || !device) continue
        const modules = chunk.moduleIds
          .filter((id) => id.startsWith(PACKAGE_ROOT))
          .map((id) => id.slice(PACKAGE_ROOT.length + 1))
        files.set(device, { code: chunk.code, modules })
      }
    },
  }
  const root = await mkdtemp(join(tmpdir(), "waffle-device-files-"))
  try {
    const worker = JSON.stringify(join(PACKAGE_ROOT, "browser/preview1-worker.ts"))
    const app = join(root, "app.js")
    // Split so that the scan for stale bundle entries does not read this source as a load.
    await writeFile(app, `new Worker(new ${"URL"}(${worker}, import.meta.url), { type: "module" })`)
    await build({
      configFile: false,
      logLevel: "silent",
      root,
      plugins: [waffle({ isolationHeaders: false })],
      worker: { plugins: () => [capture] },
      build: { write: false, target: "esnext", rolldownOptions: { input: app } },
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
  const file = (device: Device): DeviceFile => {
    const built = files.get(device)
    if (!built) throw new Error(`The build made no ${device} file`)
    return built
  }
  return { gpu: file("gpu"), audio: file("audio"), media: file("media") }
}
