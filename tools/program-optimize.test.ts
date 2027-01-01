import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { resolve } from "node:path"
import { test } from "node:test"
import { PROGRAM_MAX_MEMORY_PAGES, THREAD_DEFAULT_MEMORY_PAGES } from "./shared-memory-limits.ts"
import { stageProgram, verifyWasiGuest } from "./program-build-tools.ts"
import { WASI_THREADS_TARGET } from "./wasi-libc-install.ts"
import {
  DEFAULT_OPTIMIZER_TIMEOUT_MS,
  MAX_OPTIMIZER_TIMEOUT_MS,
  optimizeProgram,
  programCOptimizationFlags,
  programOptimizationFlags,
  programOptimizationFlagsFor,
  ProgramOptimizationLevel,
  programOptimizer,
  programOptimizerPath,
  programReleaseEnvironment,
  type OptimizerOptions,
} from "./program-optimize.ts"

const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")
const integer = (value: number): number[] => {
  const bytes: number[] = []
  do {
    const part = value & 127
    value >>>= 7
    bytes.push(part | (value ? 128 : 0))
  } while (value)
  return bytes
}
const text = (value: string) =>
  integer(value.length).concat(Array.from(new TextEncoder().encode(value)))
const section = (kind: number, bytes: number[]) => [kind].concat(integer(bytes.length), bytes)
const signatures = (...items: number[][]) => section(1, [items.length].concat(...items))
const signature = (params: number[], results: number[]) =>
  [0x60].concat(params.length, params, results.length, results)
const custom = (name: string, bytes: number[]) => section(0, text(name).concat(bytes))
const standardEhControl = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x09, 0x02, 0x60, 0x01, 0x7f, 0x00, 0x60,
  0x00, 0x01, 0x7f, 0x03, 0x02, 0x01, 0x01, 0x0d, 0x03, 0x01, 0x00, 0x00, 0x07, 0x07, 0x01, 0x03,
  0x72, 0x75, 0x6e, 0x00, 0x00, 0x0a, 0x14, 0x01, 0x12, 0x00, 0x02, 0x7f, 0x1f, 0x40, 0x01, 0x00,
  0x00, 0x00, 0x41, 0x07, 0x08, 0x00, 0x0b, 0x41, 0x00, 0x0b, 0x0b, 0x00, 0x1b, 0x04, 0x6e, 0x61,
  0x6d, 0x65, 0x03, 0x0b, 0x01, 0x00, 0x01, 0x00, 0x06, 0x63, 0x61, 0x75, 0x67, 0x68, 0x74, 0x0b,
  0x07, 0x01, 0x00, 0x04, 0x65, 0x78, 0x69, 0x74,
])
const standardEhFeatures = custom("target_features", [1, 0x2b].concat(text("exception-handling")))
const withStandardEhFeatures = new Uint8Array(
  Array.from(standardEhControl).concat(standardEhFeatures),
)

function guest(extra: number[] = [], tables: number[] = []) {
  return new Uint8Array(
    [0, 97, 115, 109, 1, 0, 0, 0].concat(
      section(1, [1, 0x60, 0, 1, 0x7f]),
      section(3, [1, 0]),
      tables,
      section(5, [1, 1, 1].concat(integer(4096))),
      section(7, [2].concat(text("value"), [0, 0], text("memory"), [2, 0])),
      section(10, [1, 4, 0, 0x41, 7, 0x0b]),
      custom("name", section(1, [1, 0].concat(text("value")))),
      extra,
    ),
  )
}

function fixture(run: (source: string, destination: string, directory: string) => void) {
  const parent = resolve(process.env.PROGRAM_OPTIMIZER_TEST_ROOT ?? ".build")
  mkdirSync(parent, { recursive: true })
  const directory = mkdtempSync(resolve(parent, "optimizer-test-"))
  try {
    const source = resolve(directory, "compiler.wasm")
    const destination = resolve(directory, "staged.wasm")
    writeFileSync(source, guest())
    writeFileSync(destination, "accepted destination")
    run(source, destination, directory)
    assert.deepEqual(
      readdirSync(directory).filter((name) => name.startsWith(".program-optimize-")),
      [],
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

function verify(path: string) {
  verifyWasiGuest(path)
  const instance = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(path)))
  const value = instance.exports.value
  assert.equal(typeof value, "function")
  assert.ok(typeof value === "function")
  assert.equal(value(), 7)
}

const lastSafeLength = 0xffff_fffe
const boundedTable = (maximum: number) => [0x70, 1, 1].concat(integer(maximum))
const collidingTables = section(4, [2].concat(boundedTable(1), boundedTable(lastSafeLength + 1)))

test("static commands reserve both signal sentinels in every table", () => {
  fixture((source) => {
    const imported = section(2, [1].concat(text("env"), text("table"), [1, 0x70, 0, 1]))
    const bytes = Uint8Array.from(
      [0, 97, 115, 109, 1, 0, 0, 0].concat(imported, section(5, [1, 1, 1].concat(integer(4096)))),
    )
    assert.ok(WebAssembly.validate(bytes))
    writeFileSync(source, bytes)
    assert.throws(() => verifyWasiGuest(source), /define their own tables/)
    writeFileSync(source, guest([], section(4, [1].concat(boundedTable(lastSafeLength)))))
    verifyWasiGuest(source)
    for (const tables of [section(4, [1, 0x70, 0, 1]), collidingTables]) {
      const bytes = guest([], tables)
      assert.ok(WebAssembly.validate(bytes))
      writeFileSync(source, bytes)
      assert.throws(() => verifyWasiGuest(source), /signal sentinels/)
    }
  })
})

test("a table that reaches SIG_IGN cannot enter or leave optimization", () => {
  fixture((source, destination) => {
    const unsafe = guest([], collidingTables)
    const recipe = { source, destination, verify: () => {} }
    writeFileSync(source, unsafe)
    assert.throws(() => optimizeProgram(recipe), /signal sentinels/)
    writeFileSync(source, guest())
    const execute: NonNullable<OptimizerOptions["execute"]> = (command, args, options) => {
      if (args[0] === "--version") return execFileSync(command, args, options)
      writeFileSync(args.at(-1)!, unsafe)
      return ""
    }
    assert.throws(() => optimizeProgram(recipe, { execute }), /signal sentinels/)
    assert.equal(readFileSync(destination, "utf8"), "accepted destination")
  })
})

const unboundedMemory = (minimum: number) => section(5, [1, 0].concat(integer(minimum)))
const boundedMemory = (minimum: number, maximum: number) =>
  section(5, [1, 1].concat(integer(minimum), integer(maximum)))

interface Imported {
  /** `env` when omitted. */
  readonly from?: string
  readonly name: string
  /** `()`, `(i32)`, `(i64)` or `() -> i32`. */
  readonly type: number
}

/** A command that calls each of its imports and nothing else. */
function importing(
  imports: readonly Imported[],
  limits: { readonly table?: number[]; readonly memory?: number[] } = {},
) {
  const { table = [], memory = boundedMemory(1, PROGRAM_MAX_MEMORY_PAGES) } = limits
  const before = [[], [0x41, 7], [0x42, 7], []]
  const after = [[], [], [], [0x1a]]
  const calls = imports.flatMap(({ type }, index) =>
    before[type]!.concat(0x10, index, after[type]!),
  )
  const code = [0].concat(calls, 0x0b)
  const entries = imports.map(({ from = "env", name, type }) =>
    text(from).concat(text(name), 0, type),
  )
  return new Uint8Array(
    [0, 97, 115, 109, 1, 0, 0, 0].concat(
      signatures(
        signature([], []),
        signature([0x7f], []),
        signature([0x7e], []),
        signature([], [0x7f]),
      ),
      section(2, [imports.length].concat(...entries)),
      section(3, [1, 0]),
      table,
      memory,
      section(7, [1].concat(text("run"), 0, imports.length)),
      section(10, [1].concat(integer(code.length), code)),
      custom("name", section(1, [1, imports.length].concat(text("run")))),
    ),
  )
}

const importNames = (path: string) =>
  WebAssembly.Module.imports(new WebAssembly.Module(readFileSync(path))).map(({ name }) => name)

/** Calls `run`, and answers what it called. */
function callsOf(path: string) {
  const calls: string[] = []
  const env = Object.fromEntries(
    importNames(path).map((name) => [name, (value: unknown) => calls.push(`${name} ${value}`)]),
  )
  const instance = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(path)), { env })
  const run = instance.exports.run
  assert.ok(typeof run === "function")
  run()
  return calls
}

/** The table and memory sections of a file, as their bytes. */
function limitsOf(path: string) {
  const bytes = readFileSync(path)
  const found: Record<number, number[]> = {}
  for (let at = 8; at < bytes.length;) {
    const kind = bytes[at++]!
    let size = 0
    for (let shift = 0; ; shift += 7) {
      const byte = bytes[at++]!
      size += (byte & 127) * 2 ** shift
      if (byte < 128) break
    }
    if (kind === 4 || kind === 5)
      found[kind] = section(kind, Array.from(bytes.subarray(at, at + size)))
    at += size
  }
  return { table: found[4], memory: found[5] }
}

const twoOfOne = [
  { name: "write", type: 1 },
  { name: "exit", type: 0 },
  { name: "write", type: 1 },
]

test("a program without maximums gets those of a program from wasm-ld", () => {
  fixture((source, destination) => {
    const input = importing([{ name: "exit", type: 0 }], {
      table: section(4, [2, 0x70, 0, 3, 0x70, 1, 1, 9]),
      memory: unboundedMemory(2),
    })
    writeFileSync(source, input)
    const { input: recorded } = stageProgram(source, destination)
    assert.deepEqual(recorded, { bytes: input.length, sha256: hash(input) })
    assert.deepEqual(readFileSync(source), Buffer.from(input))
    assert.deepEqual(limitsOf(destination), {
      table: section(4, [2, 0x70, 1, 3, 3, 0x70, 1, 1, 9]),
      memory: boundedMemory(2, PROGRAM_MAX_MEMORY_PAGES),
    })
    stageProgram(source, destination, { privateMaximumPages: 2 })
    assert.deepEqual(limitsOf(destination).memory, boundedMemory(2, 2))
  })
})

test("a maximum that is there stays, and a start above the maximum is refused", () => {
  fixture((source, destination) => {
    const attempt = (limits: Parameters<typeof importing>[1], memoryMaximumPages?: number) => {
      writeFileSync(source, importing([], limits))
      optimizeProgram({ source, destination, verify: () => {}, memoryMaximumPages })
    }
    attempt({ memory: boundedMemory(1, 5) }, 9)
    assert.deepEqual(limitsOf(destination).memory, boundedMemory(1, 5))
    assert.throws(() => attempt({ memory: unboundedMemory(3) }, 2), /starts with 3 pages/)
  })
})

/** A command whose `run` adds an entry to table `grown`, and answers how many there were. */
function growing(grown: number, ...tables: number[][]) {
  const code = [0, 0xd0, 0x70, 0x41, 1, 0xfc, 15, grown, 0x0b]
  return new Uint8Array(
    [0, 97, 115, 109, 1, 0, 0, 0].concat(
      signatures(signature([], [0x7f])),
      section(3, [1, 0]),
      section(4, [tables.length].concat(...tables)),
      boundedMemory(1, PROGRAM_MAX_MEMORY_PAGES),
      section(7, [1].concat(text("run"), 0, 0)),
      section(10, [1, code.length].concat(code)),
    ),
  )
}

function runOf(path: string) {
  const { run } = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(path))).exports
  assert.ok(typeof run === "function")
  return run()
}

const oneWithoutMaximum = [0x70, 0, 1]
const oneOfTwo = [0x70, 1, 1, 2]

test("a table that the program grows keeps its maximum, whatever the other tables get", () => {
  for (const program of [
    growing(0, oneOfTwo),
    growing(0, oneOfTwo, oneWithoutMaximum),
    growing(1, oneWithoutMaximum, oneOfTwo),
  ])
    fixture((source, destination) => {
      writeFileSync(source, program)
      assert.equal(runOf(source), 1)
      stageProgram(source, destination)
      assert.equal(runOf(destination), 1)
    })
})

test("a table that the program grows needs a maximum", () => {
  for (const [grown, program] of [
    growing(0, oneWithoutMaximum),
    growing(1, oneOfTwo, oneWithoutMaximum),
  ].entries())
    fixture((source, destination) => {
      writeFileSync(source, program)
      assert.equal(runOf(source), 1)
      assert.throws(
        () => stageProgram(source, destination),
        new RegExp(`grows table ${grown}, which has no maximum. Declare a maximum`),
      )
      assert.equal(readFileSync(destination, "utf8"), "accepted destination")
    })
})

test("a table without a maximum is refused when nothing tells whether it grows", () => {
  fixture((source, destination) => {
    writeFileSync(source, importing([], { table: section(4, [1].concat(oneWithoutMaximum)) }))
    assert.throws(
      () => optimizeProgram({ source, destination, verify: () => {} }),
      /nothing tells whether the program grows it/,
    )
  })
})

test("an import that is listed twice may become one", () => {
  fixture((source, destination) => {
    writeFileSync(source, importing(twoOfOne))
    assert.deepEqual(importNames(source), ["write", "exit", "write"])
    const called = callsOf(source)
    optimizeProgram({ source, destination, verify: verifyWasiGuest })
    assert.deepEqual(importNames(destination).toSorted(), ["exit", "write"])
    assert.deepEqual(callsOf(destination), called)
  })
})

test("an import can't have two types", () => {
  fixture((source, destination) => {
    writeFileSync(
      source,
      importing([
        { name: "write", type: 1 },
        { name: "write", type: 2 },
      ]),
    )
    const execute = () => assert.fail("the program reached Binaryen")
    assert.throws(
      () => optimizeProgram({ source, destination, verify: () => {} }, { execute }),
      /imports env\.write with different types/,
    )
  })
})

/** Stands for an optimizer that writes this program, whatever it is given. */
const answering =
  (program: Uint8Array): NonNullable<OptimizerOptions["execute"]> =>
  (command, args, options) => {
    if (args[0] === "--version") return execFileSync(command, args, options)
    writeFileSync(args.at(-1)!, program)
    return ""
  }

const writeAndExit = [
  { name: "write", type: 1 },
  { name: "exit", type: 0 },
]
/** Two imports whose names are the same when a dot is put between module and field. */
const lookAlikes = [
  { from: "env", name: "log.item", type: 1 },
  { from: "env.log", name: "item", type: 2 },
]
const changedImports: Record<string, readonly [readonly Imported[], readonly Imported[]]> = {
  disappear: [twoOfOne, twoOfOne.slice(0, 1)],
  appear: [twoOfOne, twoOfOne.concat({ name: "read", type: 0 })],
  "change a parameter": [writeAndExit, [{ name: "write", type: 2 }, writeAndExit[1]!]],
  "change its result": [writeAndExit, [writeAndExit[0]!, { name: "exit", type: 3 }]],
  "become one with a similar name": [
    [{ from: "env", name: "log.item", type: 1 }],
    [{ from: "env.log", name: "item", type: 1 }],
  ],
  "disappear beside one with a similar name": [
    lookAlikes.map((entry) => ({ ...entry, type: 1 })),
    [{ from: "env", name: "log.item", type: 1 }],
  ],
}
for (const [change, [before, after]] of Object.entries(changedImports))
  test(`an import can't ${change}`, () => {
    fixture((source, destination) => {
      writeFileSync(source, importing(before))
      const execute = answering(importing(after))
      const program = { source, destination, verify: () => {} }
      assert.throws(() => optimizeProgram(program, { execute }), /changed program imports/)
      assert.equal(readFileSync(destination, "utf8"), "accepted destination")
    })
  })

test("imports of two modules with similar names stay two, each with its type", () => {
  fixture((source, destination) => {
    writeFileSync(source, importing(lookAlikes))
    optimizeProgram({ source, destination, verify: () => {} })
    const calls: unknown[] = []
    const log = (value: unknown) => calls.push(value)
    const imports = { env: { "log.item": log }, "env.log": { item: log } }
    const module = new WebAssembly.Module(readFileSync(destination))
    assert.equal(WebAssembly.Module.imports(module).length, 2)
    const { run } = new WebAssembly.Instance(module, imports).exports
    assert.ok(typeof run === "function")
    run()
    assert.deepEqual(calls, [7, 7n])
  })
})

test("optimization flags and Cargo release environment preserve preopen scanning and EH", () => {
  assert.deepEqual(programCOptimizationFlags, ["-Oz", "-flto"])
  assert.equal(programReleaseEnvironment.CARGO_PROFILE_RELEASE_OPT_LEVEL, "z")
  assert.equal(programReleaseEnvironment.CARGO_PROFILE_RELEASE_LTO, "fat")
  assert.equal(programReleaseEnvironment.CARGO_PROFILE_RELEASE_PANIC, "abort")
  assert.equal(programReleaseEnvironment.CARGO_PROFILE_RELEASE_CODEGEN_UNITS, "1")
  for (const level of Object.values(ProgramOptimizationLevel)) {
    const flags = programOptimizationFlagsFor({ level })
    const scan = flags.indexOf("--no-inline=__wasilibc_populate_preopens")
    assert.ok(scan >= 0 && scan < flags.indexOf(level), `Expected --no-inline before ${level}`)
  }
  assert.ok(programOptimizationFlags.includes("-g"))
  assert.ok(programOptimizationFlags.includes("--enable-exception-handling"))
  assert.ok(
    !Array.from(programOptimizationFlags, String).some((flag) =>
      /fast-math|closed-world|no-validation|all-features|strip-debug|strip-target-features|strip-producers/.test(
        flag,
      ),
    ),
  )
})

test("optimized bytes are verified before replacing staged output and receipts are reproducible", () => {
  fixture((source, destination, directory) => {
    const input = readFileSync(source)
    const producerReceipt = resolve(directory, "python-build.json")
    writeFileSync(producerReceipt, '{"producer":"original accepted receipt"}\n')
    const receiptBytes = readFileSync(producerReceipt)
    let verified = false
    const recipe = {
      source,
      destination,
      producerReceipt,
      verify: (path: string) => {
        assert.equal(readFileSync(destination, "utf8"), "accepted destination")
        assert.ok(
          WebAssembly.Module.customSections(new WebAssembly.Module(readFileSync(path)), "name")
            .length > 0,
        )
        verify(path)
        verified = true
      },
    }
    const first = optimizeProgram(recipe)
    assert.ok(verified)
    assert.deepEqual(readFileSync(source), input)
    assert.deepEqual(readFileSync(producerReceipt), receiptBytes)
    assert.deepEqual(first.input, { bytes: input.length, sha256: hash(input) })
    assert.deepEqual(first.output, {
      bytes: readFileSync(destination).length,
      sha256: hash(readFileSync(destination)),
    })
    assert.deepEqual(first.producerReceipt, {
      bytes: receiptBytes.length,
      sha256: hash(receiptBytes),
    })
    const second = optimizeProgram({ ...recipe, verify })
    assert.deepEqual(second, first)
  })
})

test("invocation uses fixed features, single-thread environment and only private compiler copies", () => {
  fixture((source, destination) => {
    const timeouts: (number | undefined)[] = []
    const execute: NonNullable<OptimizerOptions["execute"]> = (command, args, options) => {
      const argv = Array.from(args ?? [], String)
      if (argv[0] === "--version") return execFileSync(command, args, options)
      assert.ok(argv[0] !== source)
      assert.deepEqual(argv.slice(1, -2), Array.from(programOptimizationFlags))
      assert.deepEqual(options?.env, { BINARYEN_CORES: "1", LC_ALL: "C", TZ: "UTC" })
      assert.equal(argv.at(-2), "-o")
      assert.notEqual(argv.at(-1), destination)
      timeouts.push(options?.timeout)
      return execFileSync(command, args, options)
    }
    optimizeProgram({ source, destination, verify }, { execute })
    optimizeProgram({ source, destination, verify }, { execute, timeoutMs: 45_000 })
    optimizeProgram(
      { source, destination, verify },
      { execute, timeoutMs: MAX_OPTIMIZER_TIMEOUT_MS },
    )
    assert.deepEqual(timeouts, [DEFAULT_OPTIMIZER_TIMEOUT_MS, 45_000, MAX_OPTIMIZER_TIMEOUT_MS])
  })
})

test("one program can be optimized for speed and every other one stays at the size level", () => {
  fixture((source, destination) => {
    const passed: string[][] = []
    const execute: NonNullable<OptimizerOptions["execute"]> = (command, args, options) => {
      if (args[0] !== "--version") passed.push(args.slice(1, -2))
      return execFileSync(command, args, options)
    }
    const program = { source, destination, verify }
    const recorded = [
      undefined,
      ProgramOptimizationLevel.Size,
      ProgramOptimizationLevel.Speed,
      undefined,
    ].map((level) => optimizeProgram({ ...program, level }, { execute }).optimizer.flags)
    assert.deepEqual(recorded, passed, "the receipt records what wasm-opt got")
    const levels = passed.map((flags) => flags.filter((flag) => flag.startsWith("-O")))
    assert.deepEqual(levels, [["-Oz"], ["-Oz"], ["-O3"], ["-Oz"]])
    const others = passed.map((flags) => flags.filter((flag) => !flag.startsWith("-O")))
    for (const flags of others) assert.deepEqual(flags, others[0])
    assert.deepEqual(passed[0], programOptimizationFlags)
  })
})

test("one program can have a lower limit for functions with one caller", () => {
  fixture((source, destination) => {
    const flagsWith = (oneCallerInlineMaxNodes?: number) =>
      optimizeProgram({ source, destination, verify, oneCallerInlineMaxNodes }).optimizer.flags
    const usual = "--one-caller-inline-max-function-size=10000"
    assert.deepEqual(flagsWith(), programOptimizationFlags)
    assert.deepEqual(flagsWith(10_000), programOptimizationFlags)
    for (const nodes of [0, 1_500]) {
      const lower = `--one-caller-inline-max-function-size=${nodes}`
      const expected = programOptimizationFlags.map((flag) => (flag === usual ? lower : flag))
      assert.deepEqual(flagsWith(nodes), expected)
    }
    const execute: NonNullable<OptimizerOptions["execute"]> = () => assert.fail("wasm-opt ran")
    for (const oneCallerInlineMaxNodes of [-1, 1.5, 10_001, Number.NaN]) {
      const program = { source, destination, verify, oneCallerInlineMaxNodes }
      assert.throws(() => optimizeProgram(program, { execute }), /an integer from 0 to 10000/)
    }
  })
})

test("another wasm-opt level fails before invoking wasm-opt", () => {
  fixture((source, destination) => {
    const execute: NonNullable<OptimizerOptions["execute"]> = () => assert.fail("wasm-opt ran")
    for (const level of ["-O2", "-O4", "O3", ""]) {
      const program = { source, destination, verify, level: level as ProgramOptimizationLevel }
      assert.throws(() => optimizeProgram(program, { execute }), /Unknown wasm-opt level/)
    }
    assert.equal(readFileSync(destination, "utf8"), "accepted destination")
  })
})

test("invalid optimizer timeoutMs values fail closed before invoking wasm-opt", () => {
  fixture((source, destination) => {
    let called = 0
    const execute: NonNullable<OptimizerOptions["execute"]> = () => {
      called++
      return ""
    }
    for (const timeoutMs of [
      0,
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      1.5,
      MAX_OPTIMIZER_TIMEOUT_MS + 1,
      Number.MAX_SAFE_INTEGER,
    ]) {
      assert.throws(
        () => optimizeProgram({ source, destination, verify }, { execute, timeoutMs }),
        /Optimizer timeoutMs must be an integer between 1 and 2147483647/,
      )
    }
    assert.equal(called, 0)
    assert.equal(readFileSync(destination, "utf8"), "accepted destination")
  })
})

for (const mode of ["command-failed", "malformed-output", "verifier-rejected"]) {
  test(`${mode} never replaces accepted output or mutates compiler input`, () => {
    fixture((source, destination) => {
      const input = readFileSync(source)
      const execute: NonNullable<OptimizerOptions["execute"]> = (command, args, options) => {
        const argv = Array.from(args ?? [], String)
        if (argv[0] === "--version") return execFileSync(command, args, options)
        if (mode === "command-failed") throw new Error(mode)
        if (mode !== "malformed-output") return execFileSync(command, args, options)
        const output = argv.at(-1)
        assert.ok(output)
        writeFileSync(output, "not wasm")
        return Buffer.alloc(0)
      }
      const reject = () => {
        throw new Error("verifier-rejected")
      }
      assert.throws(() =>
        optimizeProgram(
          { source, destination, verify: mode === "verifier-rejected" ? reject : verify },
          { execute },
        ),
      )
      assert.equal(readFileSync(destination, "utf8"), "accepted destination")
      assert.deepEqual(readFileSync(source), input)
    })
  })
}

test("optimizer discovery honors PATH, the local install and explicit overrides", () => {
  fixture((_source, _destination, root) => {
    const local = resolve(root, ".build/binaryen-version_133/bin")
    const env = { PATH: root }
    const hint = /WASM_OPT.*wasm-opt version 133/
    assert.throws(() => programOptimizerPath(root, env, { searchPath: true }), hint)
    symlinkSync(process.execPath, resolve(root, "wasm-opt"))
    assert.equal(programOptimizerPath(root, env, { searchPath: true }), process.execPath)
    assert.throws(() => programOptimizerPath(root, env), hint)
    mkdirSync(local, { recursive: true })
    const cached = resolve(local, "wasm-opt")
    writeFileSync(cached, "#!/bin/sh\nexit 1\n", { mode: 0o755 })
    assert.equal(programOptimizerPath(root, env, { searchPath: true }), cached)
    assert.equal(
      programOptimizerPath(root, { ...env, WASM_OPT: "wasm-opt" }, { searchPath: true }),
      process.execPath,
    )
    assert.throws(
      () =>
        programOptimizerPath(
          root,
          { ...env, WASM_OPT: resolve(root, "missing") },
          { searchPath: true },
        ),
      hint,
    )
  })
})

test("untrusted tool binaries and version drift are rejected", () => {
  fixture((source, destination, directory) => {
    const executable = resolve(directory, "untrusted-wasm-opt")
    writeFileSync(executable, "not the pinned tool")
    assert.throws(
      () => optimizeProgram({ source, destination, verify }, { executable }),
      /Unpinned wasm-opt/,
    )
    const execute: NonNullable<OptimizerOptions["execute"]> = () =>
      Buffer.from("wasm-opt version 132")
    assert.throws(
      () => optimizeProgram({ source, destination, verify }, { execute }),
      /Unexpected wasm-opt version/,
    )
    assert.equal(readFileSync(destination, "utf8"), "accepted destination")
  })
})

for (const alias of ["same-path", "symlink", "hardlink"]) {
  test(`compiler source cannot be replaced through ${alias}`, () => {
    fixture((source, destination, directory) => {
      const target = resolve(directory, `${alias}.wasm`)
      if (alias === "symlink") symlinkSync(source, target)
      if (alias === "hardlink") linkSync(source, target)
      assert.throws(() =>
        optimizeProgram({ source, destination: alias === "same-path" ? source : target, verify }),
      )
      assert.ok(WebAssembly.validate(readFileSync(source)))
      assert.equal(readFileSync(destination, "utf8"), "accepted destination")
    })
  })
}

test("relocation offsets are never copied across transformed code", () => {
  fixture((source, destination) => {
    writeFileSync(source, guest(custom("reloc.CODE", [0, 0])))
    assert.throws(() => optimizeProgram({ source, destination, verify }), /must be linked/)
    assert.equal(readFileSync(destination, "utf8"), "accepted destination")
  })
})

test("dynamic linking and target feature metadata survive optimization", () => {
  fixture((source, destination) => {
    writeFileSync(
      source,
      guest(
        custom("dylink.0", [1, 4, 0, 0, 0, 0]).concat(
          custom("target_features", [1, 0x2b].concat(text("mutable-globals"))),
        ),
      ),
    )
    optimizeProgram({ source, destination, verify })
    for (const name of ["dylink.0"]) {
      const before = new WebAssembly.Module(readFileSync(source))
      const after = new WebAssembly.Module(readFileSync(destination))
      assert.deepEqual(
        WebAssembly.Module.customSections(after, name),
        WebAssembly.Module.customSections(before, name),
      )
    }
    const module = new WebAssembly.Module(readFileSync(destination))
    const features = WebAssembly.Module.customSections(module, "target_features")[0]
    assert.ok(features)
    assert.ok(new TextDecoder().decode(features).includes("mutable-globals"))
  })
})

test("standard EH optimization preserves tags, target features and nonlocal exits", () => {
  fixture((source, destination) => {
    writeFileSync(source, withStandardEhFeatures)
    const before = new WebAssembly.Module(withStandardEhFeatures)
    optimizeProgram({
      source,
      destination,
      verify: (path) => {
        const module = new WebAssembly.Module(readFileSync(path))
        const instance = new WebAssembly.Instance(module)
        const run = instance.exports.run
        assert.ok(typeof run === "function")
        assert.equal(run(), 7)
      },
    })
    const output = readFileSync(destination)
    const after = new WebAssembly.Module(output)
    assert.deepEqual(WebAssembly.Module.imports(after), WebAssembly.Module.imports(before))
    assert.deepEqual(WebAssembly.Module.exports(after), WebAssembly.Module.exports(before))
    const features = WebAssembly.Module.customSections(after, "target_features")
    assert.equal(features.length, 1)
    assert.ok(new TextDecoder().decode(features[0]).includes("exception-handling"))
    assert.equal(WebAssembly.Module.customSections(after, "name").length, 1)
    assert.deepEqual(readFileSync(source), Buffer.from(withStandardEhFeatures))
  })
})

test("malformed standard EH declarations and instructions fail before invoking the tool", () => {
  const malformed = [
    new Uint8Array(
      [0, 97, 115, 109, 1, 0, 0, 0].concat(signatures(signature([], [])), section(13, [1, 1, 0])),
    ),
    withStandardEhFeatures.subarray(0, -1),
    changedEhControl(27, 2),
    changedEhControl(48, 1),
  ]
  for (const input of malformed) rejectMalformedEh(input)
})

function changedEhControl(offset: number, byte: number) {
  const changed = Buffer.from(standardEhControl)
  changed[offset] = byte
  return changed
}

function rejectMalformedEh(input: Uint8Array) {
  assert.equal(WebAssembly.validate(input), false, "Malformed EH fixture must be invalid")
  fixture((source, destination) => {
    writeFileSync(source, input)
    const execute = () => assert.fail("invalid EH reached Binaryen")
    assert.throws(
      () => optimizeProgram({ source, destination, verify }, { execute }),
      WebAssembly.CompileError,
    )
    assert.equal(readFileSync(destination, "utf8"), "accepted destination")
    assert.deepEqual(readFileSync(source), Buffer.from(input))
  })
}

test("standard EH catch_all_ref and throw_ref preserve the original exception", () => {
  fixture((source, destination) => {
    const code = [0, 0x02, 0x69, 0x1f, 0x40, 1, 3, 0, 0x10, 0, 0x0b, 0x00, 0x0b, 0x0a, 0x0b]
    const bytes = new Uint8Array(
      [0, 97, 115, 109, 1, 0, 0, 0].concat(
        signatures(signature([], [])),
        section(2, [1].concat(text("env"), text("raise"), [0, 0])),
        section(3, [1, 0]),
        section(7, [1].concat(text("run"), [0, 1])),
        section(10, [1].concat(integer(code.length), code)),
        standardEhFeatures,
      ),
    )
    writeFileSync(source, bytes)
    const original = new Error("original exception through optimized EH")
    const check = (path: string) => checkOriginalException(path, original)
    check(source)
    optimizeProgram({ source, destination, verify: check })
    check(destination)
  })
})

function checkOriginalException(path: string, original: Error) {
  const raise = () => {
    throw original
  }
  const instance = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(path)), {
    env: { raise },
  })
  const run = instance.exports.run
  assert.ok(typeof run === "function")
  assert.throws(
    () => run(),
    (error: unknown) => error === original,
  )
}

test("optimizer preserves target features Binaryen does not model", () => {
  fixture((source, destination) => {
    writeFileSync(
      source,
      guest(custom("target_features", [1, 0x2b].concat(text("call-indirect-overlong")))),
    )
    optimizeProgram({ source, destination, verify })
    const features = WebAssembly.Module.customSections(
      new WebAssembly.Module(readFileSync(destination)),
      "target_features",
    )[0]
    assert.ok(features)
    assert.ok(new TextDecoder().decode(features).includes("call-indirect-overlong"))
  })
})

function sharedAtomicGuest(maximumPages: number, withAtomicsFeature: boolean) {
  const imports = [2].concat(
    text("env"),
    text("memory"),
    [2, 3, 1],
    integer(maximumPages),
    text("wasi"),
    text("thread-spawn"),
    [0, 0],
  )
  const exports = [2].concat(text("wasi_thread_start"), [0, 1], text("bump"), [0, 2])
  // i32.atomic.rmw.add(0, local.0) followed by memory.atomic.notify(0, 1)
  const bumpBody = [
    0, 0x41, 0, 0x20, 0, 0xfe, 0x1e, 0x02, 0x00, 0x41, 0, 0x41, 1, 0xfe, 0x00, 0x02, 0x00, 0x1a,
    0x0b,
  ]
  const features = withAtomicsFeature
    ? custom("target_features", [1, 0x2b].concat(text("atomics")))
    : []
  return new Uint8Array(
    [0, 97, 115, 109, 1, 0, 0, 0].concat(
      signatures(signature([0x7f], [0x7f]), signature([0x7f, 0x7f], [])),
      section(2, imports),
      section(3, [2, 1, 0]),
      section(7, exports),
      section(10, [2, 2, 0, 0x0b].concat(integer(bumpBody.length), bumpBody)),
      features,
    ),
  )
}

test("shared atomic guests with a lower memory maximum optimize with pinned flags", () => {
  fixture((source, destination) => {
    const verifyThreaded = (path: string) =>
      verifyWasiGuest(path, {
        target: WASI_THREADS_TARGET,
        threadMaximumPages: THREAD_DEFAULT_MEMORY_PAGES,
      })
    writeFileSync(source, sharedAtomicGuest(THREAD_DEFAULT_MEMORY_PAGES, true))
    optimizeProgram({ source, destination, verifyInput: verifyThreaded, verify: verifyThreaded })
    const output = readFileSync(destination)
    const module = new WebAssembly.Module(output)
    const features = WebAssembly.Module.customSections(module, "target_features")[0]
    assert.ok(features)
    assert.ok(new TextDecoder().decode(features).includes("atomics"))
    const memory = new WebAssembly.Memory({
      initial: 1,
      maximum: THREAD_DEFAULT_MEMORY_PAGES,
      shared: true,
    })
    const instance = new WebAssembly.Instance(module, {
      env: { memory },
      wasi: { "thread-spawn": () => -1 },
    })
    const bump = instance.exports.bump
    assert.ok(typeof bump === "function")
    assert.equal(bump(5), 0)
    assert.equal(bump(7), 5)
    assert.equal(Atomics.load(new Int32Array(memory.buffer), 0), 12)
  })
  fixture((source, destination) => {
    writeFileSync(source, sharedAtomicGuest(THREAD_DEFAULT_MEMORY_PAGES, false))
    assert.throws(
      () =>
        optimizeProgram({
          source,
          destination,
          verify: (path) =>
            verifyWasiGuest(path, {
              target: WASI_THREADS_TARGET,
              threadMaximumPages: THREAD_DEFAULT_MEMORY_PAGES,
            }),
        }),
      /Atomic operations require threads/,
    )
    assert.equal(readFileSync(destination, "utf8"), "accepted destination")
  })
})

test("provisioning action pins the same archive, executable and version as the helper", () => {
  const action = readFileSync(
    new URL("../.github/actions/program-optimizer/action.yml", import.meta.url),
    "utf8",
  )
  for (const expected of [
    programOptimizer.version,
    programOptimizer.archive,
    programOptimizer.archiveSha256,
    programOptimizer.linuxX64Sha256,
  ])
    assert.ok(action.includes(expected), expected)
  assert.match(action, /cache-hit != 'true'/)
  assert.match(action, /trap .* EXIT/)
})

test("a program built with vector instructions keeps them and says that it uses them", () => {
  fixture((source, destination) => {
    const bitsOfLowByte = [0x20, 0, 0xfd, 0x11, 0xfd, 0x62, 0xfd, 0x1b, 0, 0x0b]
    const bytes = new Uint8Array(
      [0, 97, 115, 109, 1, 0, 0, 0].concat(
        signatures(signature([0x7f], [0x7f])),
        section(3, [1, 0]),
        section(5, [1, 1, 1].concat(integer(4096))),
        section(7, [1].concat(text("count"), [0, 0])),
        section(10, [1, bitsOfLowByte.length + 1, 0].concat(bitsOfLowByte)),
        custom("target_features", [1, 0x2b].concat(text("simd128"))),
      ),
    )
    writeFileSync(source, bytes)
    optimizeProgram({ source, destination, verify: () => {} })
    const module = new WebAssembly.Module(readFileSync(destination))
    const [features] = WebAssembly.Module.customSections(module, "target_features")
    assert.ok(new TextDecoder().decode(features).includes("simd128"))
    const { count } = new WebAssembly.Instance(module).exports
    assert.ok(typeof count === "function")
    assert.equal(count(0x7f), 7)
  })
})

for (const [feature, prefix, expected] of [
  ["threads", 0x2b, /Unsupported program target feature/],
  ["future-unknown-feature", 0x2b, /Unsupported program target feature/],
  ["mutable-globals", 0x2d, /Optimizer changed target feature/],
] as const) {
  test(`unsupported or contradicted feature ${prefix}:${feature} leaves accepted output intact`, () => {
    fixture((source, destination) => {
      writeFileSync(source, guest(custom("target_features", [1, prefix].concat(text(feature)))))
      assert.throws(() => optimizeProgram({ source, destination, verify }), expected)
      assert.equal(readFileSync(destination, "utf8"), "accepted destination")
    })
  })
}

test("a verifier cannot silently change candidate bytes", () => {
  fixture((source, destination) => {
    const verify = (path: string) => writeFileSync(path, guest(custom("altered", [1])))
    assert.throws(() => optimizeProgram({ source, destination, verify }), /Verifier changed/)
    assert.equal(readFileSync(destination, "utf8"), "accepted destination")
  })
})

test("unused imports survive the selected optimization policy", () => {
  fixture((source, destination) => {
    const bytes = new Uint8Array(
      [0, 97, 115, 109, 1, 0, 0, 0].concat(
        section(1, [1, 0x60, 0, 1, 0x7f]),
        section(2, [1].concat(text("env"), text("unused"), [0, 0])),
        section(3, [1, 0]),
        section(5, [1, 1, 1].concat(integer(4096))),
        section(7, [1].concat(text("value"), [0, 1])),
        section(10, [1, 4, 0, 0x41, 7, 0x0b]),
      ),
    )
    writeFileSync(source, bytes)
    optimizeProgram({ source, destination, verify: (path) => verifyWasiGuest(path) })
    const module = new WebAssembly.Module(readFileSync(destination))
    assert.deepEqual(WebAssembly.Module.imports(module), [
      { module: "env", name: "unused", kind: "function" },
    ])
    const instance = new WebAssembly.Instance(module, { env: { unused: () => 9 } })
    assert.ok(typeof instance.exports.value === "function")
    assert.equal(instance.exports.value(), 7)
  })
})

test("optimized infinite loops still receive real interrupt checkpoints", () => {
  fixture((source, destination) => {
    const bytes = new Uint8Array(
      [0, 97, 115, 109, 1, 0, 0, 0].concat(
        section(1, [1, 0x60, 0, 0]),
        section(3, [1, 0]),
        section(5, [1, 1, 1].concat(integer(4096))),
        section(7, [1].concat(text("run"), [0, 0])),
        section(10, [1, 7, 0, 0x03, 0x40, 0x0c, 0, 0x0b, 0x0b]),
      ),
    )
    writeFileSync(source, bytes)
    optimizeProgram({ source, destination, verify: (path) => verifyWasiGuest(path) })
    const rewriter = new URL("../packages/waffle/interrupt/rewriter.ts", import.meta.url).href
    const script = `
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { rewriteInterrupts } from ${JSON.stringify(rewriter)};
const bytes = rewriteInterrupts(readFileSync(process.argv[1]), { interval: 7 });
let calls = 0;
const module = new WebAssembly.Module(bytes);
const instance = new WebAssembly.Instance(module, { runtime_proc: { __waffle_fatal: () => ++calls === 3 ? 2 : 0 } });
assert.throws(() => instance.exports.run(), WebAssembly.RuntimeError);
assert.equal(calls, 3);
`
    const result = spawnSync(process.execPath, ["--eval", script, destination], {
      encoding: "utf8",
      timeout: 5000,
    })
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stderr)
  })
})

test("size optimization drops DWARF but keeps verifier function names", () => {
  fixture((source, destination) => {
    writeFileSync(source, guest(custom(".debug_info", [0, 0, 0, 0])))
    optimizeProgram({ source, destination, verify })
    const module = new WebAssembly.Module(readFileSync(destination))
    assert.equal(WebAssembly.Module.customSections(module, ".debug_info").length, 0)
    assert.equal(WebAssembly.Module.customSections(module, "name").length, 1)
  })
})
