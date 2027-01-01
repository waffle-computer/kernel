// Repository producer only. The archive holds the Rust SDK for `installRustSdk`, laid out like this
// repository, so an installed SDK and a checkout run the same files.
import assert from "node:assert/strict"
import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import {
  programToolsDestination,
  programToolSources,
  rustSdkBundle,
  rustSdkSources,
} from "../../packages/waffle/tooling/program-tools-package.ts"
import { createDeterministicTarGz, type TarEntry } from "../tar-gz.ts"
import { root } from "./cache.ts"

const FILE_MODE = 0o644
const SDK = "tools/rust-sdk"
const VALIDATOR = "ajv"
const VALIDATOR_ENTRY = `${VALIDATOR}/dist/2020.js`
/** Folders whose every file the SDK reads. */
const WHOLE_FOLDERS = ["cargo-waffle", "libc-source", "ports"]
const BUILD_OUTPUT = "target"

/** Everything the SDK reads, relative to the repository root. */
export const rustSdkInputs: readonly string[] = programToolSources
  .map((file) => `tools/${file}`)
  .concat(rustSdkSources)

const scanner = new Bun.Transpiler({ loader: "ts" })

/** What the listed modules import: files of the repository, and the one bundled package. */
function importedFiles(repository: string, inputs: readonly string[]): string[] {
  const modules = inputs.filter((path) => path.endsWith(".ts"))
  return modules.flatMap((path) => {
    const imports = scanner.scanImports(readFileSync(join(repository, path), "utf8"))
    const names = imports.map((entry) => entry.path).filter((name) => !name.startsWith("node:"))
    const foreign = names.find((name) => !name.startsWith(".") && name !== VALIDATOR_ENTRY)
    assert.ok(!foreign, `${path} imports ${foreign}, which the packaged Rust SDK doesn't have`)
    return names
      .filter((name) => name.startsWith("."))
      .map((name) => relative(repository, resolve(repository, dirname(path), name)))
  })
}

function filesBelow(repository: string, folder: string): string[] {
  return readdirSync(join(repository, folder), { withFileTypes: true }).flatMap((entry) => {
    const path = `${folder}/${entry.name}`
    if (!entry.isDirectory()) return [path]
    return entry.name === BUILD_OUTPUT ? [] : filesBelow(repository, path)
  })
}

/** A new patch, port or import has to be on the list, or only a checkout would have it. */
export function unlistedInputs(repository: string, inputs = rustSdkInputs): string[] {
  const patches = readdirSync(join(repository, SDK))
    .filter((name) => name.endsWith(".patch"))
    .map((name) => `${SDK}/${name}`)
  const needed = importedFiles(repository, inputs).concat(
    patches,
    WHOLE_FOLDERS.flatMap((folder) => filesBelow(repository, `${SDK}/${folder}`)),
  )
  const listed = new Set(inputs)
  return Array.from(new Set(needed))
    .filter((path) => !listed.has(path))
    .toSorted()
}

const entry = (path: string, bytes: Uint8Array | string): TarEntry => ({
  path,
  bytes: Buffer.from(bytes),
  mode: FILE_MODE,
})

function licenseOf(directory: string): string {
  const name = readdirSync(directory).find((file) => /^licen[cs]e(?:\.\w+)?$/i.test(file))
  assert.ok(name, `${directory} has no license`)
  return readFileSync(join(directory, name), "utf8")
}

/** The validator in one file under its own name, so the SDK imports it as a checkout does. */
async function bundleValidator(repository: string): Promise<TarEntry[]> {
  const main = join(repository, "ajv-entry.ts")
  const result = await Bun.build({
    entrypoints: [main],
    files: { [main]: `export { Ajv2020 } from "${VALIDATOR_ENTRY}"` },
    root: repository,
    target: "bun",
    format: "esm",
    minify: true,
    metafile: true,
  })
  const [bundle] = result.outputs
  if (!result.success || !bundle || result.outputs.length !== 1 || !result.metafile)
    throw new AggregateError(result.logs, "Expected one self-contained validator")
  const directories = new Map<string, string>()
  for (const input of Object.keys(result.metafile.inputs)) {
    const path = resolve(input)
    const found = /^(.*\/node_modules\/((?:@[^/]+\/)?[^/]+))\//.exec(path)
    if (found) directories.set(found[2]!, found[1]!)
  }
  const directory = directories.get(VALIDATOR)
  assert.ok(directory, `${VALIDATOR} isn't in its own bundle`)
  const { version } = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"))
  const target = `node_modules/${VALIDATOR}`
  const licenses = Array.from(directories, ([name, path]) =>
    entry(`${target}/licenses/${name}.txt`, licenseOf(path)),
  )
  return licenses.concat(
    entry(`node_modules/${VALIDATOR_ENTRY}`, new Uint8Array(await bundle.arrayBuffer())),
    entry(
      `${target}/package.json`,
      JSON.stringify({ name: VALIDATOR, version, type: "module" }) + "\n",
    ),
  )
}

async function packRustSdk(repository: string): Promise<void> {
  const unlisted = unlistedInputs(repository)
  assert.deepEqual(unlisted, [], "Add these files to rustSdkSources in program-tools-package.ts")
  const files = rustSdkInputs.map((path) => entry(path, readFileSync(join(repository, path))))
  // Node reads the C library's installer as a module, as it does in the repository.
  files.push(entry("package.json", JSON.stringify({ private: true, type: "module" }) + "\n"))
  const archive = createDeterministicTarGz(files.concat(await bundleValidator(repository)))
  writeFileSync(
    join(repository, "packages/waffle", programToolsDestination, rustSdkBundle),
    archive,
  )
}

if (import.meta.main) await packRustSdk(root)
