import { afterEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import ts from "typescript-api"
import { InitializerDoubt } from "../scripts/packed-source/removable.ts"
import { UseDoubt } from "../scripts/packed-source/constants.ts"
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

function writePackage(files: Record<string, string>, sideEffects: readonly string[]): string {
  const root = mkdtempSync(join(tmpdir(), "waffle-packed-source-"))
  scratch.push(root)
  const all = { ...files, "package.json": JSON.stringify({ sideEffects }) }
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  return root
}

/** Rewrites a package. Its manifest lists the modules that do work when they load. */
function rewrite(files: Record<string, string>, sideEffects: readonly string[] = []) {
  const root = writePackage(files, sideEffects)
  const report = rewritePackage(root, options)
  return { root, report, read: (path: string) => readFileSync(join(root, path), "utf8") }
}

/** The `result` that `core/main.ts` exports, before and after the package is rewritten. */
async function results(files: Record<string, string>, sideEffects: readonly string[] = []) {
  const { root, read } = rewrite(files, sideEffects)
  const before = await import(join(writePackage(files, sideEffects), "core/main.ts"))
  const after = await import(join(root, "core/main.ts"))
  return { before: before.result, after: after.result, read }
}

const table = "export const Op = Object.freeze({ STOP: 1, RETIRE: 7, NAME: 'op' } as const)\n"
const leftReasons = (report: ReturnType<typeof rewrite>["report"]) =>
  report.constants.left.map(({ reason }) => reason)

test("writes the values of frozen tables", () => {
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

test("only the real Object.freeze proves a table frozen", () => {
  const { read } = rewrite({
    "core/freeze.ts": `export const freeze = <T>(value: T): T => value
export const objectFreeze = Object.freeze
`,
    "core/named.ts": `import { freeze, objectFreeze } from "./freeze.js"
export const Loose = freeze({ A: 1 } as const)
export const Fixed = objectFreeze({ A: 2 } as const)
export const values = () => [Loose.A, Fixed.A]
`,
  })
  expect(read("core/named.ts")).toContain("[Loose.A, (2 as const)]")
})

test("a table that is not frozen where it is declared stays as it is in Git", () => {
  const source = `const Open = { A: 1 } as const
const Late = { A: 1 }
Object.freeze(Late)
const Counts = new Map([["A", 1]])
export const read = () => [Open.A, Late.A, Counts.get("A")]
`
  const { read, report } = rewrite({ "core/open.ts": source })
  expect(read("core/open.ts")).toBe(source)
  expect(report.files).toBe(0)
  expect(report.tables).toEqual({
    written: 0,
    left: {
      [TableDoubt.open]: ["core/open.ts: Open", "core/open.ts: Late"],
      [TableDoubt.shape]: [],
    },
  })
})

test.each([
  ["left alone when it is not frozen", "{ a: 1 }", 9, "T.a"],
  ["written in when it is frozen", "Object.freeze({ a: 1 })", 1, "(1 as const)"],
])("a table reached through its own method is %s", async (_name, literal, result, text) => {
  const { before, after, read } = await results({
    "core/main.ts": `const T = ${literal}
Reflect.set(T.valueOf(), "a", 9)
export const result = T.a
`,
  })
  expect([before, after]).toEqual([result, result])
  expect(read("core/main.ts")).toContain(`export const result = ${text}`)
})

test.each([
  ["left alone when it is not frozen", "{ A: 1 }", 9, "Op.A"],
  ["written in when it is frozen", "Object.freeze({ A: 1 })", 1, "(1 as const)"],
])("a table reached through a typed module is %s", async (_name, literal, result, text) => {
  const { before, after, read } = await results({
    "core/op.ts": `export const Op = ${literal}\nexport const read = () => Op.A\n`,
    "core/main.ts": `import { read } from "./op.js"
const ns: { Op: { A: number } } = await import("./op.js")
Reflect.set(ns.Op, "A", 9)
const { Op }: { Op: { A: number } } = await import("./op.js")
Reflect.set(Op, "A", 9)
export const result = read()
`,
  })
  expect([before, after]).toEqual([result, result])
  expect(read("core/op.ts")).toContain(`() => ${text}`)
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

test("a table may spread another table, and nothing else", () => {
  const { read, report } = rewrite({
    "core/spread.ts": `const extra: { A: number } = { A: Date.now() }
const key: string = "A"
const Base = Object.freeze({ A: 1, B: 2 } as const)
const Open = { A: 1 }
const FromOpen = Object.freeze({ ...Open })
const Copy = Object.freeze({ ...Base, B: 3 })
const Spread = Object.freeze({ A: 1, ...extra, B: 2 })
const Computed = Object.freeze({ A: 1, [key]: 3, B: 2 })
export const read = () => [Copy.A, Copy.B, Spread.A, Spread.B, Computed.A, Computed.B, FromOpen.A]
`,
  })
  const values = read("core/spread.ts").replaceAll(/ as (const|number)\)/g, ")")
  expect(values).toContain("[(1), (3), Spread.A, Spread.B, Computed.A, Computed.B, FromOpen.A]")
  const left = ["FromOpen", "Spread", "Computed"].map((name) => `core/spread.ts: ${name}`)
  expect(report.tables.left).toEqual({
    [TableDoubt.open]: ["core/spread.ts: Open"],
    [TableDoubt.shape]: left,
  })
})

test.each([
  ["a getter that counts", "{ A: 1, get bump() { return ++(this as { A: number }).A } }"],
  ["a getter that returns the table", "{ A: 1, get self(): unknown { return this } }"],
  ["a method", "{ A: 1, change() { (this as { A: number }).A = 9 } }"],
  ["a setter", "{ A: 1, set to(value: number) { (this as { A: number }).A = value } }"],
  ["a prototype", "{ A: 1, __proto__: { B: 2 } }"],
  ["a value worked out when it runs", "{ A: 1, B: Date.now() }"],
])("a frozen table with %s keeps being read", (_name, literal) => {
  const source = `const Frozen = Object.freeze(${literal})
export const read = () => Frozen.A
`
  const { read, report } = rewrite({ "core/table.ts": source })
  expect(read("core/table.ts")).toContain("() => Frozen.A")
  expect(report.constants.written).toBe(0)
  expect(report.tables.left[TableDoubt.shape]).toEqual(["core/table.ts: Frozen"])
})

test("a value replaces a read that would run before its table exists", () => {
  const { read } = rewrite({
    "core/early.ts": `export function read(): number { return T.a }
read()
const T = Object.freeze({ a: 1 })
`,
  })
  expect(read("core/early.ts")).toContain("{ return (1 as const) }")
})

test("a negative value never follows `-` or starts a `**`", () => {
  const { read, report } = rewrite({
    "core/power.ts": `const T = Object.freeze({ n: -4, p: 3 })
export const read = () => [T.n ** 2, (T.n) ** 2, T.p ** 2, 2 ** T.n, -T.n, 1 - T.n, T.p.toFixed()]
`,
  })
  const text = read("core/power.ts")
  expect(leftReasons(report)).toEqual([
    UseDoubt.sign,
    UseDoubt.sign,
    UseDoubt.sign,
    UseDoubt.position,
  ])
  const { outputText } = ts.transpileModule(text, { compilerOptions: options })
  const values = new Function(`${outputText.replace("export const read =", "return")}`)()()
  expect(values).toEqual([16, 16, 9, 0.0625, 4, 5, "3"])
})

test("a constant is written in only where a value means the same as the read", () => {
  const { read, report } = rewrite({
    "core/places.ts": `const T = Object.freeze({ key: "key", n: 1 } as const)
export enum E { A = T.n | 2 }
export class Named { [T.key]() { return T.n } }
export interface Shape { [T.key]: number }
export const chosen = T.n ? { [T.key]: T.n } : { get [T.key]() { return 2 } }
export const size = T.key.length
export default T.n
`,
  })
  expect(read("core/places.ts")).toContain("[T.key]() { return (1 as const) }")
  expect(read("core/places.ts")).toContain(
    'T.n ? { [("key" as const)]: (1 as const) } : { get [T.key]',
  )
  expect(report.constants.written).toBe(3)
  expect(new Set(leftReasons(report))).toEqual(new Set([UseDoubt.position]))
  expect(report.constants.left).toHaveLength(7)
})

test("a string a bundler could take for a file stays a read", () => {
  const { read, report } = rewrite({
    "core/files.ts": `const File = Object.freeze({ mod: "./other.js", kind: "module" } as const)
export const load = () => import(File.mod)
export const parts = () => import(\`./\${File.mod}\`)
export const url = () => new URL(File.mod, import.meta.url)
export const kind = () => String(File.kind)
`,
    "core/other.ts": "export {}\n",
  })
  expect(read("core/files.ts")).toContain('String(("module" as const))')
  expect(leftReasons(report)).toEqual([UseDoubt.file, UseDoubt.file, UseDoubt.file])
})

test("a value a type claims but the source does not prove stays a read", () => {
  const { report } = rewrite({
    "core/claim.ts": `const Claim = Object.freeze({ A: Number("8") as 5, B: 3 as number as 4 })
export const read = () => [Claim.A, Claim.B]
`,
  })
  expect(leftReasons(report)).toEqual([UseDoubt.table, UseDoubt.table])
  const typed = rewrite({
    "core/claim.ts": `const Claim = Object.freeze({ B: 3 as number as 4 })
export const read = () => [Claim.B]
`,
  })
  expect(leftReasons(typed.report)).toEqual([UseDoubt.type])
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

test.each([
  ["by name", 'export { Op } from "./op.js"', "{ Op }"],
  ["under another name", 'export { Op as Codes } from "./op.js"', "{ Codes as Op }"],
  ["as its default", 'export { Op as default } from "./op.js"', "Op"],
  ["as its default import", 'import { Op } from "./op.js"\nexport default Op', "Op"],
  ["from a module below it", 'export * from "./below.js"', "{ Op }"],
])("a module with effects that re-exports a table %s still loads", async (_name, mid, name) => {
  const files = {
    "core/op.ts": table,
    "core/below.ts": 'export { Op } from "./op.js"\n',
    "core/log.ts": "export const log: string[] = []\n",
    "core/mid.ts": `import { log } from "./log.js"\n${mid}\nlog.push("loaded")\n`,
    "core/main.ts": `import ${name} from "./mid.js"
import { log } from "./log.js"
export const result = [Op.RETIRE, log.length]
`,
  }
  const { before, after } = await results(files, ["./core/mid.ts"])
  expect([before, after]).toEqual([
    [7, 1],
    [7, 1],
  ])
  expect(leftReasons(rewrite(files, ["./core/mid.ts"]).report)).toEqual([UseDoubt.effectful])
  expect(rewrite(files).read("core/main.ts")).toContain("[(7 as const), log.length]")
})

const LOG = "export const log: string[] = []\n"
const INSTALL = 'import { log } from "./log.js"\nlog.push("loaded")\n'
const READ_AND_COUNT = `import { log } from "./log.js"
export const result = [T.A, log.length]
`

test("a sideEffects pattern that could cover a shipped file stops the rewrite", () => {
  const files = {
    "core/log.ts": LOG,
    "core/op.ts": "export const T = Object.freeze({ A: 7 })\n",
    "core/install/mid.ts": `import { log } from "../log.js"
log.push("loaded")
export { T as default } from "../op.js"
`,
    "core/main.ts": `import T from "./install/mid.js"\n${READ_AND_COUNT}`,
  }
  for (const pattern of ["./core/install/**", "./core/{op,log}.ts", "**/mid.ts", "mid.ts"])
    expect(() => rewrite(files, [pattern])).toThrow(`sideEffects has the pattern ${pattern}`)
  expect(() => rewrite(files, ["./tests/**"])).not.toThrow()
})

test("a constant from a sideEffects path below a directory keeps its import", async () => {
  const files = {
    "core/log.ts": LOG,
    "core/op.ts": "export const T = Object.freeze({ A: 7 })\n",
    "core/install/mid.ts": `import { log } from "../log.js"
log.push("loaded")
export { T as default } from "../op.js"
`,
    "core/main.ts": `import T from "./install/mid.js"\n${READ_AND_COUNT}`,
  }
  const { before, after } = await results(files, ["./core/install/mid.ts"])
  expect([before, after]).toEqual([
    [7, 1],
    [7, 1],
  ])
})

test.each([
  ["awaits an import", 'await import("./install.js")'],
  ["imports in a class", 'class Load { static done = import("./install.js") }\nawait Load.done'],
])("a module that %s while it loads keeps its own import", async (_name, load) => {
  const files = {
    "core/log.ts": LOG,
    "core/install.ts": INSTALL,
    "core/op.ts": `${load}\nexport const T = Object.freeze({ A: 1 })\n`,
    "core/below.ts": 'export { T } from "./op.js"\n',
  }
  for (const from of ["op", "below"]) {
    const main = `import { T } from "./${from}.js"\n${READ_AND_COUNT}`
    const { before, after } = await results({ ...files, "core/main.ts": main }, [
      "./core/install.ts",
    ])
    expect([before, after]).toEqual([
      [1, 1],
      [1, 1],
    ])
  }
})

test.each([
  ["an awaited import", 'await import("./install.js")'],
  [
    "a function called where it is written",
    'void (async () => { await import("./install.js") })()',
  ],
  ["a function called by name", 'const load = () => import("./install.js")\nvoid load()'],
  ["a callback", 'void ["./install.js"].map((name) => import(name))'],
  ["a function that nothing calls yet", 'export const load = () => import("./install.js")'],
])("a module with import() in %s keeps its own import", (_name, load) => {
  const { report } = rewrite({
    "core/install.ts": "export {}\n",
    "core/op.ts": `${load}\n${table}`,
    "core/below.ts": 'export { Op } from "./op.js"\n',
    "core/use.ts": 'import { Op } from "./below.js"\nexport const read = () => Op.RETIRE\n',
  })
  expect(leftReasons(report)).toEqual([UseDoubt.effectful])
})

test.each([
  ["calls it", 'require("./install.ts")'],
  ["takes it from import.meta", 'import.meta.require("./install.ts")'],
  ["takes it from import.meta by key", 'import.meta["require"]("./install.ts")'],
  ["wraps the key in parentheses", 'import.meta[("require")]("./install.ts")'],
  ["gives the key a type", 'import.meta["require" as const]("./install.ts")'],
  ["keeps the key in a template", "const key = `require`\nvoid key"],
  ["takes it from globalThis", 'globalThis.require("./install.ts")'],
  ["gives it another name", "const load = require\nvoid load"],
  ["passes it on", "void { require }"],
])("a module that uses require() stops the rewrite when it %s", (_name, load) => {
  const source = `// @ts-nocheck\n${load}\nexport const T = Object.freeze({ a: 1 })\n`
  const files = {
    "core/log.ts": LOG,
    "core/install.ts": INSTALL,
    "core/op.ts": source,
    "core/main.ts": `import { T } from "./op.js"
import { log } from "./log.js"
export const result = [T.a, log.length]
`,
  }
  expect(() => rewrite(files, ["./core/install.ts"])).toThrow("core/op.ts:2 uses require()")
  expect(() => rewrite({ "scripts/load.cjs": `${load}\n` })).toThrow("scripts/load.cjs:1 uses")
})

test.each([
  ["awaits", "await Promise.resolve()"],
  ["loops over promises", "for await (const _ of [Promise.resolve()]);"],
  ["waits to dispose", "await using _ = { async [Symbol.asyncDispose]() {} }"],
  ["awaits a member's name", "class Named { [await Promise.resolve('a')]() {} }\nvoid Named"],
])("modules keep their order when one %s while it loads", async (_name, wait) => {
  const files = {
    "core/log.ts": "export const log: number[] = []\n",
    "core/op.ts": `// @ts-nocheck\n${wait}\nexport const T = Object.freeze({ a: 1 })\n`,
    "core/first.ts": 'import { T } from "./op.js"\nimport { log } from "./log.js"\nlog.push(T.a)\n',
    "core/second.ts": 'import { log } from "./log.js"\nlog.push(2)\n',
    "core/main.ts": `import "./first.js"
import "./second.js"
import { log } from "./log.js"
export const result = log.join(",")
`,
  }
  const listed = ["./core/first.ts", "./core/second.ts", "./core/main.ts"]
  const { before, after } = await results(files, listed)
  expect([before, after]).toEqual(["2,1", "2,1"])
  expect(leftReasons(rewrite(files, listed).report)).toEqual([UseDoubt.effectful])
})

test("an await that runs later does not keep an import", () => {
  const { report } = rewrite({
    "core/op.ts": `export const wait = async () => { await Promise.resolve() }\n${table}`,
    "core/use.ts": 'import { Op } from "./op.js"\nexport const read = () => Op.RETIRE\n',
  })
  expect(report.constants.left).toEqual([])
})

test.each(["node:module", "module"])("a module that uses %s keeps its import", async (loader) => {
  const files = {
    "core/log.ts": LOG,
    "core/install.ts": INSTALL,
    "core/op.ts": `// @ts-ignore Its types are not installed here.
import { createRequire } from "${loader}"
createRequire(import.meta.url)("./install.ts")
export const T = Object.freeze({ A: 1 })
`,
    "core/main.ts": `import { T } from "./op.js"\n${READ_AND_COUNT}`,
  }
  const listed = ["./core/install.ts"]
  const { before, after } = await results(files, listed)
  expect([before, after]).toEqual([
    [1, 1],
    [1, 1],
  ])
  expect(leftReasons(rewrite(files, listed).report)).toEqual([UseDoubt.effectful])
})

test("a member called require is not the loader", () => {
  const files = {
    "core/table.ts": `interface Records { require(id: number): number }
class Table { require(id: number) { return id } }
const records: Records = { require: (id) => id }
export class Owner {
  constructor(private readonly table: Table) {}
  read(pid: number) { return this.table.require(pid) + records.require(pid) }
}
`,
  }
  expect(() => rewrite(files)).not.toThrow()
})

test("a module that loads one from outside the package keeps its own import", () => {
  const files = {
    "core/outside.ts": '// @ts-expect-error It is not installed.\nimport "elsewhere"\nexport {}\n',
    "core/op.ts": `import "./outside.js"\n${table}`,
    "core/use.ts": 'import { Op } from "./op.js"\nexport const read = () => Op.RETIRE\n',
  }
  expect(leftReasons(rewrite(files).report)).toEqual([UseDoubt.effectful])
})

test("an enum member keeps its type", () => {
  const { read, report } = rewrite({
    "core/typed.ts": `export enum E { A = "a", B = "b" }
export enum One { A = 1 }
const Table = Object.freeze({ a: "a" as E.A, one: 1 as One })
export const typed = [Table.a, Table.one] as const
`,
  })
  expect(read("core/typed.ts")).toContain("[Table.a, Table.one] as const")
  expect(leftReasons(report)).toEqual([UseDoubt.type, UseDoubt.type])
})

test.each([
  ["replaces a member", ";(Object as { freeze: unknown }).freeze = <T>(value: T) => value"],
  ["replaces a member through globalThis", "globalThis.Object.freeze = <T>(value: T) => value"],
  ["finds it by name", 'globalThis["Object"].freeze = <T>(value: T) => value'],
  ["takes it from an inherited method", 'Reflect.set(Object.valueOf(), "freeze", undefined)'],
  ["names freeze in a string", 'Reflect.set(({}).constructor, "freeze", undefined)'],
  ["names freeze in another call", 'new Set<string>().add("freeze")'],
  [
    "names freeze behind the event",
    ';({ addEventListener: (...all: string[]) => all }).addEventListener("resume", "freeze")',
  ],
  ["listens for an event called Object", 'new EventTarget().addEventListener("Object", null)'],
  ["writes freeze on anything", "Object.prototype.constructor.freeze = undefined"],
  ["redefines a member", 'Object.defineProperty(Object, "keys", { value: undefined })'],
  ["deletes a member", "delete (Object as { freeze?: unknown }).freeze"],
  ["names a member by key", "Object[`keys`]({})"],
  ["gives it another name", "const O = Object\nvoid O"],
  ["takes it out of globalThis", "const { Object: O } = globalThis\nvoid O"],
  ["replaces it", ";(globalThis as { Object: unknown }).Object = {}"],
  ["declares its own", "const Object = { freeze: <T>(value: T) => value }\nvoid Object.freeze"],
])("a module that %s stops the rewrite", (_name, change) => {
  const problem = "could change Object.freeze"
  expect(() => rewrite({ "core/change.ts": `${change}\nexport {}\n` })).toThrow(
    `core/change.ts:1 ${problem}`,
  )
  expect(() => rewrite({ "scripts/change.mjs": "globalThis.Object.freeze = String\n" })).toThrow(
    `scripts/change.mjs:1 ${problem}`,
  )
})

test("a module may read and call Object.name, and name its own things freeze", () => {
  const files = {
    "core/use.ts": `const objectFreeze = Object.freeze
type Loose = Object
export class Gate { freeze(): void {} }
export const use = (gate: Gate, value: Loose) => {
  gate.freeze()
  globalThis.Object.keys(value)
  return [Object.prototype, Object.hasOwn(value, "a"), objectFreeze({})]
}
`,
  }
  expect(() => rewrite(files)).not.toThrow()
})

test("a module may listen for the event called freeze", () => {
  const listen =
    'export const listen = (page: EventTarget) => page.addEventListener("freeze", null)'
  expect(() => rewrite({ "core/listen.ts": `${listen}\n` })).not.toThrow()
})

test("a stack trace has the names and lines of the source in Git", async () => {
  const files = {
    "core/op.ts": table,
    "core/main.ts": `import { Op } from "./op.js"
class Client {
  private total = Op
    .RETIRE
  private open(code: number): never {
    const reason = code === Op.STOP ? Op.NAME : "other"; throw new Error(reason + this.total)
  }
  start() {
    this.open(Op
      .STOP)
  }
}
const trace = () => {
  try {
    new Client().start()
  } catch (error) {
    return (error as Error).stack
  }
}
export const result = trace()
`,
  }
  const { root } = rewrite(files)
  const git = writePackage(files, [])
  const trace = async (directory: string) => {
    const { result } = await import(join(directory, "core/main.ts"))
    const own = String(result)
      .split("\n")
      .filter((line) => !line.includes("packed-source.test"))
    // Columns move when a value is written in.
    return own
      .join("\n")
      .replaceAll(realpathSync(directory), "")
      .replaceAll(/:\d+(\)?)$/gm, "$1")
  }
  const packed = await trace(root)
  expect(packed).toBe(await trace(git))
  expect(packed).toMatch(
    /Error: op7\n +at open \(\/core\/main\.ts:6\)\n +at start \(\/core\/main\.ts:9\)/,
  )
})

test("line separators in a value never add a line", async () => {
  const files = {
    "core/main.ts": `const S = Object.freeze({ sep: "\\u2028\\u2029" })
export const s = S\u2028.sep
function fail() { throw new Error("here") }
const trace = () => { try { fail() } catch (error) { return (error as Error).stack } }
export const result = [s, /main\\.ts:(\\d+)/.exec(String(trace()))![1]]
`,
  }
  const { before, after, read } = await results(files)
  expect(after).toEqual(before)
  expect(read("core/main.ts")).toContain('("\\u2028\\u2029" as const\u2028)')
})

test.each([
  ["a method of the frozen object", "Object.freeze({ run() { calls++ } }).run()"],
  ["a function in the frozen array", "Object.freeze([() => calls++])[0]!()"],
  ["a getter that a pattern reads", null],
])("a call that runs %s is not marked", async (_name, call) => {
  const unused = call
    ? `const unused = ${call}`
    : "const { unused } = Object.freeze({ get unused() { return calls++ } })"
  const source = `let calls = 0\n${unused}\nexport const result = calls\n`
  const { before, after, read } = await results({ "core/main.ts": source })
  expect([before, after]).toEqual([1, 1])
  expect(read("core/main.ts")).toBe(source)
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
  expect(text).toContain("Plain = /* @__PURE__ */ objectFreeze({ A: 1, B: objectFreeze([1, 2])")
  expect(text.match(/@__PURE__/g)).toHaveLength(1)
  expect(report.initializers.left).toEqual({
    [InitializerDoubt.expression]: 1,
    [InitializerDoubt.argument]: 1,
    [InitializerDoubt.loading]: 2,
  })
})

test("a computed key is a literal or the call is not marked", () => {
  const { read, report } = rewrite({
    "core/a.ts": `import { keep } from "./b.js"
console.log(keep)
export const key = "x"
`,
    "core/b.ts": `import { key } from "./a.js"
const Name = Object.freeze({ A: "a" } as const)
const dead = Object.freeze({ [key]: 1 })
const plain = Object.freeze({ ["x"]: 1, [Name.A]: 2 })
export const keep = 1
`,
  })
  const text = read("core/b.ts")
  expect(text).toContain("dead = Object.freeze({ [key]: 1 })")
  expect(text).toContain('plain = /* @__PURE__ */ Object.freeze({ ["x"]: 1, [("a" as const)]: 2 })')
  expect(report.initializers).toEqual({ marked: 2, left: { [InitializerDoubt.expression]: 1 } })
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
