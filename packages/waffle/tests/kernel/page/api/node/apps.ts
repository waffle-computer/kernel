/**
 * Small apps on Node and Bun, each in a process of its own, because how the process ends is a part of what they show. The suite
 * `host-calls` starts one by its name and reads what it prints.
 */
import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { InterruptProfile } from "../../../../../core/interrupt-profile.ts"
import {
  type PreparedReceipt,
  WAFFLIFY_REVISION,
} from "../../../../../core/wasi/prepared-receipt.ts"
import { createRuntime } from "../../../../../index.ts"
import { installPrograms } from "../../../../../programs/index.ts"
import type { HostSetup } from "./host.ts"

const [, , setup, name] = process.argv
const ENDLESS = "/usr/bin/endless"
const LATER_MS = 500

/** Says of a program that its build has prepared it. The runtime then trusts it to look for signals. */
function falseReceipt(bytes: Uint8Array): PreparedReceipt {
  const sha256 = createHash("sha256").update(bytes).digest("hex")
  const identity = { bytes: bytes.length, sha256 }
  const what = { source: identity, output: identity, profile: InterruptProfile.Ordinary }
  return { revision: WAFFLIFY_REVISION, ...what, fork: null, functions: [] }
}
/** Something else than the runtime's end has to end this process, if a thread is still there. */
function exitLater(): void {
  const exit = (): void => {
    console.log("the process is still there")
    process.exit()
  }
  // It keeps nothing alive itself.
  setTimeout(exit, LATER_MS).unref()
}

export const apps = {
  /** Its program never looks for signals, so only the host can stop the thread. */
  async endless(): Promise<void> {
    const { files } = JSON.parse(await readFile(setup!, "utf8")) as HostSetup
    const bytes = new Uint8Array(await readFile(files.endless!))
    const runtime = createRuntime({ onError: (error) => console.log(String(error)) })
    const program = { path: ENDLESS, source: async () => bytes, prepared: falseReceipt(bytes) }
    await installPrograms(runtime, [{ name: "endless", programs: [program] }])
    const computes = Promise.withResolvers<void>()
    const onChunk = (): undefined => void computes.resolve()
    runtime.run(ENDLESS, [], { stdout: { onChunk } }).catch(() => {})
    await computes.promise
    await runtime.dispose()
    console.log("disposed")
    exitLater()
  },
  async listener(): Promise<void> {
    const onStateChange = (): never => {
      throw new Error("the listener's own")
    }
    const runtime = createRuntime({ filesystem: { onStateChange } })
    await runtime.filesystem.writeFile("/work/file", "written")
    console.log(await runtime.filesystem.readText("/work/file"))
    await runtime.dispose()
    console.log("disposed")
  },
}
await apps[name as keyof typeof apps]()
