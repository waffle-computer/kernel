/** A shell whose copies for `fork` are two files beside it, as `runner/shell-package.ts` makes it. Here all of them are files of this computer. */
import { readFile, stat } from "node:fs/promises"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { basename } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { RuntimeFileError } from "../../../../../core/control/runtime-file-error.ts"
import type { PreparedReceipt } from "../../../../../core/wasi/prepared-receipt.ts"
import { FORK_TOOL } from "../../../../../kernel/node/places.ts"
import { installPrograms } from "../../../../../kernel/page/api/catalog.ts"
import type { ProgramInstallation } from "../../../../../kernel/page/types/programs.ts"
import type { Runtime } from "../../../../../runtime.ts"
import { ENV, type PageCase, type Place, textOf } from "../case.ts"
import { sh } from "../life/in-page.ts"
import { withRuntime } from "../life/tools.ts"
import { outside } from "./cases.ts"

const PATH = "/usr/bin/shell"
const USUAL = "usual"
const REST = "rest"
const TOOL = "tool"
/** The first fork needs only the usual file, and the second one needs both. */
const SCRIPT = "(echo below); x=$(echo got); echo $x"
const PRINTED = "below\ngot\n"
/** The shell starts itself, because the system's own has no such files. */
const MANY = `for i in 1 2 3 4 5 6 7 8; do shell -c 'x=$(echo got); echo $x' & done | sort | uniq -c | tr -s ' '; wait`

/** From the module that a package's own code imports. */
async function receiptOfBuild(): Promise<PreparedReceipt> {
  const { href } = pathToFileURL(outside.all!.shell.receipt)
  const { prepared } = (await import(href)) as { readonly prepared: PreparedReceipt }
  return prepared
}
const sizeOf = async (file: URL): Promise<number> => (await stat(file)).size

/** Which of the files the runtime reads and compiles for `fork` while `work` runs. Its threads get them compiled. */
async function compiled<T>(
  { copies }: PreparedReceipt,
  work: () => Promise<T>,
): Promise<{ readonly got: T; readonly files: readonly string[] }> {
  const [usual, rest] = copies!.map((address) => new URL(address)) as [URL, URL]
  const names = new Map([
    [await sizeOf(usual), USUAL],
    [await sizeOf(rest), REST],
    [await sizeOf(new URL(FORK_TOOL)), TOOL],
  ])
  const { compile } = WebAssembly
  const files: string[] = []
  WebAssembly.compile = new Proxy(compile, {
    apply(_, __, [bytes, ...more]: Parameters<typeof compile>) {
      files.push(names.get(bytes.byteLength) ?? `${bytes.byteLength} bytes`)
      return compile(bytes, ...more)
    },
  })
  try {
    return { got: await work(), files }
  } finally {
    WebAssembly.compile = compile
  }
}
/** Installs the shell with this receipt, and answers what `scripts` print, what was compiled and what `onError` has heard. */
async function forking(
  place: Place,
  change: (receipt: PreparedReceipt) => PreparedReceipt,
  scripts: readonly string[] = [SCRIPT],
): Promise<unknown> {
  await place.runtime.dispose()
  const receipt = await receiptOfBuild()
  const heard: string[] = []
  const onError = (error: unknown): void =>
    void heard.push(
      error instanceof RuntimeFileError ? `${basename(error.url)} ${error.reason}` : String(error),
    )
  return withRuntime({ onError }, async (runtime) => {
    const wasm = pathToFileURL(outside.all!.shell.wasm)
    const programs = [{ path: PATH, wasm, prepared: change(receipt) }]
    await installPrograms(runtime, [{ name: "shell", programs }])
    await sh(runtime, "true")
    const { got, files } = await compiled(receipt, async () => {
      const printed: string[] = []
      for (const script of scripts) {
        const { stdout, stderr } = await runtime.run(PATH, ["-c", script], { env: ENV })
        printed.push(textOf(stdout.bytes) + textOf(stderr.bytes))
      }
      return printed
    })
    return [got, files, heard]
  })
}
/** Serves the files of copies while `work` runs, and answers what was asked for. */
async function served(
  { copies }: PreparedReceipt,
  work: (addresses: readonly string[]) => Promise<unknown>,
): Promise<{ readonly got: unknown; readonly asked: readonly string[] }> {
  const files = new Map([
    [`/${USUAL}`, await readFile(fileURLToPath(copies![0]!))],
    [`/${REST}`, await readFile(fileURLToPath(copies![1]!))],
  ])
  const asked: string[] = []
  const server = createServer(({ url }, answer) => {
    const { pathname, search } = new URL(url!, "http://localhost")
    asked.push(`${pathname}${search.replace(/[a-f0-9]{64}$/, "HASH")}`)
    answer.writeHead(200, { "Content-Type": "application/wasm", Connection: "close" })
    answer.end(files.get(pathname))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as AddressInfo
  const addresses = Array.from(files.keys(), (path) => `http://127.0.0.1:${port}${path}`)
  try {
    return { got: await work(addresses), asked }
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}
const NOWHERE = "file:///nowhere/shell.fork-rest.wasm"
/** The build gives the second file this name. */
const REST_FILE = basename(NOWHERE)

const ALIAS = "/usr/bin/other-shell"
const READY = "/tmp/ready"
const GO = "/tmp/go"
const FORK = `x=$(echo got)
echo "$x $before"
`
const FORKS_LATE = `before=kept
echo > ${READY}
while [ ! -e ${GO} ]; do :; done
${FORK}${FORK}`
const BOTH = "got kept\ngot kept\n"
const LOOK_MS = 10

/** What the page says of a program whose file is gone, when no package may be asked for it. */
const NOBODY =
  "Error: the file of a program that wants to fork was changed or deleted, and no package can bring it again"

/** The app of a package. It answers with the same buffer each time. */
interface App {
  hasProgram: boolean
  /** It uses the buffer for something else as soon as the page has had it in hand. */
  reusesBuffer: boolean
  loads: number
}
interface Lost {
  readonly runtime: Runtime
  readonly app: App
  readonly installed: ProgramInstallation
}
async function until(isTrue: () => boolean | Promise<boolean>): Promise<void> {
  while (!(await isTrue())) await new Promise((resolve) => setTimeout(resolve, LOOK_MS))
}
/**
 * A shell whose copies for `fork` are nowhere, so they are made from its own bytes. It forks twice after `takeAway`. It is an
 * interactive one, because any other ends when a fork fails. Answers what it printed, how often the app was asked for the
 * program, and what `onError` has heard about it.
 */
async function losing(
  place: Place,
  takeAway: (lost: Lost) => Promise<{ readonly gone?: Promise<void> }>,
): Promise<unknown> {
  await place.runtime.dispose()
  const prepared = { ...(await receiptOfBuild()), copies: [NOWHERE, NOWHERE] }
  const buffer = new Uint8Array(await readFile(outside.all!.shell.wasm))
  const app: App = { hasProgram: true, reusesBuffer: false, loads: 0 }
  const source = async (): Promise<Uint8Array> => {
    app.loads++
    if (!app.hasProgram) throw new Error("no program there")
    // The page gets the answer first, and it still computes the hash then.
    if (app.reusesBuffer) setImmediate(() => buffer.fill(0))
    return buffer
  }
  const heard: string[] = []
  const onError = (error: unknown): void => {
    if (!(error instanceof RuntimeFileError)) heard.push(String(error))
  }
  return withRuntime({ onError }, async (runtime) => {
    const { filesystem } = runtime
    const programs = [{ path: PATH, aliases: [ALIAS], source, prepared }]
    const installed = await installPrograms(runtime, [{ name: "shell", programs }])
    const stdin = new TextEncoder().encode(FORKS_LATE)
    const running = runtime.run(PATH, ["--norc", "-i"], { env: ENV, stdin })
    await until(async () => (await filesystem.stat(READY)) !== undefined)
    const { gone } = await takeAway({ runtime, app, installed })
    await filesystem.writeFile(GO, "")
    // An uninstall is over only when the shell has ended.
    const [{ stdout }] = await Promise.all([running, gone])
    return [textOf(stdout.bytes), app.loads, heard]
  })
}
/** Begins an uninstall, and waits until the page has what it keeps of the program. Nobody has used the alias, so it goes only then. */
async function uninstall({ runtime, installed }: Lost): Promise<{ readonly gone: Promise<void> }> {
  const gone = installed.dispose()
  await until(async () => (await runtime.filesystem.stat(ALIAS)) === undefined)
  return { gone }
}

export const copiesCases: readonly PageCase[] = [
  {
    name: "a package's shell gets its copies for fork from the files beside it, each once for all threads",
    right: [[PRINTED, " 8 got\n"], [USUAL, REST], []],
    got: (place) => forking(place, (receipt) => receipt, [SCRIPT, MANY]),
  },
  {
    name: "a shell gets its copies for fork from a server too, each once for all threads",
    right: {
      got: [[PRINTED, " 8 got\n"], [], []],
      asked: [`/${USUAL}?sha256=HASH`, `/${REST}?sha256=HASH`],
    },
    got: async (place) =>
      served(await receiptOfBuild(), (copies) =>
        forking(place, (receipt) => ({ ...receipt, copies }), [SCRIPT, MANY]),
      ),
  },
  {
    name: "the runtime makes the copies when nobody says where they are, and nobody has to hear of that",
    right: [[PRINTED, PRINTED], [TOOL], []],
    got: (place) =>
      forking(place, (receipt) => ({ ...receipt, copies: undefined }), [SCRIPT, SCRIPT]),
  },
  {
    name: "the runtime makes the copies when a file is missing, and says which one it is",
    right: [[PRINTED], [USUAL, TOOL], [`${REST_FILE} unreachable`]],
    got: (place) =>
      forking(place, (receipt) => ({ ...receipt, copies: [receipt.copies![0]!, NOWHERE] })),
  },
  {
    name: "a file beside the program with other content than its build gave it never runs",
    right: [[PRINTED], [TOOL], [`${REST_FILE} invalid`]],
    got: (place) =>
      forking(place, (receipt) => ({ ...receipt, copies: receipt.copies!.toReversed() })),
  },
  {
    name: "a fork without its files of copies gets the program from its package again",
    right: [BOTH, 2, []],
    got: (place) =>
      losing(place, async ({ runtime }) => {
        await runtime.filesystem.remove(PATH)
        return {}
      }),
  },
  {
    name: "a fork fails when nobody has the program any more, and the shell goes on",
    right: [" kept\n kept\n", 3, ["Error: no program there", "Error: no program there"]],
    got: (place) =>
      losing(place, async ({ runtime, app }) => {
        app.hasProgram = false
        await runtime.filesystem.remove(PATH)
        return {}
      }),
  },
  {
    name: "a shell still forks after its package is uninstalled",
    right: [BOTH, 1, []],
    got: (place) =>
      losing(place, async (lost) => {
        lost.app.hasProgram = false
        return uninstall(lost)
      }),
  },
  {
    name: "a fork fails when the program had lost its file before its package was uninstalled, and the shell goes on",
    right: [" kept\n kept\n", 1, [NOBODY, NOBODY]],
    got: (place) =>
      losing(place, async (lost) => {
        await lost.runtime.filesystem.remove(PATH)
        return uninstall(lost)
      }),
  },
  {
    name: "a fork gets the program from its package again although the app uses the buffer for something else at once",
    right: [BOTH, 2, []],
    got: (place) =>
      losing(place, async ({ runtime, app }) => {
        app.reusesBuffer = true
        await runtime.filesystem.remove(PATH)
        return {}
      }),
  },
]
