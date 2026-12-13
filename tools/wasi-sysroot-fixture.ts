import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { createDeterministicTarGz, type TarEntry } from "./tar-gz.ts"
import {
  DEFAULT_WASI_TARGET,
  wasiCxxSysrootOutputs,
  wasiSysrootOutputs,
  type WasiTarget,
} from "./wasi-libc-install.ts"

const pinText = readFileSync(
  resolve(import.meta.dirname, "../packages/waffle/scripts/wasi-libc.json"),
  "utf8",
)

function entry(path: string, contents = path): TarEntry {
  return { path: `sysroot/${path}`, bytes: Buffer.from(contents), mode: 0o644 }
}

function entries(outputs: readonly string[], manifest: string) {
  return outputs.map((path) => entry(path)).concat(entry(manifest, outputs.join("\n") + "\n"))
}

export function makeFakeSysrootTarGz(target: WasiTarget = DEFAULT_WASI_TARGET): Buffer {
  return createDeterministicTarGz(
    entries(wasiSysrootOutputs(target), `share/${target}/sysroot-outputs.txt`),
  )
}

/** Supply the real installer with two small archives and matching local pins. */
export function fixtureArchives(
  waffle: string,
  target: WasiTarget,
  change?: (files: TarEntry[]) => void,
) {
  const files = entries(wasiCxxSysrootOutputs(target), `share/${target}/cxx-sysroot-outputs.txt`)
  change?.(files)
  type Assets = Record<WasiTarget, { asset: string; sha256: string }>
  const pin: { sysroots: Assets; cxxSysroots: Assets } = JSON.parse(pinText)
  const scripts = join(waffle, "scripts")
  mkdirSync(scripts, { recursive: true })
  function writeArchive(asset: { asset: string; sha256: string }, bytes: Buffer) {
    asset.sha256 = createHash("sha256").update(bytes).digest("hex")
    const path = join(waffle, asset.asset)
    writeFileSync(path, bytes)
    return path
  }
  const env = {
    WAFFLE_WASI_LIBC_ARCHIVE: writeArchive(pin.sysroots[target], makeFakeSysrootTarGz(target)),
    WAFFLE_WASI_CXX_ARCHIVE: writeArchive(pin.cxxSysroots[target], createDeterministicTarGz(files)),
  }
  writeFileSync(join(scripts, "wasi-libc.json"), JSON.stringify(pin))
  return env
}
