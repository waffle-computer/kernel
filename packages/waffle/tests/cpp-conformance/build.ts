import assert from "node:assert/strict"
import { copyFileSync, mkdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { releaseDownload, saveReleaseResponse } from "../../../../tools/ci-release-download.ts"
import { Program, exceptionFixtures, targets } from "./programs.js"
import type { WasiTarget } from "../../../../tools/wasi-libc-install.ts"
import { developmentSysroot, pinnedFixtureSysroot } from "../../scripts/fixture-sysroot.ts"
import { run, withPackedToolchain } from "../../tooling/libc/packed-toolchain.ts"
import upstream from "./upstream.json"
import { verifyFixtures } from "./verify.js"

const yaml = "yaml"

async function unpackYaml(directory: string, signal: AbortSignal) {
  const archive = join(directory, "yaml.tar.gz")
  const response = await releaseDownload(upstream.url, {
    expectedSha256: upstream.sha256,
    localCache: resolve(import.meta.dir, "../../../../.build/releases"),
    signal: AbortSignal.any([signal, AbortSignal.timeout(180_000)]),
  })
  assert(response.ok, `yaml-cpp download failed: HTTP ${response.status}`)
  await saveReleaseResponse(archive, response)
  mkdirSync(join(directory, yaml))
  await run(["tar", "-xzf", archive, "--strip-components=1", "-C", yaml], directory)
}

async function compile(
  directory: string,
  configure: readonly string[],
  target: WasiTarget,
  output: string,
) {
  mkdirSync(output, { recursive: true })
  const build = async (
    source: string,
    variant: string,
    options: readonly string[],
    goals: readonly string[] = [],
  ) => {
    const path = join(directory, target, variant)
    await run(configure.concat("-S", source, "-B", path, options), directory)
    await run(["cmake", "--build", path, "--parallel", "4"].concat(goals), directory)
    return path
  }
  const eh = await build(import.meta.dir, "eh", [])
  const noeh = await build(import.meta.dir, "noeh", ["-DWAFFLE_EXCEPTIONS=OFF"])
  const upstreamBuild = await build(
    yaml,
    yaml,
    [
      "-DCMAKE_BUILD_TYPE=MinSizeRel",
      "-DYAML_CPP_BUILD_TOOLS=ON",
      "-DYAML_CPP_BUILD_TESTS=OFF",
      "-DYAML_CPP_BUILD_CONTRIB=OFF",
    ],
    ["--target", "yaml-cpp-parse"],
  )
  for (const file of exceptionFixtures(target)) copyFileSync(join(eh, file), join(output, file))
  for (const file of ["noeh.map", Program.NoExceptions])
    copyFileSync(join(noeh, file), join(output, file))
  copyFileSync(join(upstreamBuild, "util", Program.Parse), join(output, Program.Parse))
}

function checkMap(output: string, target: WasiTarget) {
  const map = readFileSync(join(output, "noeh.map"), "utf8")
  for (const library of ["libc++.a", "libc++abi.a"])
    assert(map.includes(`/lib/${target}/noeh/${library}`), `missing noeh/${library}`)
  assert.doesNotMatch(map, /libunwind\.a|\/eh\/libc\+\+/)
}

export function buildFixtures() {
  return withPackedToolchain(async (directory, flags, signal) => {
    const cache = process.env.WAFFLE_DEV_SYSROOT ? undefined : process.env.CPP_FIXTURE_CACHE
    const reuse = cache !== undefined && process.env.CPP_FIXTURE_CACHE_HIT === "true"
    if (!reuse) await unpackYaml(directory, signal)
    const fixtures = new Map<string, Uint8Array<ArrayBuffer>>()
    for (const target of targets) {
      const output = join(cache ?? join(directory, "linked"), target)
      if (!reuse) {
        const sysroot =
          developmentSysroot(target, true) ?? (await pinnedFixtureSysroot(target, signal, true))
        const configure = flags.concat(
          `-DWAFFLE_TARGET=${target}`,
          `-DWAFFLE_SYSROOT=${sysroot.path}`,
          "-DCMAKE_CXX_STANDARD=20",
          "-DCMAKE_CXX_STANDARD_REQUIRED=ON",
        )
        await compile(directory, configure, target, output)
      }
      checkMap(output, target)
      await verifyFixtures(directory, output, target, fixtures)
    }
    return fixtures
  })
}
