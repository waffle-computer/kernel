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
]
