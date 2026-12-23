/**
 * Build both modules with the pinned toolchain. For tests there is a second kernel, the finished module with a pause before
 * every access that changes memory, and a third with one before every load too. Usage: bun build.ts [OUT]
 */
import { mkdir } from "node:fs/promises"
import { brotliCompressSync, gzipSync } from "node:zlib"
import { MODULES } from "./core.ts"
import { LAYOUT } from "./files.ts"
import { layoutSource } from "./layout.ts"

const HERE = import.meta.dir
const TOOLCHAIN = `${process.env.RUSTUP_HOME ?? "/work/cache/rustup"}/toolchains/nightly-2026-09-15-x86_64-unknown-linux-gnu/bin`
export const OUT = `${HERE}/out`
/** The module that tests load, and the one where a pause comes before plain loads as well. */
const PAUSED = { checked: [], loads: ["loads"] } as const

function tools(args: readonly string[], stdin: Uint8Array | null = null): Buffer {
  const done = Bun.spawnSync(["mise", "x", "wasm-tools@1.264.0", "--", "wasm-tools"].concat(args), { stdin })
  if (done.exitCode !== 0) throw new Error(done.stderr.toString())
  return done.stdout
}
/** A small number that every Wasm module here needs: a varint of up to 32 bits. */
function varint(bytes: Uint8Array, at: number): { readonly value: number; readonly next: number } {
  let value = 0
  for (let shift = 0; ; shift += 7) {
    const byte = bytes[at++]!
    value |= (byte & 0x7f) << shift
    if (!(byte & 0x80)) return { value: value >>> 0, next: at }
  }
}
const DATA_SECTION = 11
/** Data would be written over the tables by every instance. */
function hasData(bytes: Uint8Array): boolean {
  for (let at = 8; at < bytes.length; ) {
    const { value: size, next } = varint(bytes, at + 1)
    if (bytes[at] === DATA_SECTION) return true
    at = next + size
  }
  return false
}
const NAMELESS = /\(global \(;\d+;\) \(mut /
/**
 * Neither module has a stack of its own in memory, because everything stays in registers. So it cannot overflow, and
 * Workers cannot write into each other's. The compiler decides that, not the source, so every build is looked at. That works
 * only while the module still has its names: without them the stack pointer is one global among others.
 */
function checkStack(name: string, bytes: Uint8Array): void {
  const text = tools(["print", "-"], bytes).toString()
  if (NAMELESS.test(text)) throw new Error(`${name} does not say what its globals are, so a stack could be among them`)
  if (/global\.[gs]et \$__stack_pointer/.test(text)) throw new Error(`${name} uses a stack in memory`)
}
function check(name: string, bytes: Uint8Array): void {
  if (hasData(bytes)) throw new Error(`${name} has data of its own`)
  const text = tools(["print", "-"], bytes).toString()
  if (!text.includes("(module")) throw new Error(`${name} could not be printed`)
  if (/\b(try|catch|catch_all|try_table)\b/.test(text)) throw new Error(`${name} could catch what ends a Worker`)
}

/** Run cargo in one of the two workspaces. Answers where the results are. */
function cargo(directory: string, target: string, name: string, args: readonly string[] = []): string {
  const out = `${HERE}/target/${name}`
  const env = { ...process.env, PATH: `${TOOLCHAIN}:${process.env.PATH}`, CARGO_TARGET_DIR: out }
  const built = Bun.spawnSync(["cargo", "build", "--release", "--offline", "--target", target].concat(args), { cwd: directory, env })
  if (built.exitCode !== 0) throw new Error(built.stderr.toString())
  return `${out}/${target}/release`
}
const WASM = "wasm32-unknown-unknown"
async function save(out: string, build: string, name: string, bytes: Uint8Array): Promise<void> {
  check(`${build} ${name}`, bytes)
  await Bun.write(`${out}/${build}/${name}.wasm`, bytes)
}
async function plain(out: string, name: string, path: string): Promise<void> {
  // Names of functions help a test that failed. What a page loads has none.
  const bytes = await Bun.file(path).bytes()
  checkStack(name, bytes)
  await save(out, "plain", name, tools(["strip", "--all", "-"], bytes))
}
const SHARED_BRIDGE = "bridge-shared"
const OWN_MEMORY = /(\(import "program" "memory" \(memory \(;0;\) \d+)(\)\))/
/** The part beside a program for one with threads. It has no atomic access of its own, so only the kind of its memory is another one. */
function withShared(bridge: Uint8Array): Uint8Array {
  const text = tools(["print", "-"], bridge).toString()
  if (!OWN_MEMORY.test(text)) throw new Error("the bridge does not import the memory of its program")
  return tools(["parse", "-"], new TextEncoder().encode(text.replace(OWN_MEMORY, "$1 65536 shared$2")))
}
function pause(tool: string, from: string, to: string, options: readonly string[]): string {
  const done = Bun.spawnSync([tool, from, `${to}/kernel.wasm`, `${to}/sites.json`].concat(options))
  if (done.exitCode !== 0) throw new Error(done.stderr.toString())
  return done.stdout.toString().trim()
}
async function buildAll(out: string): Promise<void> {
  const made = cargo(HERE, WASM, "plain")
  const counting = cargo(HERE, WASM, "checked", ["-p", "waffle-lab-bridge", "--features", "checked"])
  const tool = `${cargo(`${HERE}/pauses`, "x86_64-unknown-linux-gnu", "pauses")}/waffle-lab-pauses`
  const file = (name: string): string => `waffle_lab_${name}.wasm`
  for (const name of ["kernel", "bridge"]) await plain(out, name, `${made}/${file(name)}`)
  await save(out, "plain", SHARED_BRIDGE, withShared(await Bun.file(`${out}/plain/bridge.wasm`).bytes()))
  for (const [build, options] of Object.entries(PAUSED)) {
    await mkdir(`${out}/${build}`, { recursive: true })
    console.log(build, pause(tool, `${made}/${file("kernel")}`, `${out}/${build}`, options))
    check(`${build} kernel`, await Bun.file(`${out}/${build}/kernel.wasm`).bytes())
    const bridge = await Bun.file(`${counting}/${file("bridge")}`).bytes()
    checkStack(`${build} bridge`, bridge)
    await save(out, build, "bridge", bridge)
    await save(out, build, SHARED_BRIDGE, withShared(bridge))
  }
}

async function sizes(path: string): Promise<string> {
  const bytes = await Bun.file(path).bytes()
  return `${bytes.length} bytes, gzip ${gzipSync(bytes, { level: 9 }).length}, brotli ${brotliCompressSync(bytes).length}`
}

if (import.meta.main) {
  const out = process.argv[2] ?? OUT
  await Bun.write(`${HERE}/kernel/src/layout.rs`, layoutSource())
  await buildAll(out)
  await Bun.write(`${out}/${LAYOUT}`, layoutSource())
  for (const name of MODULES) console.log(name, await sizes(`${out}/plain/${name}.wasm`))
}
