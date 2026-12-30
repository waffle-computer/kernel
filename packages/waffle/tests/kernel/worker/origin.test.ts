/** Whether a program is ours shows in its bytes. What its file says about itself counts for nothing. */
import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { rewriteInterruptsOwned } from "../../../interrupt/rewriter-internal.ts"
import { loadImage, SystemImage } from "../../../kernel/late/system-image.ts"
import { compile, compileNow } from "../../../kernel/worker/compile.ts"
import { sh } from "./driver.ts"
import { sectionOf } from "../../../kernel/worker/packed.ts"
import type { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { bootImage } from "../check.ts"
import { NONE } from "../../../kernel/tables/layout.ts"
import { RELEASE } from "../places.ts"
import { testReleased } from "../program-tests.ts"
import type { Root } from "../callers.ts"
import { sceneOf } from "../scene.ts"
import { spin } from "./hog-programs.ts"
import { build } from "./module.ts"
import { auditKernel } from "../audit/kernel.ts"

/** Two programs of the same size. */
const OURS = spin(1)
const OTHER = spin(2)
const DASH = { id: "dash", path: "/usr/bin/dash", aliases: [] }
const TOOL = { id: "tool", path: "/usr/bin/tool", aliases: [] }

/** What a program says about itself here. Its memory has one page. It is shared, because what a file says about a private one is checked. */
const CLAIMED_PAGES = 77
const NOTE: Parameters<typeof sectionOf>[0] = {
  id: "tool",
  first: { pages: CLAIMED_PAGES, from: 0, length: 0 },
  again: true,
  shared: true,
  long: false,
  fork: undefined,
}
const boastful = (): Uint8Array<ArrayBuffer> => {
  const [name, content] = sectionOf(NOTE)
  return build({
    functions: [{ code: [], export: "_start" }],
    pages: 1,
    most: 1,
    shared: true,
    customs: [[name, new TextEncoder().encode(content)]],
  })
}

test("a file that says it was prepared is prepared, unless it is known by its bytes", async () => {
  let asked = 0
  const admission = {
    admitter: async () => {
      asked++
      return rewriteInterruptsOwned
    },
  }
  const pagesOf = async (id: number): Promise<number> =>
    (await compile(id, boastful(), admission)).first.pages
  expect(await pagesOf(NONE)).toBe(1)
  expect(asked).toBe(1)
  expect(await pagesOf(0)).toBe(CLAIMED_PAGES)
  expect(asked).toBe(1)
  const pagesNow = (id: number): number =>
    compileNow(id, boastful(), rewriteInterruptsOwned).first.pages
  expect(pagesNow(NONE)).toBe(1)
  expect(pagesNow(0)).toBe(CLAIMED_PAGES)
})

/** The image of a page, which has only the hashes: whoever looks at the bytes of a program here gets none. */
async function hashesOnly(): Promise<SystemImage> {
  const files = new Map([
    [DASH.id, new Uint8Array(await readFile(`${RELEASE}/dash.wasm`))],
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
async function bootCounting(): Promise<{ host: SuspendHost; root: Root; prepared: number[] }> {
  const prepared: number[] = []
  const admission = { admitter: async () => rewriteInterruptsOwned }
  const host = await bootImage(await hashesOnly(), undefined, {
    compile: (id, source, checked) => {
      prepared.push(id)
      return compile(id, source, admission, checked)
    },
    diagnostic: () => {},
  })
  const { root } = await sceneOf(host)
  root.mkdir("/work")
  return { host, root, prepared }
}

testReleased(
  "a copy of one of our programs is that program, and another file of its size is not",
  async () => {
    const { host, root, prepared } = await bootCounting()
    root.put("/work/copy", OURS, 0o755)
    root.put("/work/other", OTHER, 0o755)
    const status = async (script: string): Promise<string> => (await sh(host, script)).out
    expect(await status("/work/copy; echo $?; /work/copy; echo $?")).toBe("0\n0\n")
    expect(prepared).not.toContain(NONE)
    expect(await status("/work/other; echo $?")).toBe("0\n")
    expect(prepared.filter((id) => id === NONE)).toHaveLength(1)
    expect(auditKernel(host.kernel)).toEqual([])
  },
)

testReleased(
  "a program that is changed by one byte is not ours any more, and its fork is refused",
  async () => {
    const { host, root, prepared } = await bootCounting()
    const dash = new Uint8Array(await readFile(`${RELEASE}/dash.wasm`))
    root.put("/work/same", dash, 0o755)
    const last = dash.length - 1
    root.put("/work/changed", dash.with(last, dash[last]! ^ 1), 0o755)
    const status = async (file: string): Promise<string> =>
      (await sh(host, `${file} -c '(echo inside); echo after' 2>/dev/null; echo $?`)).out
    expect(await status("/work/same")).toBe("inside\nafter\n0\n")
    expect(prepared).not.toContain(NONE)
    expect(await status("/work/changed")).toBe("2\n")
    expect(prepared).toContain(NONE)
  },
)
