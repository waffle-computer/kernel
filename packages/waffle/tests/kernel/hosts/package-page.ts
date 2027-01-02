/** A page that uses the package as an app does. The Workers beside it are those that the package ships. */
import { playDisk } from "../../../../../lab/faults/hold-disk.ts"
import {
  createRuntime,
  type PreparedReceipt,
  type Runtime,
  type RuntimeOptions,
  VfsError,
} from "../../../index.ts"
import { restore } from "../../../examples/move-workspace.ts"
import { workspaces } from "../../../workspaces.ts"
import { describeTree } from "../older-app/tree.ts"

/** The two files of a program with JavaScript of its own, and what its build says, which one of the system's programs doesn't need. */
interface Printing {
  readonly adapter: string
  readonly file: string
  readonly prepared?: PreparedReceipt | undefined
}
/** What a command has printed, and how it ended. */
export interface Printed {
  readonly out: string
  readonly err: string
  readonly status: number | null | undefined
}
const LIMIT_BYTES = 1 << 20
const RUNNER = "/runner.js"
const PRINTER = "/usr/bin/printer"
const PRINTING: Printing = { adapter: "/adapter.js", file: "/jsguest.wasm" }
const decoder = new TextDecoder()
let runtime: Runtime | undefined
/** What the runtime has told the app outside of any call. */
let heard: string[] = []
/** What was behind each of them. */
let causes: string[] = []
function hear(error: unknown): void {
  console.error(error)
  heard.push(String(error))
  causes.push(String(error instanceof Error ? error.cause : undefined))
}
const current = (): Runtime => runtime!
let holdDisk: (() => void) | undefined

/** Keep the causes before the start result crosses the browser boundary. */
function startFailure(error: unknown): string {
  const lines = [error instanceof VfsError ? error.code : String(error)]
  const seen = new Set<Error>()
  while (error instanceof Error && error.cause !== undefined && !seen.has(error)) {
    seen.add(error)
    error = error.cause
    lines.push(`Caused by ${String(error)}`)
  }
  return lines.join("\n")
}

const ops = {
  /** A new runtime, once the last one has ended. Answers why it can't start, with the code of the error. */
  async start(options: RuntimeOptions): Promise<string | undefined> {
    await runtime?.dispose()
    heard = []
    causes = []
    runtime = createRuntime({ ...options, onError: hear })
    try {
      await runtime.filesystem.ready()
    } catch (error) {
      await runtime.dispose()
      return startFailure(error)
    }
    return undefined
  },
  /** Before a start: the disk Worker is one whose disk `holdDisk` can stop, and not the one that the package ships. */
  async playDisk(): Promise<void> {
    holdDisk = playDisk({ script: "/held-disk-worker.js" })
  },
  /** From here on nothing gets to the disk any more. */
  async holdDisk(): Promise<void> {
    holdDisk!()
  },
  async run(path: string, ...args: readonly string[]): Promise<Printed> {
    const output = { limitBytes: LIMIT_BYTES }
    const options = { cwd: "/work", stdout: output, stderr: output, env: { PATH: "/usr/bin" } }
    const { exit, stdout, stderr } = await current().run(path, args, options)
    return {
      out: decoder.decode(stdout.bytes),
      err: decoder.decode(stderr.bytes),
      status: exit?.status,
    }
  },
  /** A program of the app, which the runtime loads when somebody wants it. */
  offer: (path: string, file: string): Promise<void> =>
    current().programs.onDemand({
      name: "offered",
      programs: [{ path, wasm: new URL(file, location.href) }],
    }),
  /** A program with JavaScript of its own. The runtime loads both files when somebody runs it. */
  async adapt(path: string, { adapter, file, prepared }: Printing): Promise<void> {
    const source = async (): Promise<Uint8Array> =>
      new Uint8Array(await (await fetch(file)).arrayBuffer())
    current().registerAdapter(adapter, adapter)
    await current().programs.onDemand({
      name: path,
      programs: [{ path, adapter, source, prepared }],
    })
  },
  /**
   * Such a program in a new runtime, whose files are all at the root of the site. Ends with how often the page was asked for the
   * program's Worker, when it is one that the page names.
   */
  async lane(script: string, isNamed: boolean): Promise<Printed & { readonly named: number }> {
    let named = 0
    const runner = (): Worker => {
      named++
      return new Worker(RUNNER, { type: "module" })
    }
    const why = await ops.start({ files: "/", workers: isNamed ? { runner } : {} })
    if (why !== undefined) throw new Error(why)
    await ops.adapt(PRINTER, PRINTING)
    return { ...(await ops.run(PRINTER, "-e", script)), named }
  },
  write: (path: string, text: string): Promise<void> => current().filesystem.writeFile(path, text),
  read: (path: string): Promise<string | undefined> => current().filesystem.readText(path),
  /** Answers why nothing was erased. */
  erase: (name: string): Promise<string | undefined> =>
    workspaces.eraseCorrupt(name).then(() => undefined, String),
  /** What an older version has backed up, into `/work`. */
  async restore(backup: string): Promise<void> {
    const files = await current().filesystem.root("/work")
    await restore(files, await (await fetch(backup)).blob())
  },
  describe: async (): Promise<readonly string[]> =>
    describeTree(await current().filesystem.root("/work")),
  heard: (): readonly string[] => heard,
  causes: (): readonly string[] => causes,
  /** Answers what the app hears when not everything went well. */
  stop: (): Promise<string | undefined> =>
    current()
      .dispose()
      .then(() => undefined, String),
}
export type PackageOps = typeof ops
Object.assign(globalThis, { app: ops })
