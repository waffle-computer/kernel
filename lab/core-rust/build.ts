/** Build both modules with the pinned toolchain, and again with what only tests need. Usage: bun build.ts [OUT] */
import { mkdir } from "node:fs/promises"
import { brotliCompressSync, gzipSync } from "node:zlib"
import { FILES } from "./bytes/bytes.ts"
import { MODULES } from "./core.ts"
import { layoutSource } from "./layout.ts"

const HERE = import.meta.dir
const TOOLCHAIN = `${process.env.RUSTUP_HOME ?? "/work/cache/rustup"}/toolchains/nightly-2026-09-15-x86_64-unknown-linux-gnu/bin`
export const OUT = `${HERE}/out`
/** The names of the two builds, as directories below `OUT`. */
export const BUILDS = { plain: "plain", checked: "checked" } as const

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
/**
 * Neither module has a stack of its own in memory, because everything stays in registers. So it cannot overflow, and
 * Workers cannot write into each other's. The linker's map would say so too, but the code itself is the proof.
 */
function check(name: string, bytes: Uint8Array): void {
  if (hasData(bytes)) throw new Error(`${name} has data of its own`)
  const text = tools(["print", "-"], bytes).toString()
  if (!text.includes("(module")) throw new Error(`${name} could not be printed`)
  if (/global\.[gs]et \$?__stack_pointer/.test(text)) throw new Error(`${name} uses a stack in memory`)
}

async function buildOne(out: string, build: keyof typeof BUILDS): Promise<void> {
  const target = `${HERE}/target/${build}`
  const env = { ...process.env, PATH: `${TOOLCHAIN}:${process.env.PATH}`, CARGO_TARGET_DIR: target }
  const features = build === "checked" ? ["--features", MODULES.map((name) => `waffle-lab-${name}/checked`).join(",")] : []
  const built = Bun.spawnSync(["cargo", "build", "--release", "--offline"].concat(features), { cwd: HERE, env })
  if (built.exitCode !== 0) throw new Error(built.stderr.toString())
  await mkdir(`${out}/${build}`, { recursive: true })
  for (const name of MODULES) {
    const bytes = await Bun.file(`${target}/wasm32-unknown-unknown/release/waffle_lab_${name}.wasm`).bytes()
    check(`${build} ${name}`, bytes)
    // Names of functions help a test that failed. What a page loads has none.
    await Bun.write(`${out}/${build}/${name}.wasm`, build === "plain" ? tools(["strip", "--all", "-"], bytes) : bytes)
  }
}

async function sizes(path: string): Promise<string> {
  const bytes = await Bun.file(path).bytes()
  return `${bytes.length} bytes, gzip ${gzipSync(bytes, { level: 9 }).length}, brotli ${brotliCompressSync(bytes).length}`
}

if (import.meta.main) {
  const out = process.argv[2] ?? OUT
  await Bun.write(`${HERE}/kernel/src/layout.rs`, layoutSource())
  for (const name of FILES) await Bun.write(`${out}/bytes/${name}.wasm`, tools(["parse", `${HERE}/bytes/${name}.wat`]))
  for (const build of ["plain", "checked"] as const) {
    await buildOne(out, build)
    for (const name of MODULES) console.log(build, name, await sizes(`${out}/${build}/${name}.wasm`))
  }
}
