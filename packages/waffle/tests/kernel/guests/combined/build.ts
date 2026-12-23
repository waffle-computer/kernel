/** Build a test guest against Waffle's libc and add the loop checks. Main runs it only with the receipt, OUT.wasm.json. Usage: bun build.ts SOURCE.c SYSROOT PREPARE.wasm OUT.wasm [OBJECT OF THE C LIBRARY...]. With `-` as the third it adds none. */
import { InterruptProfile } from "../../../../core/interrupt-profile.ts"
import { loadWafflify } from "../../../../interrupt/wafflify-prepare.ts"

const [source, sysroot, tool, out, ...objects] = process.argv.slice(2) as [
  string,
  string,
  string,
  string,
  ...string[],
]
const SDK = "/work/cache/wasi-sdk-35.0-x86_64-linux"
const raw = `${out}.raw`
const done = Bun.spawnSync([
  `${SDK}/bin/clang`,
  "--target=wasm32-wasip1",
  `--sysroot=${sysroot}`,
  "-O2",
  "-D_WASI_EMULATED_SIGNAL",
  "-D_WAFFLE_CONTINUATION_FORK",
  source,
  ...["waffle-process.o", "waffle-continuation-fork.o"]
    .concat(objects)
    .map((name) => `${sysroot}/lib/wasm32-wasip1/${name}`),
  "-lwasi-emulated-signal",
  "-Wl,--max-memory=2147483648",
  "-Wl,-z,stack-size=1048576",
  "-Wl,--stack-first",
  "-o",
  raw,
])
if (done.exitCode !== 0) throw new Error(done.stderr.toString())
const made = new Uint8Array(await Bun.file(raw).arrayBuffer())
const { bytes, receipt } =
  tool === "-"
    ? { bytes: made }
    : await (
        await loadWafflify(new URL(`file://${tool}`))
      )(made, InterruptProfile.Ordinary)
await Bun.write(out, bytes)
if (receipt) await Bun.write(`${out}.json`, JSON.stringify(receipt))
await Bun.file(raw).delete()
console.log(out, bytes.length)
