/** An app made as docs/getting-started.md says. A test asks it for the rest. */
import { createRuntime, type PreparedReceipt } from "@waffle-os/runtime"
import { defineProgramPackage } from "@waffle-os/runtime/programs"

/** The page's address says where the app's programs are, and which volume it has. */
const asked = new URLSearchParams(location.search)
const release = asked.get("programs")!
const volume = asked.get("volume")
const runtime = createRuntime(
  volume ? { filesystem: { storage: "opfs", name: volume } } : undefined,
)
const decoder = new TextDecoder()

const app = {
  /** Answers why it can't start. */
  start: (): Promise<string | undefined> =>
    runtime.filesystem.ready().then(() => undefined, String),
  /** Installs `/usr/bin/NAME`. Its file is loaded when somebody runs it. */
  async install(name: string, prepared?: PreparedReceipt): Promise<void> {
    const program = { path: `/usr/bin/${name}`, wasm: new URL(`${name}.wasm`, release), prepared }
    await runtime.programs.onDemand(defineProgramPackage({ name, programs: [program] }))
  },
  async run(name: string, ...args: readonly string[]): Promise<string> {
    const { stdout, exit } = await runtime.run(`/usr/bin/${name}`, args)
    return `${decoder.decode(stdout.bytes)}ended with ${exit?.status}`
  },
  write: (path: string, text: string): Promise<void> => runtime.filesystem.writeFile(path, text),
  read: (path: string): Promise<string | undefined> => runtime.filesystem.readText(path),
  stop: (): Promise<void> => runtime.dispose(),
}
export type App = typeof app
Object.assign(globalThis, { app })
