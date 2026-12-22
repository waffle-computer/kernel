/** Compile main's C test programs with the C library that the lab's programs have, and add the loop checks. Usage: bun build.ts [NAME]... */
import { existsSync, mkdirSync } from "node:fs"
import { availableParallelism } from "node:os"
import { InterruptProfile } from "../../packages/waffle/core/interrupt-profile.ts"
import { loadWafflify } from "../../packages/waffle/interrupt/wafflify-prepare.ts"
import { type Fixture, fixtures } from "./fixtures.ts"
import { BUILT, LIBC_TEST, PREPARE, SDK, SYSROOT, THREADS_SYSROOT } from "./places.ts"

const THREADS = ["-pthread", "-Wl,--import-memory", "-Wl,--shared-memory"]
const wanted = process.argv.slice(2)
const all = fixtures().filter(({ name }) => wanted.length === 0 || wanted.includes(name))
const prepare = await loadWafflify(new URL(`file://${PREPARE}`))
mkdirSync(BUILT, { recursive: true })
const failed: { name: string; error: string }[] = []

async function build({ name, source, support, threads, flags, objects }: Fixture): Promise<void> {
  const target = threads ? "wasm32-wasip1-threads" : "wasm32-wasip1"
  const sysroot = threads ? THREADS_SYSROOT : SYSROOT
  const raw = `${BUILT}/${name}.raw`
  const child = Bun.spawn(
    [`${SDK}/bin/clang`, `--target=${target}`, `--sysroot=${sysroot}`, "--no-wasm-opt", "-O2", `-I${LIBC_TEST}/src/common`, "-Wl,--max-memory=268435456", source].concat(
      support,
      threads ? THREADS : [],
      objects.map((object) => `${sysroot}/lib/${target}/${object}`).filter((object) => existsSync(object)),
      flags,
      ["-o", raw],
    ),
    { stderr: "pipe" },
  )
  const errors = await new Response(child.stderr).text()
  if ((await child.exited) !== 0) {
    failed.push({ name, error: errors.split("\n").filter((line) => /error|undefined/.test(line)).slice(0, 2).join(" ").slice(0, 300) })
    return
  }
  try {
    const { bytes, receipt } = await prepare(new Uint8Array(await Bun.file(raw).arrayBuffer()), threads ? InterruptProfile.Supervised : InterruptProfile.Ordinary)
    await Bun.write(`${BUILT}/${name}.wasm`, bytes)
    await Bun.write(`${BUILT}/${name}.json`, JSON.stringify(receipt))
  } catch (error) {
    failed.push({ name, error: `prepare: ${String(error).slice(0, 250)}` })
  }
  await Bun.file(raw).delete()
}
const queue = all.values()
await Promise.all(Array.from({ length: Math.min(8, availableParallelism()) }, async () => {
  for (const fixture of queue) await build(fixture)
}))
await Bun.write(`${BUILT}/failed.json`, JSON.stringify(failed, null, 1))
console.log(`${all.length - failed.length} of ${all.length} built in ${BUILT}`)
for (const { name, error } of failed) console.log(name, error)
