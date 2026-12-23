/** Build a test guest with threads against Waffle's libc, and add the loop checks. Usage: bun build.ts SOURCE.c SYSROOT PREPARE.wasm OUT.wasm */
import { InterruptProfile } from "../../../../core/interrupt-profile.ts"
import { loadWafflify } from "../../../../interrupt/wafflify-prepare.ts"

const [source, sysroot, tool, out] = process.argv.slice(2) as [string, string, string, string]
const SDK = process.env.WASI_SDK_PATH ?? "/work/cache/wasi-sdk-35.0-x86_64-linux"
const TARGET = "wasm32-wasip1-threads"
const lib = `${sysroot}/lib/${TARGET}`
const raw = `${out}.raw`
const done = Bun.spawnSync([
  `${SDK}/bin/clang`,
  `--target=${TARGET}`,
  `--sysroot=${sysroot}`,
  "-pthread",
  "-O2",
  "-D_WASI_EMULATED_SIGNAL",
  "-D_WASI_EMULATED_PROCESS_CLOCKS",
  "-D_WAFFLE_CONTINUATION_FORK",
  source,
  `${lib}/waffle-process.o`,
  `${lib}/waffle-continuation-fork.o`,
  `${lib}/waffle-locks.o`,
  `${lib}/waffle-sockets.o`,
  "-lwasi-emulated-signal",
  "-lwasi-emulated-process-clocks",
  "--no-wasm-opt",
  "-Wl,--import-memory",
  "-Wl,--export-memory",
  "-Wl,--shared-memory",
  "-Wl,--max-memory=268435456",
  "-Wl,-z,stack-size=1048576",
  "-Wl,--stack-first",
  "-o",
  raw,
])
if (done.exitCode !== 0) throw new Error(done.stderr.toString())
const prepare = await loadWafflify(new URL(`file://${tool}`))
const { bytes } = await prepare(
  new Uint8Array(await Bun.file(raw).arrayBuffer()),
  InterruptProfile.Supervised,
)
await Bun.write(out, bytes)
await Bun.file(raw).delete()
console.log(out, bytes.length)
