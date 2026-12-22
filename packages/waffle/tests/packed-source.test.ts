import { afterEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import ts from "typescript-api"
import { InitializerDoubt } from "../scripts/packed-source/removable.ts"
import { UseDoubt } from "../scripts/packed-source/constants.ts"
import { NameDoubt } from "../scripts/packed-source/private-names.ts"
import { rewritePackage } from "../scripts/packed-source/rewrite.ts"
import { TableDoubt } from "../scripts/packed-source/tables.ts"

const options: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2023,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  strict: true,
  types: [],
}
const scratch: string[] = []
afterEach(() => {
  for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true })
})

/** Rewrites a package whose only public entry is `index.ts`. */
function rewrite(files: Record<string, string>, sideEffects: string[] = []) {
  const root = mkdtempSync(join(tmpdir(), "waffle-packed-source-"))
  scratch.push(root)
  const manifest = { exports: { ".": { types: "./index.ts" } }, sideEffects }
  const all = { "index.ts": "export {}\n", ...files, "package.json": JSON.stringify(manifest) }
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  const report = rewritePackage(root, options)
  return { report, read: (path: string) => readFileSync(join(root, path), "utf8") }
}

const table = "export const Op = { STOP: 1, RETIRE: 7, NAME: 'op' } as const\n"
const leftReasons = (report: ReturnType<typeof rewrite>["report"]) =>
  report.constants.left.map(({ reason }) => reason)

test("writes the values of tables nothing can change", () => {
  const { read, report } = rewrite({
    "core/op.ts": `${table}export const Mask = Object.freeze({ LOW: 0xff, HIGH: 1 << 8, SUM: 2 + 1 })\n`,
    "core/use.ts": `import { Op as Wire, Mask } from "./op.js"
export const send = (post: (...values: unknown[]) => void) =>
  post(Wire.RETIRE, Wire.NAME, Mask.LOW, Mask.HIGH, Mask.SUM)
`,
  })
  expect(read("core/use.ts")).toContain(
    'post((7 as const), ("op" as const), (255 as const), (256 as number), (3 as number))',
  )
  expect(report.constants).toEqual({ written: 5, left: [] })
})

test.each([
  ["an assignment through a cast", ";(Op as { RETIRE: number }).RETIRE = 9", TableDoubt.written],
  ["a deletion", "delete (Op as { RETIRE?: number }).RETIRE", TableDoubt.written],
  ["a destructuring target", ";[(Op as { RETIRE: number }).RETIRE] = [9]", TableDoubt.written],
  ["Object.assign", "Object.assign(Op, { RETIRE: 9 })", TableDoubt.escapes],
  ["an alias", "const other: { RETIRE: number } = Op\nother.RETIRE = 9", TableDoubt.escapes],
  ["another module", 'const m = await import("./op.js")\nconsole.log(m)', TableDoubt.opaque],
  ["a renamed import()", 'const { Op: o } = await import("./op.js")\nvoid o', TableDoubt.opaque],
])("an `as const` table changed by %s keeps being read", (_name, change, reason) => {
  const use = 'import { Op } from "./op.js"\nexport const read = () => Op.RETIRE\n'
  const { read, report } = rewrite({
    "core/op.ts": table,
    "core/use.ts": use,
    "core/change.ts": `import { Op } from "./op.js"\nvoid Op.STOP\n${change}\nexport {}\n`,
  })
  expect(read("core/use.ts")).toBe(use)
  expect(report.tables.left).toEqual({ [reason]: ["core/op.ts: Op"] })
})

test("an application can change an exported table unless it is frozen", () => {
  const { read, report } = rewrite({
    "index.ts": 'export { Kind, Frozen } from "./core/kind.js"\n',
    "core/kind.ts": `export const Kind = { Head: 1 } as const
export const Frozen = Object.freeze({ Head: 2 } as const)
export const both = () => [Kind.Head, Frozen.Head]
`,
  })
  expect(read("core/kind.ts")).toContain("[Kind.Head, (2 as const)]")
  expect(report.tables.left).toEqual({ [TableDoubt.exported]: ["core/kind.ts: Kind"] })
})

test("only the real Object.freeze proves a table frozen", () => {
  const { read } = rewrite({
    "index.ts": 'export * from "./core/named.js"\n',
    "core/freeze.ts": `export const freeze = <T>(value: T): T => value
export const objectFreeze = Object.freeze
`,
    "core/named.ts": `import { freeze, objectFreeze } from "./freeze.js"
export const Loose = freeze({ A: 1 } as const)
export const Fixed = objectFreeze({ A: 2 } as const)
export const values = () => [Loose.A, Fixed.A]
{
  const Object = { freeze }
  Object.freeze({})
}
`,
  })
  expect(read("core/named.ts")).toContain("[Loose.A, (2 as const)]")
})

test("a parameter or field that shadows a table keeps its own value", () => {
  const source = `export const limits = Object.freeze({ maxEntries: 64 } as const)
type Limits = { readonly maxEntries: number }
export const full = (count: number, limits: Limits) => count >= limits.maxEntries
export const typed = (count: number, own: typeof limits) => count >= own.maxEntries
export class Cache {
  constructor(readonly limits: Limits) {}
  full = (count: number) => count >= this.limits.maxEntries
}
export const standard = () => limits.maxEntries
`
  const { read } = rewrite({ "core/limits.ts": source })
  const expected = source
    .replace("= Object.freeze", "= /* @__PURE__ */ Object.freeze")
    .replace("() => limits.maxEntries", "() => (64 as const)")
  expect(read("core/limits.ts")).toBe(expected)
})

test("a later spread, computed key or duplicate decides the value", () => {
  const { read } = rewrite({
    "core/spread.ts": `const extra: { A: number } = { A: Date.now() }
const key: string = "A"
const Spread = Object.freeze({ A: 1, ...extra, B: 2 })
const Computed = Object.freeze({ A: 1, [key]: 3, B: 2 })
export const read = () => [Spread.A, Spread.B, Computed.A, Computed.B]
`,
  })
  const values = read("core/spread.ts").replaceAll(/ as (const|number)\)/g, ")")
  expect(values).toContain("[Spread.A, (2), Computed.A, (2)]")
})

test("a value a type claims but the source does not prove stays a read", () => {
  const { report } = rewrite({
    "core/claim.ts": `const Claim = Object.freeze({ A: Number("8") as 5, B: 3 as number as 4 })
export const read = () => [Claim.A, Claim.B]
`,
  })
  expect(leftReasons(report)).toEqual([UseDoubt.member, UseDoubt.type])
})

test("constants from a module with load effects keep the import that runs them", () => {
  const files = {
    "core/install.ts": "Object.assign(globalThis, { installed: true })\nexport {}\n",
    "core/op.ts": `import "./install.js"\n${table}`,
    "core/use.ts": 'import { Op } from "./op.js"\nexport const read = () => Op.RETIRE\n',
  }
  expect(leftReasons(rewrite(files, ["./core/install.ts"]).report)).toEqual([UseDoubt.effectful])
  expect(leftReasons(rewrite(files).report)).toEqual([])
})

test("marks a frozen initializer only when it cannot throw or be noticed", () => {
  const { read, report } = rewrite({
    "core/tables.ts": `import { later } from "./cycle.js"
const objectFreeze = Object.freeze
const inner = { A: 1 }
export const Plain = objectFreeze({ A: 1, B: objectFreeze([1, 2]), inner, run: () => later })
export const Throws = objectFreeze({ A: JSON.parse("{") as number })
export const Typed = objectFreeze(new Uint8Array(4))
export const Early = objectFreeze({ after })
export const Cyclic = objectFreeze({ later })
export const after = Date.now()
`,
    "core/cycle.ts": 'import { Plain } from "./tables.js"\nexport const later = () => Plain\n',
  })
  const text = read("core/tables.ts")
  expect(text).toContain(
    "Plain = /* @__PURE__ */ objectFreeze({ A: 1, B: /* @__PURE__ */ objectFreeze([1, 2])",
  )
  expect(text.match(/@__PURE__/g)).toHaveLength(2)
  expect(report.initializers.left).toEqual({
    [InitializerDoubt.expression]: 1,
    [InitializerDoubt.argument]: 1,
    [InitializerDoubt.loading]: 2,
  })
})

test("a bundler drops a marked table and keeps one whose initializer throws", async () => {
  const root = mkdtempSync(join(tmpdir(), "waffle-packed-bundle-"))
  scratch.push(root)
  const { read } = rewrite({
    "core/tables.ts": `const Unused = Object.freeze({ DROPPED: "dropped-value" } as const)
const Throws = Object.freeze({ KEPT: JSON.parse("kept-value") as string })
export const answer = 1
`,
  })
  writeFileSync(join(root, "tables.ts"), read("core/tables.ts"))
  const built = await Bun.build({ entrypoints: [join(root, "tables.ts")], minify: true })
  const text = await built.outputs[0]!.text()
  expect(text).not.toContain("dropped-value")
  expect(text).toContain("kept-value")
})

test("shortens private names used only as this.name", () => {
  const { read, report } = rewrite({
    "core/counter.ts": `export class Counter {
  private total = 0
  private readonly peers: Counter[] = []
  private shared = 1
  constructor(private readonly step: number, private label: string) {
    this.total = step
    const view = { step, label: this.label }
    console.log(view)
  }
  private bump() {
    this.total += this.step
    this.peers.push(this)
  }
  add() {
    this.bump()
    return this.peers.map((peer) => peer.shared + this.shared + this.total)
  }
}
`,
  })
  const text = read("core/counter.ts")
  expect(Object.values(report.nameTable["core/counter.ts"]!).toSorted()).toEqual([
    "bump",
    "label",
    "peers",
    "step",
    "total",
  ])
  expect(text).toMatch(/const view = \{ step: \$[a-z], label: this\.\$[a-z] \}/)
  expect(text).toContain("peer.shared + this.shared")
  expect(report.names.left).toEqual({ [NameDoubt.use]: 1 })
})

test("two classes in one file never share a short name", () => {
  const { report } = rewrite({
    "core/two.ts": `export class One { private a1 = 1; read() { return this.a1 } }
export class Two { private b1 = 2; read() { return this.b1 } }
`,
  })
  expect(report.nameTable["core/two.ts"]).toEqual({ $a: "a1", $b: "b1" })
})

test("a subclass and its base never end up with the same private name", async () => {
  const { read, report } = rewrite({
    "core/base.ts": `export class Base {
  private value = "base"
  base() { return this.value }
}
`,
    "core/derived.ts": `import { Base } from "./base.js"
export class Derived extends Base {
  private own = "derived"
  derived() { return this.own }
}
`,
  })
  expect(report.nameTable).toEqual({ "core/base.ts": { $a: "value" } })
  expect(report.names.left).toEqual({ [NameDoubt.extends]: 1 })
  const root = mkdtempSync(join(tmpdir(), "waffle-packed-names-"))
  scratch.push(root)
  for (const name of ["base", "derived"])
    writeFileSync(join(root, `${name}.ts`), read(`core/${name}.ts`))
  const { Derived } = await import(join(root, "derived.ts"))
  const instance = new Derived()
  expect([instance.base(), instance.derived()]).toEqual(["base", "derived"])
})

test("a name the short names could collide with stops the rewrite", () => {
  const files = {
    "core/base.ts": "export class Base { private value = 1; read() { return this.value } }\n",
    "core/derived.ts": `import { Base } from "./base.js"
export class Derived extends Base { $a = 2 }
`,
  }
  expect(() => rewrite(files)).toThrow("core/derived.ts already uses the name $a")
})

test.each([
  ["a string key", 'return Object.hasOwn(this, "state")'],
  ["an `in` check", 'return "state" in this'],
  ["a spread of this", "return { ...this }"],
  ["Object.keys(this)", "return Object.keys(this)"],
  ["destructuring", "const { state } = this; return state"],
])("a class that exposes a private member through %s keeps its name", (_name, body) => {
  const { report } = rewrite({
    "core/open.ts": `export class Open { private state = 1; show(): unknown { ${body} } touch() { return this.state } }\n`,
  })
  expect(report.nameTable).toEqual({})
})

test("positions and bytes are the same on every run", () => {
  const files = {
    "core/op.ts": table,
    "core/use.ts": `import { Op } from "./op.js"
export class Use {
  private seen = 0
  read() {
    this.seen++
    return Op
      .RETIRE
  }
}
`,
  }
  const [first, second] = [rewrite(files), rewrite(files)]
  expect(first.read("core/use.ts")).toBe(second.read("core/use.ts"))
  expect(first.report).toEqual(second.report)
  const lines = first.read("core/use.ts").split("\n")
  expect(lines).toHaveLength(files["core/use.ts"].split("\n").length)
  expect(lines[8]).toBe("}")
})

test("a use that starts a statement is left, so it cannot join the line above", () => {
  const { report } = rewrite({
    "core/op.ts": table,
    "core/use.ts": `import { Op } from "./op.js"
export function check(run: () => void) {
  const go = run
  Op.RETIRE === 7 ? go() : undefined
}
`,
  })
  expect(leftReasons(report)).toEqual([UseDoubt.statement])
})
