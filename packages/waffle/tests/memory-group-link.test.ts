import { expect, test } from "bun:test"
import { prepareLinkPlan } from "../link/index.js"
import { inspectProfile } from "../link/metadata.js"

const leb = (n: number): number[] =>
  n < 128 ? [n] : [(n % 128) + 128].concat(leb(Math.floor(n / 128)))
const name = (s: string) => leb(s.length).concat(Array.from(new TextEncoder().encode(s)))
const vec = (items: readonly number[][]) => leb(items.length).concat(items.flat())
const section = (id: number, bytes: number[]) => [id].concat(leb(bytes.length), bytes)
const imp = (field: string, descriptor: number[]) => name("env").concat(name(field), descriptor)
const globalImp = (module: string, field: string, mutable: boolean) =>
  name(module).concat(name(field), [3, 0x7f, mutable ? 1 : 0])
const exp = (field: string, kind: number, index: number) => name(field).concat([kind], leb(index))
const sleb = (n: number): number[] => {
  const out: number[] = []
  for (;;) {
    const byte = n & 0x7f
    n >>= 7
    if ((n === 0 && !(byte & 0x40)) || (n === -1 && byte & 0x40)) return out.concat([byte])
    out.push(byte | 0x80)
  }
}
const body = (ops: number[]) => leb(ops.length + 2).concat([0], ops, [0x0b])

interface CoreResourceImports {
  readonly memory?: number[] | null
  readonly table?: number[] | null
  readonly globals?: readonly number[][]
  readonly extendedData?: boolean
}

/** A PIE core: imports shared memory, table, bases and stack; exports a const data address. */
function pieCore(
  stackBounds = false,
  foreignStackName = false,
  resources: CoreResourceImports = {},
): Uint8Array<ArrayBuffer> {
  const stackNames = foreignStackName ? ["foreign"] : ["__stack_high", "__stack_low"]
  const importInfo = stackBounds
    ? leb(stackNames.length).concat(
        stackNames.flatMap((field) => name("env").concat(name(field), leb(0x11))),
      )
    : []
  const dylink = name("dylink.0").concat(
    [1, 4, 16, 2, 0, 0],
    stackBounds ? [4].concat(leb(importInfo.length), importInfo) : [],
  )
  const stackImports = stackBounds
    ? stackNames.map((field) => globalImp("GOT.mem", field, true))
    : []
  const dataGlobal = 3 + stackImports.length + (resources.globals?.length ?? 0)
  return new Uint8Array(
    [0, 97, 115, 109, 1, 0, 0, 0].concat(
      section(0, dylink),
      section(
        1,
        vec([
          [0x60, 0, 0],
          [0x60, 2, 0x7f, 0x7f, 1, 0x7f],
        ]),
      ),
      section(
        2,
        vec(
          [imp("check", [0, 0])].concat(
            resources.memory === null
              ? []
              : [resources.memory ?? imp("memory", [2, 3, 1].concat(leb(65536)))],
            resources.table === null
              ? []
              : [resources.table ?? imp("__indirect_function_table", [1, 0x70, 0, 1])],
            [
              imp("__stack_pointer", [3, 0x7f, 1]),
              imp("__memory_base", [3, 0x7f, 0]),
              imp("__table_base", [3, 0x7f, 0]),
            ],
            stackImports,
            resources.globals ?? [],
          ),
        ),
      ),
      section(3, vec([[1], [0]])),
      section(
        6,
        vec([
          [0x7f, 0].concat(
            resources.extendedData ? [0x23, 1, 0x41, 16, 0x6a, 0x0b] : [0x41, 16, 0x0b],
          ),
        ]),
      ),
      section(
        7,
        vec([
          exp("check", 0, 0),
          exp("bun_core_alloc", 0, 1),
          exp("_start", 0, 2),
          exp("data_sym", 3, dataGlobal),
        ]),
      ),
      // bun_core_alloc returns page 2; _start calls the checkpoint.
      section(10, vec([body([0x41].concat(sleb(131072))), body([0x10, 0])])),
    ),
  )
}

test("a core with dylink.0 is a PIE image with base-relative constant data exports", () => {
  const profile = inspectProfile(pieCore(), "core", false)
  expect(profile.pie).toBe(true)
  expect(Array.from(profile.relativeExports)).toEqual(["data_sym"])
  expect(inspectProfile(pieCore(), "core", false).memory?.memorySize).toBe(16)
})

test("a PIE core may ask for the bounds of its stack, and for no other address", () => {
  expect(inspectProfile(pieCore(true), "core", false).pie).toBe(true)
  expect(() => inspectProfile(pieCore(true, true), "core", false)).toThrow(
    "core GOT.mem.foreign is unsupported",
  )
})

for (const [label, resources] of [
  ["foreign global namespace", { globals: [globalImp("foreign", "unexpected", false)] }],
  [
    "foreign memory namespace",
    { memory: name("foreign").concat(name("memory"), [2, 3, 1], leb(65536)) },
  ],
  [
    "foreign table namespace",
    { table: name("foreign").concat(name("__indirect_function_table"), [1, 0x70, 0, 1]) },
  ],
  ["wrong memory name", { memory: imp("other_memory", [2, 3, 1].concat(leb(65536))) }],
  ["wrong table name", { table: imp("other_table", [1, 0x70, 0, 1]) }],
  ["missing memory", { memory: null }],
  ["missing table", { table: null }],
] satisfies readonly [string, CoreResourceImports][]) {
  test(`PIE core closed shape rejects ${label}`, async () => {
    const source = pieCore(true, false, resources)
    expect(WebAssembly.validate(source)).toBe(true)
    await expect(
      prepareLinkPlan({
        core: {
          id: "core",
          source,
          cooperative: true,
          checkpoint: { module: "env", name: "check" },
          initializeMemory: [],
          initialize: [],
        },
        libraries: [],
        reserve: "bun_core_alloc",
      }),
    ).rejects.toThrow()
  })
}

test("a link member needs the literal true for cooperative trust", async () => {
  const prepare = prepareLinkPlan as (source: unknown) => ReturnType<typeof prepareLinkPlan>
  for (const cooperative of [1, "true", false, undefined]) {
    const core = {
      id: "core",
      source: pieCore(),
      cooperative,
      checkpoint: { module: "env", name: "check" },
      initializeMemory: [],
      initialize: [],
    }
    await expect(prepare({ core, libraries: [], reserve: "bun_core_alloc" })).rejects.toThrow(
      "explicit cooperative trust is required",
    )
  }
})
