/** Whether a program is ours shows in its bytes and in the list of the system image. What its file says counts for nothing. */
import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { rewriteInterruptsOwned } from "../../../interrupt/rewriter-internal.ts"
import { loadImage, SystemImage } from "../../../kernel/late/system-image.ts"
import { compile, type Packed, sectionOf } from "../../../kernel/worker/compile.ts"
import { sh } from "../../../kernel/worker/driver.ts"
import type { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { bootImage } from "../check.ts"
import { NONE } from "../core.ts"
import { PROGRAMS } from "../places.ts"
import { testPrograms } from "../program-tests.ts"
import { spin } from "./hog-programs.ts"
import { build } from "./module.ts"

/** Two programs of the same size. */
const OURS = spin(1)
const OTHER = spin(2)
const DASH = { id: "dash", path: "/usr/bin/dash", aliases: [] }
const TOOL = { id: "tool", path: "/usr/bin/tool", aliases: [] }

/** What a program says about itself here. Its memory has one page. */
const CLAIMED_PAGES = 77
const NOTE: Packed = {
  id: "tool",
  first: { pages: CLAIMED_PAGES, from: 0, length: 0 },
  again: true,
  shared: false,
  long: false,
  fork: undefined,
  build: "",
}
const boastful = (): Uint8Array<ArrayBuffer> => {
  const [name, content] = sectionOf(NOTE)
  return build({
    functions: [{ code: [], export: "_start" }],
    customs: [[name, new TextEncoder().encode(content)]],
  })
}

test("a file that says it was prepared is prepared, unless the list of our programs says so too", async () => {
  let asked = 0
  const admission = {
    admitter: async () => {
      asked++
      return rewriteInterruptsOwned
    },
  }
  const pagesOf = async (id: number, isPrepared: boolean): Promise<number> =>
    (await compile({ id, isPrepared }, boastful(), admission)).first.pages
  expect(await pagesOf(NONE, false)).toBe(1)
  expect(asked).toBe(1)
  expect(await pagesOf(0, false)).toBe(1)
  expect(await pagesOf(0, true)).toBe(CLAIMED_PAGES)
  expect(asked).toBe(1)
})

/** The image of a page, which has only the hashes: whoever looks at the bytes of a program here gets none. */
async function hashesOnly(): Promise<SystemImage> {
  const files = new Map([
    [DASH.id, new Uint8Array(await readFile(`${PROGRAMS}/dash.wasm`))],
    [TOOL.id, OURS],
  ])
  const data = await loadImage([DASH, TOOL], async (id) => files.get(id)!)
  return new (class extends SystemImage {
    override bytesOf(index: number): Uint8Array {
      return this.entries[index]!.name === TOOL.id ? new Uint8Array(0) : super.bytesOf(index)
    }
  })(data)
}
/** A kernel with that image, and the numbers of the programs that it has prepared. */
async function bootCounting(): Promise<{ host: SuspendHost; prepared: number[] }> {
  const prepared: number[] = []
  const admission = { admitter: async () => rewriteInterruptsOwned }
  const host = await bootImage(await hashesOnly(), undefined, {
    compile: (program, source, checked) => {
      prepared.push(program.id)
      return compile(program, source, admission, checked)
    },
    diagnostic: () => {},
  })
  host.files.makeDirs("/work")
  return { host, prepared }
}

testPrograms(
  "a copy of one of our programs is that program, and another file of its size is not",
  async () => {
    const { host, prepared } = await bootCounting()
    await host.files.put("/work/copy", OURS, 0o755)
    await host.files.put("/work/other", OTHER, 0o755)
    const status = async (script: string): Promise<string> => (await sh(host, script)).out
    expect(await status("/work/copy; echo $?; /work/copy; echo $?")).toBe("0\n0\n")
    expect(prepared).not.toContain(NONE)
    expect(await status("/work/other; echo $?")).toBe("0\n")
    expect(prepared.filter((id) => id === NONE)).toHaveLength(1)
    expect(host.kernel.audit()).toEqual([])
  },
)

testPrograms(
  "a program that is changed by one byte is not ours any more, and its fork is refused",
  async () => {
    const { host, prepared } = await bootCounting()
    const dash = new Uint8Array(await readFile(`${PROGRAMS}/dash.wasm`))
    await host.files.put("/work/same", dash, 0o755)
    const last = dash.length - 1
    await host.files.put("/work/changed", dash.with(last, dash[last]! ^ 1), 0o755)
    const status = async (file: string): Promise<string> =>
      (await sh(host, `${file} -c '(echo inside); echo after' 2>/dev/null; echo $?`)).out
    expect(await status("/work/same")).toBe("inside\nafter\n0\n")
    expect(prepared).not.toContain(NONE)
    expect(await status("/work/changed")).toBe("2\n")
    expect(prepared).toContain(NONE)
  },
)
