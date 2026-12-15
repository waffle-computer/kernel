import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, resolve } from "node:path"
import { wasiBuildConfiguration, wasiSysrootCommand } from "../program-build-tools.ts"
import { optimizeProgram, programCOptimizationFlags } from "../program-optimize.ts"
import { intrinsic, suspend } from "./guest.ts"

export const program = { Dash: "dash" } as const
export type Program = (typeof program)[keyof typeof program]

const repository = resolve(import.meta.dirname, "../..")
const recipe = { root: repository, waffle: resolve(repository, "packages/waffle") }
const dashUrl = "https://deb.debian.org/debian/pool/main/d/dash/dash_0.5.12.orig.tar.gz"
const dashDigest = "6a474ac46e8b0b32916c4c60df694c82058d3297d8b385b74508030ca4a8f28a"
const forkFlag = "-D_WAFFLE_CONTINUATION_FORK"

function forkObject() {
  const { processObject } = wasiBuildConfiguration(recipe)
  return resolve(dirname(processObject), "waffle-continuation-fork.o")
}

async function buildDash(work: string, output: string) {
  const cwd = resolve(work, "dash")
  mkdirSync(cwd)
  const response = await fetch(dashUrl)
  assert.ok(response.ok, `dash download failed: ${response.status}`)
  const archive = Buffer.from(await response.arrayBuffer())
  assert.equal(createHash("sha256").update(archive).digest("hex"), dashDigest)
  execFileSync("tar", ["-xz", "--strip-components=1"], { cwd, input: archive })
  const native = resolve(work, "native")
  cpSync(cwd, native, { recursive: true })
  execFileSync("./configure", [], { cwd: native, stdio: "inherit" })
  execFileSync("make", ["-j2"], { cwd: native, stdio: "inherit" })
  copyFileSync(resolve(native, "src/dash"), resolve(output, program.Dash))

  const config = wasiBuildConfiguration(recipe, { profile: true })
  const emulated = ["signal", "process-clocks", "getpid", "mman"]
  const flags = config.cFlags.concat(
    programCOptimizationFlags,
    forkFlag,
    emulated.map((lib) => `-D_WASI_EMULATED_${lib.toUpperCase().replace("-", "_")}`),
  )
  const env = {
    ...process.env,
    CC: `${config.linker} --target=${config.target} --sysroot=${config.sysroot}`,
    CFLAGS: flags.join(" "),
    LDFLAGS: config.cLinkFlags
      .concat(
        forkObject(),
        "-Wl,--export=__waffle_fork_arena",
        "-Wl,--max-memory=268435456",
        "-Wl,-z,stack-size=8388608",
        emulated.map((lib) => `-lwasi-emulated-${lib}`),
      )
      .join(" "),
  }
  execFileSync("./configure", [`--host=${config.target}`], { cwd, env, stdio: "inherit" })
  const make = (...args: string[]) => execFileSync("make", args, { cwd, stdio: "inherit" })
  make("-C", "src", "builtins.def", "CFLAGS=-O2")
  make("-C", "src", "builtins.h")
  // Dash always passes NULL for rusage. Use libc's waitpid and the host's existing waitid.
  make("-j2", `CFLAGS=${env.CFLAGS} -Dvfork=fork '-Dwait3(s,f,r)=waitpid(-1,s,f)'`)
  return resolve(cwd, "src/dash")
}

export async function buildInputs(output: string, name: Program) {
  mkdirSync(output, { recursive: true })
  const work = mkdtempSync(resolve(tmpdir(), "wafflify-differential-build-"))
  try {
    const [command, args] = wasiSysrootCommand(recipe)
    execFileSync(command, args, { stdio: "inherit" })
    const source = await buildDash(work, output)
    optimizeProgram({
      source,
      destination: resolve(output, `${name}.wasm`),
      verify(file) {
        const imports = WebAssembly.Module.imports(new WebAssembly.Module(readFileSync(file)))
        assert.ok(
          imports.some((entry) => entry.module === intrinsic && entry.name === suspend),
          `${name} did not link the continuation fork object`,
        )
      },
    })
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}
