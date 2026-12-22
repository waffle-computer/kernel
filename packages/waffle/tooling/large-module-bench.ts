/**
 * Large-module benchmark: grows real modules to the sizes of large desktop programs with
 * `tests/fixtures/scaled-wasm.ts` and records what preparing and compiling them costs. Peaks and
 * times are recorded, never asserted. See docs/benchmarks/README.md.
 *
 *   bun run bench:large-module <module.wasm>[:supervised-thread] ...
 *     [--sizes 50,100,150] [--cli <wafflify executable>] [--json <file>]
 *
 * The CLI's peak resident size is read through `python3` on Linux.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { InterruptProfile, type InterruptRewriteProfile } from "../core/interrupt-profile.js"
import { loadWafflify, wafflifyPages } from "../interrupt/wafflify-prepare.js"
import { PAGE_BYTES } from "../memory/wasm-pages.js"
import { scaleWasmModule } from "../tests/fixtures/scaled-wasm.js"

const MB = 1_000_000
const MIB = 1024 * 1024
const KIB = 1024

interface Input {
  readonly path: string
  readonly profile: InterruptRewriteProfile
}

interface Options {
  readonly inputs: readonly Input[]
  readonly sizes: readonly number[]
  readonly cli: string | undefined
  readonly json: string | undefined
}

function parseInput(argument: string): Input {
  const separator = argument.lastIndexOf(":")
  const profile = argument.slice(separator + 1)
  if (separator > 0 && profile === InterruptProfile.Supervised)
    return { path: argument.slice(0, separator), profile }
  return { path: argument, profile: InterruptProfile.Ordinary }
}

function parseOptions(args: readonly string[]): Options {
  const inputs: Input[] = []
  let sizes = [50, 100, 150]
  let cli: string | undefined
  let json: string | undefined
  for (let index = 0; index < args.length; index++) {
    const argument = args[index]!
    if (argument === "--sizes") sizes = args[++index]!.split(",").map(Number)
    else if (argument === "--cli") cli = args[++index]
    else if (argument === "--json") json = args[++index]
    else inputs.push(parseInput(argument))
  }
  if (!inputs.length) throw new Error("Pass at least one module.wasm[:supervised-thread]")
  return { inputs, sizes, cli, json }
}

// Linux starts a child's peak resident size at its parent's, so a CLI spawned from this process
// would report this process's heap. A small Python parent runs it and reports its children's peak.
const CHILD_PEAK_RSS = [
  "import resource, subprocess, sys",
  "subprocess.run(sys.argv[1:], check=True, stdout=subprocess.DEVNULL)",
  "print(resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss)",
].join("\n")

function native(cli: string, source: Uint8Array, profile: InterruptRewriteProfile) {
  const scratch = mkdtempSync(join(tmpdir(), "large-module-bench-"))
  try {
    const input = join(scratch, "in.wasm")
    writeFileSync(input, source)
    const args = ["process", input, "-o", join(scratch, "out.wasm"), "--json"]
    const started = performance.now()
    const command = ["python3", "-I", "-c", CHILD_PEAK_RSS, cli]
    const child = Bun.spawnSync(command.concat(args, ["--profile", profile]))
    const ms = performance.now() - started
    if (!child.success) throw new Error(child.stderr.toString())
    // ru_maxrss is in KiB on Linux.
    return { cliMs: Math.round(ms), cliPeakRssBytes: Number(child.stdout.toString()) * KIB }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

async function measure(
  prepare: Awaited<ReturnType<typeof loadWafflify>>,
  source: Uint8Array,
  input: Input,
  cli: string | undefined,
) {
  const charged = wafflifyPages(source) * PAGE_BYTES
  const started = performance.now()
  const run = prepare(source, input.profile)
  const toolMs = performance.now() - started
  const compiled = performance.now()
  await WebAssembly.compile(run.bytes)
  const compileMs = performance.now() - compiled
  return {
    inputBytes: source.byteLength,
    outputBytes: run.bytes.byteLength,
    toolMs: Math.round(toolMs),
    toolPeakBytes: run.memoryBytes,
    toolPeakPerInputByte: Number((run.memoryBytes / source.byteLength).toFixed(2)),
    chargedBytes: charged,
    compileMs: Math.round(compileMs),
    ...(cli ? native(cli, source, input.profile) : {}),
  }
}

const options = parseOptions(Bun.argv.slice(2))
const prepare = await loadWafflify()
const rows = []
for (const input of options.inputs) {
  const source = new Uint8Array(readFileSync(input.path))
  const targets = [source.byteLength].concat(options.sizes.map((size) => size * MB))
  for (const target of targets.filter((bytes) => bytes >= source.byteLength)) {
    const scaled = target === source.byteLength ? source : scaleWasmModule(source, target)
    const row = { module: basename(input.path), profile: input.profile }
    rows.push(Object.assign(row, await measure(prepare, scaled, input, options.cli)))
  }
}
console.table(
  rows.map((row) => ({
    module: row.module,
    "input MiB": Math.round(row.inputBytes / MIB),
    "tool ms": row.toolMs,
    "tool peak MiB": Math.round(row.toolPeakBytes / MIB),
    "peak/input": row.toolPeakPerInputByte,
    "charged MiB": Math.round(row.chargedBytes / MIB),
    "compile ms": row.compileMs,
    "CLI ms": row.cliMs ?? "",
    "CLI RSS MiB": row.cliPeakRssBytes === undefined ? "" : Math.round(row.cliPeakRssBytes / MIB),
  })),
)
if (options.json) writeFileSync(options.json, JSON.stringify({ bun: Bun.version, rows }, null, 2))
