import { afterEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import ts from "typescript-api"
import { type CheckedOperands, ClassDoubt } from "../scripts/packed-source/classes.ts"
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
function rewrite(
  files: Record<string, string>,
  { sideEffects = [], checked = {} }: { sideEffects?: string[]; checked?: CheckedOperands } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "waffle-packed-source-"))
  scratch.push(root)
  const manifest = { exports: { ".": { types: "./index.ts" } }, sideEffects }
  const all = { "index.ts": "export {}\n", ...files, "package.json": JSON.stringify(manifest) }
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  const report = rewritePackage(root, options, checked)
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
  ["an assignment through a cast", ";(Op as { RETIRE: number }).RETIRE = 9", TableDoubt.used],
  ["a deletion", "delete (Op as { RETIRE?: number }).RETIRE", TableDoubt.used],
  ["a destructuring target", ";[(Op as { RETIRE: number }).RETIRE] = [9]", TableDoubt.used],
  ["Object.assign", "Object.assign(Op, { RETIRE: 9 })", TableDoubt.used],
  ["an alias", "const other: { RETIRE: number } = Op\nother.RETIRE = 9", TableDoubt.used],
  ["a default export", "export default Op", TableDoubt.used],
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

test("a table may spread another table, and nothing else", () => {
  const { read, report } = rewrite({
    "core/spread.ts": `const extra: { A: number } = { A: Date.now() }
const key: string = "A"
const Base = { A: 1, B: 2 } as const
const Copy = Object.freeze({ ...Base, B: 3 })
const Spread = Object.freeze({ A: 1, ...extra, B: 2 })
const Computed = Object.freeze({ A: 1, [key]: 3, B: 2 })
export const read = () => [Copy.A, Copy.B, Spread.A, Spread.B, Computed.A, Computed.B]
`,
  })
  const values = read("core/spread.ts").replaceAll(/ as (const|number)\)/g, ")")
  expect(values).toContain("[(1), (3), Spread.A, Spread.B, Computed.A, Computed.B]")
  const left = ["extra", "Spread", "Computed"].map((name) => `core/spread.ts: ${name}`)
  expect(report.tables.left).toEqual({ [TableDoubt.shape]: left })
})

test.each([
  ["a getter that counts", "{ A: 1, get bump() { return ++(this as { A: number }).A } }"],
  ["a getter that returns the table", "{ A: 1, get self(): unknown { return this } }"],
  ["a method", "{ A: 1, change() { (this as { A: number }).A = 9 } }"],
  ["a setter", "{ A: 1, set to(value: number) { (this as { A: number }).A = value } }"],
  ["a prototype", "{ A: 1, __proto__: { B: 2 } }"],
  ["a value worked out when it runs", "{ A: 1, B: Date.now() }"],
])("a table with %s keeps being read, frozen or not", (_name, literal) => {
  const source = `const Open = ${literal}
const Frozen = Object.freeze(${literal})
export const read = () => [Open.A, Frozen.A]
`
  const { read, report } = rewrite({ "core/table.ts": source })
  expect(read("core/table.ts")).toContain("[Open.A, Frozen.A]")
  expect(report.constants.written).toBe(0)
  expect(report.tables.left).toEqual({
    [TableDoubt.shape]: ["core/table.ts: Open", "core/table.ts: Frozen"],
  })
})

test.each([
  ["a string key", 'import * as ns from "./op.js"\nObject.assign(ns["Op"], { A: 9 })'],
  [
    "a function that takes the module",
    `import * as ns from "./op.js"
const change = (module: { Op: { A: number } }) => (module.Op.A = 9)
change(ns)`,
  ],
  ["a default import", 'import Alias from "./op.js"\n;(Alias as { A: number }).A = 9'],
  [
    "a name the module is exported by",
    'import { ops } from "./all.js"\nObject.assign(ops["Op"], { A: 9 })',
  ],
  ["a renamed star export", 'import { Op as O } from "./all.js"\nObject.assign(O, { A: 9 })'],
  ["a namespace member", 'import * as ns from "./op.js"\nObject.assign(ns.Op, { A: 9 })'],
  ["the module it awaits", 'const m = await import("./op.js")\nObject.assign(m["Op"], { A: 9 })'],
])("a table another module changes through %s keeps being read", (_name, change) => {
  const { read } = rewrite({
    "core/op.ts": `const Op = { A: 1 } as const
export const read = () => Op.A
export { Op, Op as default }
`,
    "core/all.ts": 'export * from "./op.js"\nexport * as ops from "./op.js"\n',
    "core/change.ts": `${change}\nexport {}\n`,
  })
  expect(read("core/op.ts")).toContain("() => Op.A")
})

test("a namespace used only as `module.name` leaves its tables proven", () => {
  const { read } = rewrite({
    "core/op.ts": table,
    "core/use.ts": `import * as ops from "./op.js"
export const read = async () => [ops.Op.RETIRE, (await import("./op.js")).Op.STOP]
`,
    "core/named.ts": 'import { Op } from "./op.js"\nexport const read = () => Op.RETIRE\n',
  })
  expect(read("core/named.ts")).toContain("() => (7 as const)")
})

test.each([
  ["replaces a member", ";(Object as { freeze: unknown }).freeze = <T>(value: T) => value"],
  ["redefines a member", 'Object.defineProperty(Object, "freeze", { value: undefined })'],
  ["deletes a member", "delete (Object as { freeze?: unknown }).freeze"],
  ["names a member by key", 'Object["freeze"]({})'],
  ["gives it another name", "const O = Object\nvoid O"],
  ["replaces it", ";(globalThis as { Object: unknown }).Object = {}"],
])("source that could change Object stops the rewrite when it %s", (_name, change) => {
  const files = { "core/change.ts": `${change}\nexport {}\n` }
  expect(() => rewrite(files)).toThrow(/core\/change\.ts:1 could change a member of Object/)
})

test("a value replaces a read that would run before its table exists", () => {
  const { read } = rewrite({
    "core/early.ts": `export function read(): number { return T.a }
read()
const T = { a: 1 }
`,
  })
  expect(read("core/early.ts")).toContain("{ return (1 as number) }")
})

test("a negative value never follows `-` or starts a `**`", () => {
  const { read, report } = rewrite({
    "core/power.ts": `const T = { n: -4, p: 3 }
export const read = () => [T.n ** 2, (T.n) ** 2, T.p ** 2, 2 ** T.n, -T.n, 1 - T.n, T.p.toFixed()]
`,
  })
  const text = read("core/power.ts")
  expect(leftReasons(report)).toEqual([UseDoubt.sign, UseDoubt.sign, UseDoubt.sign])
  const { outputText } = ts.transpileModule(text, { compilerOptions: options })
  const values = new Function(`${outputText.replace("export const read =", "return")}`)()()
  expect(values).toEqual([16, 16, 9, 0.0625, 4, 5, "3"])
})

test("a value a type claims but the source does not prove stays a read", () => {
  const { report } = rewrite({
    "core/claim.ts": `const Claim = Object.freeze({ A: Number("8") as 5, B: 3 as number as 4 })
export const read = () => [Claim.A, Claim.B]
`,
  })
  expect(leftReasons(report)).toEqual([UseDoubt.table, UseDoubt.table])
  const typed = rewrite({
    "core/claim.ts": `const Claim = { B: 3 as number as 4 }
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
  expect(leftReasons(rewrite(files, { sideEffects: ["./core/install.ts"] }).report)).toEqual([
    UseDoubt.effectful,
  ])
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

test("a computed key is a literal or the call is not marked", () => {
  const { read, report } = rewrite({
    "core/a.ts": `import { keep } from "./b.js"
console.log(keep)
export const key = "x"
`,
    "core/b.ts": `import { key } from "./a.js"
const Name = { A: "a" } as const
const dead = Object.freeze({ [key]: 1 })
const plain = Object.freeze({ ["x"]: 1, [Name.A]: 2 })
export const keep = 1
`,
  })
  const text = read("core/b.ts")
  expect(text).toContain("dead = Object.freeze({ [key]: 1 })")
  expect(text).toContain('plain = /* @__PURE__ */ Object.freeze({ ["x"]: 1, [("a" as const)]: 2 })')
  expect(report.initializers).toEqual({ marked: 1, left: { [InitializerDoubt.expression]: 1 } })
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

const secret = "class Secret { private a = 1; read() { return this.a } }"
const keeps = (body: string, reason: string, files: Record<string, string> = {}) => {
  const { report } = rewrite({ "core/secret.ts": `${secret}\n${body}\n`, ...files })
  expect(report.nameTable["core/secret.ts"]).toBeUndefined()
  expect(report.names.left).toEqual({ [reason]: 1 })
}

test("a class whose instances stay out of key operations is shortened", () => {
  const { report } = rewrite({
    "core/secret.ts": `${secret}
interface Named { readonly name: string }
export const make = () => new Secret()
export const test = (value: unknown) => value instanceof Secret
export const copy = (named: Named) => ({ ...named, ...(named.name ? { a: 1 } : {}) })
export const send = (port: MessagePort, named: Named) => port.postMessage({ named })
`,
  })
  expect(report.names).toEqual({ shortened: 1, left: {} })
})

test.each([
  ["by name", 'export { Secret } from "./core/secret.js"'],
  ["by another name", 'import { Secret } from "./core/secret.js"\nexport { Secret as Client }'],
  ["through a namespace", 'export * as secrets from "./core/secret.js"'],
  ["through a subclass", 'export { Child } from "./core/secret.js"'],
])("a class an application can extend %s keeps its names", (_name, index) => {
  keeps("export { Secret }\nexport class Child extends Secret {}", ClassDoubt.exported, {
    "index.ts": `${index}\n`,
  })
})

test("a class an application can only name as a type is shortened", () => {
  const { report } = rewrite({
    "index.ts": 'export type { Secret } from "./core/secret.js"\n',
    "core/secret.ts": `export ${secret}\n`,
  })
  expect(report.names).toEqual({ shortened: 1, left: {} })
})

test.each([
  ["returned", "export const get = () => Secret"],
  ["stored", "export const all = [Secret]"],
  ["read through its prototype", "export const proto = () => Secret.prototype"],
])("a class that is %s keeps its names", (_name, body) => keeps(body, ClassDoubt.value))

test.each([
  ["Object.assign to it", "Object.assign(secret, {})"],
  ["Object.assign from it", "Object.assign({ b: 1 }, secret)"],
  ["an object spread", "return { ...secret }"],
  ["a spread of one branch", "return { ...(Date.now() ? secret : {}) }"],
  ["a rest pattern", "const { read, ...rest } = secret; return rest"],
  ["an `in` check", 'return "a" in secret'],
  ["an `in` check on an unknown value", 'return "a" in (JSON.parse("{}") as object)'],
  ["an open `in` check", "return key in secret"],
  ["for…in", "for (const name in secret) return name"],
  ["Object.keys", "return Object.keys(secret)"],
  ["Object.keys under another name", "return keys(secret)"],
  ["Object.keys through call", "return Object.keys.call(Object.prototype, secret)"],
  ["Object.entries", "return Object.entries(secret)"],
  ["Object.hasOwn", 'return Object.hasOwn(secret, "a")'],
  ["Object.hasOwn on an unknown value", 'return Object.hasOwn(JSON.parse("{}"), "a")'],
  ["Reflect.get with an open key", "return Reflect.get(secret, key)"],
  ["Reflect.ownKeys", "return Reflect.ownKeys(secret)"],
  ["a proxy", "return new Proxy(secret, {})"],
  ["JSON.stringify", "return JSON.stringify({ list: [secret] })"],
  ["structuredClone", "return structuredClone(new Map([[1, { secret }]]))"],
  ["postMessage", "port.postMessage({ secret })"],
  [
    "postMessage under another name",
    "const send = port.postMessage; Reflect.apply(send, port, [secret])",
  ],
  [
    "our own postMessage",
    "const own: { postMessage(value: Secret): void } = port; own.postMessage(secret)",
  ],
  ["a computed member access", "return (secret as Secret)[key]"],
  ["a wider interface", "return Object.keys(secret as Reader)"],
  ["a generic function", "return names(secret)"],
  ["a subclass", "return Object.keys(new Child())"],
])("a class whose instances reach %s keeps its names", (_name, statement) => {
  keeps(
    `class Child extends Secret { other = 1 }
interface Reader { read(): number }
const keys = Object.keys
const names = <T extends Reader>(value: T) => ({ ...value })
export const child = () => new Child()
export function use(secret: Secret, key: keyof Secret, port: MessagePort): unknown {
  ${statement}
  return undefined
}`,
    ClassDoubt.observed,
  )
})

test("a literal key keeps only the member it names", () => {
  const { report } = rewrite({
    "core/two.ts": `class Two { private kind = 1; private other = 2; read() { return this.kind + this.other } }
export const make = () => new Two()
export const test = (value: object) => "kind" in value
`,
  })
  expect(report.names).toEqual({ shortened: 1, left: { [ClassDoubt.observed]: 1 } })
})

test("a variable that starts empty can hold anything", () => {
  const files = {
    "core/secret.ts": `${secret}
export function use() {
  const fixed = Date.now() ? { a: 1 } : {}
  let any = {}
  any = new Secret()
  return { ...fixed, ...any }
}
`,
  }
  expect(() => rewrite(files)).toThrow("core/secret.ts: object spread at line 6 (itself)")
})

test("a checked type parameter is taken at its word", () => {
  const files = {
    "core/secret.ts": `${secret}
export const make = () => new Secret()
export const wrap = <T extends { read(): number }>(value: T) => ({ ...value })
`,
  }
  expect(rewrite(files).report.names.left).toEqual({ [ClassDoubt.observed]: 1 })
  const checked = { "core/secret.ts": { operations: ["object spread"], reason: "tests only" } }
  expect(rewrite(files, { checked }).report.names.left).toEqual({})
})

test("an operand whose type says nothing stops the rewrite until it is checked", () => {
  const files = {
    "core/walk.ts": `export const walk = (value: object) => Object.values(value)
export const send = (port: MessagePort, value: { body: unknown }) => port.postMessage(value)
export const apply = (port: MessagePort) => Reflect.apply(port.postMessage, port, Array.of(port))
`,
  }
  expect(() => rewrite(files)).toThrow(
    `core/walk.ts: Object.values at line 1 (itself)
core/walk.ts: postMessage at line 2 (.body)
core/walk.ts: postMessage at line 3 (not followed)`,
  )
  const operations = ["Object.values", "postMessage"]
  const checked = { "core/walk.ts": { operations, reason: "tests only" } }
  expect(rewrite(files, { checked }).report.files).toBe(0)
  const stale = { ...checked, "core/gone.ts": { operations: ["in"], reason: "no longer there" } }
  expect(() => rewrite(files, { checked: stale })).toThrow(
    "Nothing needs these checked operands:\ncore/gone.ts: in",
  )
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
