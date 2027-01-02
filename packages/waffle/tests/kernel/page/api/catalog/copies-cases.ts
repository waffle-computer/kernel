/** `bash` from a package that has its copies for `fork` in two files. `runner/shell-package.ts` makes it. */
import { installPrograms } from "../../../../../kernel/page/api/catalog.ts"
import { RuntimeFileError } from "../../../../../core/control/runtime-file-error.ts"
import type { ProgramPackage } from "../../../../../kernel/page/types/programs.ts"
import { PACK_VERSION } from "../../../../../kernel/worker/packed.ts"
import {
  type PreparedReceipt,
  WAFFLIFY_REVISION,
} from "../../../../../core/wasi/prepared-receipt.ts"
import { ENV, type PageCase, type Place, sleep, textOf } from "../case.ts"
import { digestOf, PROGRAM, REFUSED, runIn, saved, UNREAD, withOptions } from "./cases.ts"

import { withTraps } from "./trapping-copies.ts"

export const PATH = "/usr/bin/shell"
export const COPY = "/work/mine"
export const USUAL = "shell.fork.wasm"
export const REST = "shell.fork-rest.wasm"
export const TOOL = "wafflify.wasm"
/** The first fork needs only the usual file, and the second one needs both. */
const SCRIPT = "(echo below); x=$(echo got); echo $x"
export const PRINTED = "below\ngot\n"
const NOT_FOUND = 404
const LOOK_MS = 10
const latin1 = new TextDecoder("latin1")

/** From the module that a package's own code imports. */
export async function receiptOfBuild(): Promise<PreparedReceipt> {
  const { href } = new URL("/shell-prepared.js", location.href)
  const { prepared } = (await import(href)) as { readonly prepared: PreparedReceipt }
  return prepared
}
const bytesOf = async (name: string): Promise<Uint8Array<ArrayBuffer>> =>
  new Uint8Array(await (await fetch(`/${name}`)).arrayBuffer())
export const bytesOfShell = (): Promise<Uint8Array<ArrayBuffer>> => bytesOf("shell.wasm")
const answerWith = (bytes: Uint8Array<ArrayBuffer>): Response =>
  new Response(bytes, { headers: { "Content-Type": "application/wasm" } })
export const packageOf = (prepared: PreparedReceipt, path = PATH): ProgramPackage => ({
  name: path,
  programs: [{ path, wasm: new URL("/shell.wasm", location.href), prepared }],
})
/** What this shell prints. */
export async function print({ runtime }: Place, shell = PATH, script = SCRIPT): Promise<string> {
  const { stdout, stderr } = await runtime.run(shell, ["-c", script], { env: ENV })
  return textOf(stdout.bytes) + textOf(stderr.bytes)
}

/** What the page asks for because a program forks, while `work` runs. `instead` may answer. */
export async function asking<T>(
  work: () => Promise<T>,
  instead: (name: string) => Response | undefined = () => undefined,
): Promise<{ readonly got: T; readonly asked: readonly URL[] }> {
  const { fetch } = globalThis
  const asked: URL[] = []
  const seen = (what: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(what instanceof Request ? what.url : what, location.href)
    if (![USUAL, REST, TOOL].includes(nameOf(url))) return fetch(what, init)
    asked.push(url)
    const answer = instead(nameOf(url))
    return answer ? Promise.resolve(answer) : fetch(what, init)
  }
  globalThis.fetch = seen as typeof fetch
  try {
    return { got: await work(), asked }
  } finally {
    globalThis.fetch = fetch
  }
}
export const nameOf = ({ pathname }: URL): string => pathname.split("/").at(-1)!
/** The files, and what the owner of the page hears. */
export const heardIn =
  (heard: string[]) =>
  (error: unknown): void =>
    void heard.push(
      error instanceof RuntimeFileError
        ? `${nameOf(new URL(error.url))} ${error.reason} ${error.status}`
        : String(error),
    )

/** A Worker says why it refuses a program in a message, which can come after the command has ended. */
export async function untilHeard(heard: readonly string[]): Promise<void> {
  while (heard.length === 0) await sleep(LOOK_MS)
}

/** The same program as an earlier build had made it, with its receipt. */
async function older(): Promise<{ bytes: Uint8Array<ArrayBuffer>; receipt: PreparedReceipt }> {
  const [bytes, receipt] = await Promise.all([bytesOfShell(), receiptOfBuild()])
  const says = `"version":${PACK_VERSION}`
  const at = latin1.decode(bytes).lastIndexOf(says) + says.length - 1
  bytes[at] = "0".charCodeAt(0)
  return {
    bytes,
    receipt: { ...receipt, output: { ...receipt.output, sha256: await digestOf(bytes) } },
  }
}
const TOO_OLD =
  `was prepared for another version of this runtime (format 0, wafflify revision ${WAFFLIFY_REVISION}; ` +
  `this runtime runs format ${PACK_VERSION}, wafflify revision ${WAFFLIFY_REVISION}). ` +
  "Build it again with this runtime's tools."

export const copiesCases: readonly PageCase[] = [
  {
    name: "a package's shell gets its copies for fork from the package, each file once for all Workers",
    right: [PRINTED, " 8 got\n", [USUAL, REST]],
    async got(place) {
      await installPrograms(place.runtime, [packageOf(await receiptOfBuild())])
      const many = `for i in 1 2 3 4 5 6 7 8; do shell -c 'x=$(echo got); echo $x' & done | sort | uniq -c | tr -s ' '; wait`
      // This shell starts them, because the system's own has no files here.
      const { got, asked } = await asking(async () => [
        await print(place),
        await print(place, PATH, many),
      ])
      return [...got, asked.map(nameOf)]
    },
  },
  {
    name: "a shell that the page registers by itself has its copies too",
    right: [PRINTED, [USUAL, REST]],
    async got(place) {
      const prepared = await receiptOfBuild()
      await installPrograms(place.runtime, [
        { name: PATH, programs: [{ path: PATH, source: bytesOfShell, prepared }] },
      ])
      const { got, asked } = await asking(() => print(place))
      return [got, asked.map(nameOf)]
    },
  },
  {
    name: "a file that the page writes has its copies through a receipt in the page's options, and so has a copy of it",
    right: [PRINTED, PRINTED, [USUAL, REST]],
    async got(place) {
      const [bytes, receipt] = await Promise.all([bytesOfShell(), receiptOfBuild()])
      return withOptions(place, { preparedReceipts: [receipt] }, async (own) => {
        await own.runtime.filesystem.writeFile("/tmp/own", bytes, PROGRAM)
        await own.sh(`cp /tmp/own ${COPY}`)
        const { got, asked } = await asking(async () => [
          await print(own, COPY),
          await print(own, "/tmp/own"),
        ])
        return [...got, asked.map(nameOf)]
      })
    },
  },
  {
    name: "a copy on a saved volume gets the files that the next page names",
    right: [PRINTED, PRINTED, [USUAL, REST]],
    async got(place) {
      const pkg = packageOf(await receiptOfBuild())
      const options = saved("catalog-copies")
      const first = await withOptions(place, options, async (own) => {
        await installPrograms(own.runtime, [pkg])
        const printed = await print(own)
        await own.sh(`cp ${PATH} ${COPY}`)
        return printed
      })
      return withOptions(place, options, async (own) => {
        // The package's own file has no contents before its first start, and the copy needs none of that.
        await own.runtime.programs.preload(pkg)
        const { got, asked } = await asking(() => print(own, COPY))
        return [first, got, asked.map(nameOf)]
      })
    },
  },
  {
    name: "an address of copies keeps its query, and has the hash of the file beside it",
    right: [PRINTED, [true, true]],
    async got(place) {
      const receipt = await receiptOfBuild()
      const copies = receipt.copies!.map((address) => `${address}?v=1&w=2`)
      await installPrograms(place.runtime, [packageOf({ ...receipt, copies })])
      const { got, asked } = await asking(() => print(place))
      return [
        got,
        asked.map(({ search }) => /^\?v=1&w=2&sha256=[a-f0-9]{64}$/.test(search) || search),
      ]
    },
  },
  {
    name: "the page makes the copies when nobody says where they are, and nobody has to hear of that",
    right: [PRINTED, PRINTED, [TOOL], []],
    async got(place) {
      const receipt = { ...(await receiptOfBuild()), copies: undefined }
      const heard: string[] = []
      return withOptions(place, { onError: heardIn(heard) }, async (own) => {
        await installPrograms(own.runtime, [packageOf(receipt)])
        const { got, asked } = await asking(async () => [await print(own), await print(own)])
        return [...got, asked.map(nameOf), heard]
      })
    },
  },
  {
    name: "the page makes the copies when a file is missing, and its owner hears of the file",
    right: [PRINTED, [USUAL, REST, REST, TOOL], [`${REST} refused ${NOT_FOUND}`]],
    async got(place) {
      const pkg = packageOf(await receiptOfBuild())
      const heard: string[] = []
      return withOptions(place, { onError: heardIn(heard) }, async (own) => {
        await installPrograms(own.runtime, [pkg])
        const { got, asked } = await asking(
          () => print(own),
          (name) => (name === REST ? new Response("", { status: NOT_FOUND }) : undefined),
        )
        return [got, asked.map(nameOf), heard]
      })
    },
  },
  {
    name: "a file with one other instruction is not run, whatever else it says, and its owner hears of it",
    right: [PRINTED, [USUAL, USUAL, TOOL], [`${USUAL} invalid 200`]],
    async got(place) {
      const pkg = packageOf(await receiptOfBuild())
      const wrong = withTraps(await bytesOf(USUAL))
      const heard: string[] = []
      return withOptions(place, { onError: heardIn(heard) }, async (own) => {
        await installPrograms(own.runtime, [pkg])
        const { got, asked } = await asking(
          () => print(own),
          (name) => (name === USUAL ? answerWith(wrong) : undefined),
        )
        return [got, asked.map(nameOf), heard]
      })
    },
  },
  {
    name: "a second package with the same program doesn't change where the files of the first come from",
    right: [PRINTED, PRINTED, ["/shell.fork.wasm", "/shell.fork-rest.wasm"]],
    async got(place) {
      const receipt = await receiptOfBuild()
      const copies = receipt.copies!.map((address) => address.replace("/shell.", "/second/shell."))
      const second = "/opt/second/shell"
      await place.runtime.programs.preload(packageOf(receipt))
      await place.runtime.programs.preload(packageOf({ ...receipt, copies }, second))
      const { got, asked } = await asking(async () => [
        await print(place, second),
        await print(place),
      ])
      return [...got, asked.map(({ pathname }) => pathname)]
    },
  },
  {
    name: "a program from another version of the build says that it has to be built again",
    right: [`Program ${PATH} ${TOO_OLD}`, UNREAD, REFUSED, [`Error: The program shell ${TOO_OLD}`]],
    async got(place) {
      const { bytes, receipt } = await older()
      const programs = [{ path: PATH, source: async () => bytes, prepared: receipt }]
      const loading = place.runtime.programs.preload({ name: "shell", programs })
      const message = await loading.then(String, (error: Error) => error.message)
      const first = await runIn(place, PATH)
      const heard: string[] = []
      const options = { preparedReceipts: [receipt], onError: heardIn(heard) }
      return withOptions(place, options, async (own) => {
        await own.runtime.filesystem.writeFile(COPY, bytes, PROGRAM)
        const second = await runIn(own, COPY)
        await untilHeard(heard)
        return [message, first, second, heard]
      })
    },
  },
]
