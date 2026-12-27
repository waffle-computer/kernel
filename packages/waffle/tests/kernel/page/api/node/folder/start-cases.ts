/** Programs whose files are in a folder of the computer. */
import * as fs from "node:fs"
import type { PageCase } from "../../case.ts"
import { fileOf } from "../cases.ts"
import { asCase, type FolderCase } from "./mounted.ts"

const encoder = new TextEncoder()
const IOVEC_BYTES = 8
const TEXT_AT = 16
const [TYPE, IMPORT, FUNCTION, MEMORY, EXPORT, CODE, DATA] = [1, 2, 3, 5, 7, 10, 11] as const
/** A length or a number of a module. All are below 16384 here. */
const count = (n: number): number[] => (n < 128 ? [n] : [(n & 127) | 128, n >> 7])
const listed = (...items: readonly (readonly number[])[]): number[] =>
  count(items.length).concat(items.flat())
const named = (name: string): number[] => {
  const bytes = Array.from(encoder.encode(name))
  return count(bytes.length).concat(bytes)
}
const section = (id: number, body: readonly number[]): number[] =>
  [id].concat(count(body.length), body)
/** A program that writes this text and ends. Two whose texts are of the same length are of the same length too. */
function printing(text: string): Uint8Array {
  const bytes = Array.from(encoder.encode(text))
  const piece = [TEXT_AT, 0, 0, 0, bytes.length, 0, 0, 0]
  // i32.const 1, i32.const 0, i32.const 1, i32.const 8, call 0, drop, end
  const code = [0, 0x41, 1, 0x41, 0, 0x41, 1, 0x41, IOVEC_BYTES, 0x10, 0, 0x1a, 0x0b]
  const data = (at: number, what: readonly number[]): number[] =>
    [0, 0x41, at, 0x0b].concat(count(what.length), what)
  return new Uint8Array(
    [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0].concat(
      section(TYPE, listed([0x60, 4, 0x7f, 0x7f, 0x7f, 0x7f, 1, 0x7f], [0x60, 0, 0])),
      section(IMPORT, listed(named("wasi_snapshot_preview1").concat(named("fd_write"), [0, 0]))),
      section(FUNCTION, listed([1])),
      section(MEMORY, listed([0, 1])),
      section(EXPORT, listed(named("memory").concat([2, 0]), named("_start").concat([0, 1]))),
      section(CODE, listed(count(code.length).concat(code))),
      section(DATA, listed(data(0, piece), data(TEXT_AT, bytes))),
    ),
  )
}
const RUNS = { mode: 0o755 }
const DENIED = "Permission denied"
/** More than one thread has them at once. */
const TOGETHER = 12
const CHANGES = 5

const CASES: readonly FolderCase[] = [
  {
    name: "a program starts by its path, from its directory, through a link and from a search",
    right: ["one\n", "one\n", "one\n", "one\n", "one\n"],
    prepare(tree) {
      fs.writeFileSync(tree.at("a/tool"), printing("one\n"), RUNS)
      tree.link("a/tool", "link")
    },
    async got({ sh }) {
      const said: string[] = []
      for (const script of [
        "/host/a/tool",
        "cd /host/a; ./tool",
        "/host/link",
        "PATH=/host/a:$PATH; tool",
        "cd /host/a/b; exec ../tool",
      ])
        said.push(await sh(script))
      return said
    },
  },
  {
    name: "a program that was started by a path from the working directory knows its whole path",
    right: "readlink: /host/a/b/asks\n",
    prepare(tree) {
      fs.copyFileSync(fileOf("asks"), tree.at("a/b/asks"))
      fs.chmodSync(tree.at("a/b/asks"), RUNS.mode)
    },
    got: ({ sh }) => sh("cd /host/a; b/asks readlink /proc/self/exe"),
  },
  {
    name: "a script starts, also one whose interpreter is in the folder or that is started by a link of the system",
    right: ["/host/script x\n", "one\n", "symlink: 0\n/work/link x\n"],
    prepare(tree) {
      fs.writeFileSync(tree.at("tool"), printing("one\n"), RUNS)
      fs.writeFileSync(tree.at("script"), '#!/bin/sh\necho "$0 $1"\n', RUNS)
      fs.writeFileSync(tree.at("other"), "#!/host/tool\n", RUNS)
    },
    got: async ({ sh }) => [
      await sh("/host/script x"),
      await sh("/host/other"),
      await sh("asks symlink /host/script /work/link; /work/link x"),
    ],
  },
  {
    name: "a program that was just replaced by one of the same length is the new one",
    right: Array.from({ length: CHANGES }, (_, i) => `${i}\n`),
    async got({ sh, tree }) {
      const said: string[] = []
      for (let i = 0; i < CHANGES; i++) {
        fs.writeFileSync(tree.at("tool"), printing(`${i}\n`), RUNS)
        said.push(await sh("/host/tool"))
      }
      return said
    },
  },
  {
    name: "several threads start the same program at the same time, new or old",
    right: ["one\n".repeat(TOGETHER), "one\n".repeat(TOGETHER)],
    prepare: (tree) => fs.writeFileSync(tree.at("tool"), printing("one\n"), RUNS),
    async got({ sh, tree }) {
      const all = `${"/host/tool & ".repeat(TOGETHER)} wait`
      const fresh = await sh(all)
      // From now on nobody can have changed it unseen.
      const past = Date.now() / 1000 - 60
      fs.utimesSync(tree.at("tool"), past, past)
      await new Promise((resolve) => setTimeout(resolve, 2100))
      return [fresh, await sh(all)]
    },
  },
  {
    name: "a program with threads starts one of the folder",
    right: "one\n",
    prepare: (tree) => fs.writeFileSync(tree.at("tool"), printing("one\n"), RUNS),
    got: ({ sh }) => sh("starts-late /host/tool"),
  },
  {
    name: "a program with threads starts them also when its file is replaced or gone, but not from other contents",
    right: [["a thread"], ["a thread"], ["no thread", "ended with 1"]],
    async got({ talk, tree }) {
      const tool = tree.at("tool")
      const run = (step: () => void): Promise<readonly string[]> => {
        fs.copyFileSync(fileOf("thread-late"), tool)
        fs.chmodSync(tool, RUNS.mode)
        return talk("/host/tool", [], [step])
      }
      const replace = (): void => {
        fs.writeFileSync(tree.at("new"), printing("new\n"), RUNS)
        fs.renameSync(tree.at("new"), tool)
      }
      const said = [await run(replace), await run(() => fs.unlinkSync(tool))]
      return said.concat([await run(() => fs.appendFileSync(tool, "more"))])
    },
  },
  {
    name: "what is no program says why",
    right: [
      `126\n/usr/bin/dash: 1: /host/file: ${DENIED}\n`,
      `126\n/usr/bin/dash: 1: /host/a: ${DENIED}\n`,
      "127\n/usr/bin/dash: 1: /host/none: not found\n",
    ],
    async got({ sh }) {
      const said: string[] = []
      for (const path of ["file", "a", "none"]) said.push(await sh(`/host/${path}; echo $?`))
      return said
    },
  },
  {
    name: "with noexec nothing in the folder starts",
    right: ["access: Permission denied\naccess: 0\naccess: 0\nroom: right, forbids 9\n", 126],
    options: { noexec: true },
    prepare: (tree) => fs.writeFileSync(tree.at("tool"), printing("one\n"), RUNS),
    async got({ sh, place }) {
      const said = await sh(
        "asks access /host/tool x access /host/tool r access /host/a x room /host",
      )
      const { exit } = await place.sh("/host/tool")
      return [said, (exit as { readonly status: number }).status]
    },
  },
]
export const startCases: readonly PageCase[] = CASES.map(asCase)
