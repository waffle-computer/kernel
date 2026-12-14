import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"

const repository = resolve(import.meta.dirname, "../..")
const sourceDirectory = "packages/bundle"
const bundlePath = "dist/bundle.js"

// Keep the build in the tracked fixture so an extracted archive must supply its own inputs.
// The installed source carries a license marker that the patched bundle does not.
const buildScript = `
import { mkdirSync, copyFileSync, readFileSync, writeFileSync } from "node:fs"
const patched = ".build/node_modules/sample-lib"
mkdirSync(patched, { recursive: true })
for (const file of ["package.json", "LICENSE"]) {
  copyFileSync("node_modules/sample-lib/" + file, patched + "/" + file)
}
const original = readFileSync("node_modules/sample-lib/index.js", "utf8")
writeFileSync(patched + "/index.js", original.slice(original.indexOf("export")))
const result = await Bun.build({
  entrypoints: ["index.ts"],
  outdir: "dist",
  naming: "bundle.js",
  banner: "// SPDX-License-Identifier: MIT",
  minify: true,
  metafile: true,
})
if (!result.success) throw new AggregateError(result.logs)
writeFileSync(".build/bundle-inputs.json", JSON.stringify(Object.keys(result.metafile.inputs)))
`

export function buildBundle(sourceRoot: string) {
  execFileSync("bun", ["--no-install", "build.ts"], { cwd: sourceRoot, timeout: 60_000 })
  return { [bundlePath]: readFileSync(resolve(sourceRoot, bundlePath)) }
}

function digest(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex")
}

function sourceLicenses(sourceRoot: string) {
  const licenses = [
    ["BSD-2-Clause", "packages/grep/licenses/LICENSE.freebsd-grep"],
    ["Zlib", "packages/tar/licenses/LICENSE.zlib"],
  ] as const
  const texts = licenses.map(([id, file]) => {
    const path = id + ".txt"
    const bytes = readFileSync(resolve(repository, file))
    writeFileSync(resolve(sourceRoot, path), bytes)
    return { path, spdx: [id], sha256: digest(bytes), sourceUrl: "https://example.invalid/" + path }
  })
  writeFileSync(resolve(sourceRoot, "source-licenses.json"), JSON.stringify({ texts }))
  return texts
}

function installDependencies(sourceRoot: string) {
  const lib = resolve(sourceRoot, "node_modules/sample-lib")
  const extra = resolve(sourceRoot, "node_modules/sample-extra")
  mkdirSync(resolve(lib, "nested"), { recursive: true })
  mkdirSync(extra, { recursive: true })
  for (const directory of [lib, extra]) {
    copyFileSync(resolve(repository, "packages/waffle/LICENSE"), resolve(directory, "LICENSE"))
  }
  writeFileSync(
    resolve(lib, "package.json"),
    JSON.stringify({
      name: "sample-lib",
      version: "1.0.0",
      license: "MIT",
      dependencies: { unused: "1.0.0" },
    }),
  )
  writeFileSync(resolve(lib, "nested/package.json"), "{}")
  writeFileSync(
    resolve(lib, "index.js"),
    "// SPDX-License-Identifier: BSD-2-Clause AND Zlib\nexport const value = 42\n",
  )
  writeFileSync(resolve(lib, "unused.js"), "// SPDX-License-Identifier: Apache-2.0\n")
  writeFileSync(
    resolve(extra, "package.json"),
    JSON.stringify({
      name: "sample-extra",
      version: "1.0.0",
      license: "BSD-3-Clause AND MIT",
      main: "index.js",
    }),
  )
  copyFileSync(
    resolve(repository, "tools/licenses/wasi-libc/fts-musl-fts-COPYING.txt"),
    resolve(extra, "LICENSE.BSD"),
  )
  writeFileSync(resolve(extra, "index.js"), "export const extra = 1\n")
}

export function npmBundleFixture(repoRoot: string) {
  const sourceRoot = resolve(repoRoot, sourceDirectory)
  const packedRoot = resolve(repoRoot, "packed")
  const manifest = { name: "@waffle-os/bundle", version: "0.0.0", license: "GPL-2.0-only" }
  mkdirSync(sourceRoot, { recursive: true })
  mkdirSync(resolve(packedRoot, "dist"), { recursive: true })
  copyFileSync(resolve(repository, "packages/git-wasi/LICENSE"), resolve(sourceRoot, "LICENSE"))
  copyFileSync(resolve(sourceRoot, "LICENSE"), resolve(packedRoot, "LICENSE"))
  writeFileSync(resolve(sourceRoot, "package.json"), JSON.stringify(manifest))
  writeFileSync(resolve(sourceRoot, "build.ts"), buildScript)
  writeFileSync(
    resolve(sourceRoot, "index.ts"),
    'export { value } from "./.build/node_modules/sample-lib/index.js"\nexport { extra } from "sample-extra"\n',
  )
  const texts = sourceLicenses(sourceRoot)

  installDependencies(sourceRoot)
  const bytes = buildBundle(sourceRoot)[bundlePath]
  writeFileSync(resolve(packedRoot, bundlePath), bytes)
  return {
    repoRoot,
    sourceDirectory,
    sourceRoot,
    packedRoot,
    manifest,
    texts,
    packageName: manifest.name,
    packageDirectory: "bundle",
    artifacts: [{ path: bundlePath, bytes: bytes.length, sha256: digest(bytes) }],
    inBaseClosure: false,
    allowCopyleftFamilies: new Set(["bundle"]),
  }
}
