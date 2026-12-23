import { join, resolve } from "node:path"

const PACKAGE_ROOT = resolve(import.meta.dir, "../..")

export const DEVICES = ["gpu", "audio", "media"] as const
export type Device = (typeof DEVICES)[number]

/** One device's half in a program Worker as a file of its own, with its own copy of all it imports. */
async function buildDeviceFile(device: Device): Promise<string> {
  const built = await Bun.build({
    entrypoints: [join(PACKAGE_ROOT, `browser/${device}/${device}-guest.ts`)],
    target: "browser",
    format: "esm",
  })
  const [file] = built.outputs
  if (!built.success || !file || built.outputs.length !== 1)
    throw new Error(`The build made ${built.outputs.length} files for ${device}, not one`)
  return file.text()
}

export async function buildDeviceFiles(): Promise<Record<Device, string>> {
  const [gpu, audio, media] = await Promise.all(DEVICES.map(buildDeviceFile))
  return { gpu: gpu!, audio: audio!, media: media! }
}
