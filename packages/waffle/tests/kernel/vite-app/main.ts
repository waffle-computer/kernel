/** An app made as docs/getting-started.md says. A test asks it for the rest. */
import { createRuntime, type PreparedReceipt } from "@waffle-os/runtime"
import { defineProgramPackage, installPrograms } from "@waffle-os/runtime/programs"
// @ts-expect-error Only Vite knows this import. It answers the address of the file that it makes.
import adapter from "./adapter.ts?worker&url"

/** The page's address says where the app's programs are, and which volume it has. */
const asked = new URLSearchParams(location.search)
const release = asked.get("programs")!
const volume = asked.get("volume")
const heard: string[] = []
const runtime = createRuntime({
  onError: (error) => void heard.push(String(error)),
  ...(volume && { filesystem: { storage: "opfs", name: volume } }),
})
const decoder = new TextDecoder()

const SIDE = 4
/** Red, as the display takes it. */
const RED = 0x00ff0000
/** The first pixel of a canvas, once somebody who looks at the page sees one there. */
async function firstPixel(canvas: HTMLCanvasElement): Promise<string> {
  const copy = new OffscreenCanvas(1, 1).getContext("2d")!
  for (;;) {
    await new Promise((resolve) => requestAnimationFrame(resolve))
    copy.drawImage(canvas, 0, 0)
    const { data } = copy.getImageData(0, 0, 1, 1)
    if (data[3] !== 0) return Array.from(data).join()
  }
}

const app = {
  /** Answers why it can't start. */
  start: (): Promise<string | undefined> =>
    runtime.filesystem.ready().then(() => undefined, String),
  /** Installs `/usr/bin/NAME`. Its file is loaded when somebody runs it. */
  async install(name: string, prepared?: PreparedReceipt): Promise<void> {
    const program = { path: `/usr/bin/${name}`, wasm: new URL(`${name}.wasm`, release), prepared }
    await runtime.programs.onDemand(defineProgramPackage({ name, programs: [program] }))
  },
  /** The same for one with JavaScript of its own, which is a file of this app. */
  async adapt(name: string, prepared?: PreparedReceipt): Promise<void> {
    const source = async (): Promise<Uint8Array> =>
      new Uint8Array(await (await fetch(new URL(`${name}.wasm`, release))).arrayBuffer())
    runtime.registerAdapter(name, adapter)
    const program = { path: `/usr/bin/${name}`, adapter: name, source, prepared }
    await installPrograms(runtime, [{ name, programs: [program] }])
  },
  async run(name: string, ...args: readonly string[]): Promise<string> {
    const { stdout, exit } = await runtime.run(`/usr/bin/${name}`, args)
    return `${decoder.decode(stdout.bytes)}ended with ${exit?.status ?? exit?.kind}`
  },
  /** What the runtime has told the app outside of any call. */
  heard: (): readonly string[] => heard,
  /** Shows a red picture, and says what is there then. */
  async show(): Promise<string> {
    const canvas = Object.assign(document.createElement("canvas"), { width: SIDE, height: SIDE })
    document.body.append(canvas)
    const { formats, createSurface } = await runtime.display()
    const pixels = new Uint32Array(SIDE * SIDE).fill(RED).buffer
    const picture = { width: SIDE, height: SIDE, format: formats.Xrgb8888, pixels }
    await createSurface(canvas).presentShm(picture)
    return firstPixel(canvas)
  },
  write: (path: string, text: string): Promise<void> => runtime.filesystem.writeFile(path, text),
  read: (path: string): Promise<string | undefined> => runtime.filesystem.readText(path),
  stop: (): Promise<void> => runtime.dispose(),
}
export type App = typeof app
Object.assign(globalThis, { app })
