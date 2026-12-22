/** Build a test guest against Waffle's libc and add the loop checks. Main runs it only with the receipt, OUT.wasm.json. Usage: bun build.ts SOURCE.c SYSROOT PREPARE.wasm OUT.wasm */
import { InterruptProfile } from "../../../packages/waffle/core/interrupt-profile.ts"
import { loadWafflify } from "../../../packages/waffle/interrupt/wafflify-prepare.ts"

const [source, sysroot, tool, out] = process.argv.slice(2) as [string, string, string, string]
const SDK = "/work/cache/wasi-sdk-35.0-x86_64-linux"
const raw = `${out}.raw`
const done = Bun.spawnSync([
  `${SDK}/bin/clang`, "--target=wasm32-wasip1", `--sysroot=${sysroot}`, "-O2", "-D_WASI_EMULATED_SIGNAL", "-D_WAFFLE_CONTINUATION_FORK", source,
  `${sysroot}/lib/wasm32-wasip1/waffle-process.o`, `${sysroot}/lib/wasm32-wasip1/waffle-continuation-fork.o`, "-lwasi-emulated-signal", "-Wl,--max-memory=2147483648", "-Wl,-z,stack-size=1048576", "-Wl,--stack-first", "-o", raw,
])
if (done.exitCode !== 0) throw new Error(done.stderr.toString())
const prepare = await loadWafflify(new URL(`file://${tool}`))
const { bytes, receipt } = await prepare(new Uint8Array(await Bun.file(raw).arrayBuffer()), InterruptProfile.Ordinary)
await Bun.write(out, bytes)
await Bun.write(`${out}.json`, JSON.stringify(receipt))
await Bun.file(raw).delete()
console.log(out, bytes.length)
