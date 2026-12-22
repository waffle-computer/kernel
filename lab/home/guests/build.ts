/** Build the test guest against Waffle's libc and add the loop checks. Usage: bun build.ts SYSROOT OUT.wasm */
import { loadWafflify } from "../../../packages/waffle/interrupt/wafflify-prepare.ts"
import { InterruptProfile } from "../../../packages/waffle/core/interrupt-profile.ts"

const [sysroot, out] = process.argv.slice(2)
const SDK = "/work/cache/wasi-sdk-35.0-x86_64-linux"
const raw = `${out}.raw`
const done = Bun.spawnSync([
  `${SDK}/bin/clang`, "--target=wasm32-wasip1", `--sysroot=${sysroot}`, "-O2", "-D_WASI_EMULATED_SIGNAL", `${import.meta.dir}/guest.c`,
  `${sysroot}/lib/wasm32-wasip1/waffle-process.o`, "-lwasi-emulated-signal", "-Wl,--max-memory=2147483648", "-Wl,-z,stack-size=1048576", "-Wl,--stack-first", "-o", raw,
])
if (done.exitCode !== 0) throw new Error(done.stderr.toString())
const prepare = await loadWafflify(new URL("../../../packages/waffle/dist/interrupt/wafflify-prepare.wasm", import.meta.url))
const { bytes } = await prepare(new Uint8Array(await Bun.file(raw).arrayBuffer()), InterruptProfile.Ordinary)
await Bun.write(out!, bytes)
await Bun.file(raw).delete()
console.log(out, bytes.length)
