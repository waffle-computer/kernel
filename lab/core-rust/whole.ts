/**
 * The whole download of the lab's kernel with each version of the five calls: page, Workers and modules, minified, every
 * file compressed alone. And how much of the general code only these five calls use, which a version that did
 * everything itself would replace. Usage: bun whole.ts
 */
import { brotliCompressSync, gzipSync } from "node:zlib"
import ts from "../../node_modules/.bun/typescript@6.0.3/node_modules/typescript/lib/typescript.js"

const HERE = import.meta.dir
const COMBINED = `${HERE}/../combined`
type Text = ReadonlyMap<string, string>
const only = (names: string, imports: string): string => `${imports}
const versions = [${names}]
export const versionOf = (name) => versions.find((version) => version.name === name) ?? versions[0]`
/** What the lab's own tests in the page ask for. */
const TESTS = "export const Mishap = {}\nexport const stuckAt = () => 0\nexport const checkedOf = () => undefined"
const NO_RUST = { "core-rust/checked.ts": `${TESTS}\nexport const coreOf = () => undefined`, "core-rust/core.ts": 'export const buildOf = () => ""' }
const RUST = `${TESTS}\nimport { RustCore } from "./core.ts"\nexport const coreOf = (modules, worker) => new RustCore(modules, worker)`
const GENERAL = 'import { general } from "./five.ts"'
/** What each version replaces, by the end of the path. */
const KINDS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  general: { "core/version.ts": only("general", GENERAL), ...NO_RUST },
  ts: { "core/version.ts": only("fast, general", `${GENERAL}\nimport { fast } from "./fast.ts"`), ...NO_RUST },
  rust: { "core/version.ts": only("general", GENERAL), "core-rust/checked.ts": RUST },
}
const NO_STEPS = "export const arm = () => undefined\nexport const disarm = arm"

async function build(entry: string, stand: Readonly<Record<string, string>>, edited: Text): Promise<Uint8Array> {
  const built = await Bun.build({
    entrypoints: [entry], target: "browser", format: "esm", minify: true, define: { "process.env.LAB_FIVE": '""' },
    plugins: [{
      name: "stand-ins",
      setup(builder) {
        builder.onLoad({ filter: /\.ts$/ }, async ({ path }) => {
          const name = Object.keys(stand).find((end) => path.endsWith(end))
          if (name) return { contents: stand[name]!, loader: "ts" }
          if (path.endsWith("combined/core/checked.ts")) return { contents: NO_STEPS, loader: "ts" }
          return { contents: edited.get(path) ?? (await Bun.file(path).text()), loader: "ts" }
        })
      },
    }],
  })
  if (!built.success) throw new Error(built.logs.join("\n"))
  return new Uint8Array(await built.outputs[0]!.arrayBuffer())
}
type Sizes = readonly number[]
const measured = (bytes: Uint8Array): Sizes => [bytes.length, gzipSync(bytes, { level: 9 }).length, brotliCompressSync(bytes).length]
const sum = (all: readonly Sizes[]): Sizes => [0, 1, 2].map((i) => all.reduce((total, sizes) => total + sizes[i]!, 0))
const less = (a: Sizes, b: Sizes): Sizes => a.map((n, i) => n - b[i]!)
const show = (name: string, sizes: Sizes): void => console.log(name.padEnd(58), sizes.map((n) => n.toLocaleString("en-US").padStart(10)).join(""))

/** A piece of code that goes. `by` takes its place. Without it the code stays, but what it calls doesn't count as used. */
interface Cut { readonly node: ts.Node; readonly by?: string }
/** The methods and functions that nothing calls once `cut` is gone, found again and again until there are no more. */
function unreached(cut: (file: ts.SourceFile) => readonly Cut[]): { readonly edited: Text; readonly names: readonly string[] } {
  const roots = ["worker.ts", "page.ts", "disk-worker.ts"].map((name) => `${COMBINED}/${name}`)
  const options: ts.CompilerOptions = { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, allowImportingTsExtensions: true, noEmit: true, lib: ["lib.esnext.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"], types: [] }
  const service = ts.createLanguageService({
    getScriptFileNames: () => roots, getScriptVersion: () => "1", getCurrentDirectory: () => HERE, getCompilationSettings: () => options,
    getScriptSnapshot: (path) => (ts.sys.fileExists(path) ? ts.ScriptSnapshot.fromString(ts.sys.readFile(path)!) : undefined),
    getDefaultLibFileName: ts.getDefaultLibFilePath, fileExists: ts.sys.fileExists, readFile: ts.sys.readFile, readDirectory: ts.sys.readDirectory, directoryExists: ts.sys.directoryExists, getDirectories: ts.sys.getDirectories,
  })
  const program = service.getProgram()!
  const OWN = /lab\/combined\/(calls|files|copies|kernel\/kernel)\.ts$|lab\/files\/src\/shared\/[\w-]+\.ts$|lab\/combined\/core\/five\.ts$|lab\/abi\/(imports|wire)\.ts$/
  const files = program.getSourceFiles().filter(({ fileName }) => OWN.test(fileName))
  interface Piece extends Cut { readonly file: ts.SourceFile }
  const gone: Piece[] = files.flatMap((file) => cut(file).map((each) => ({ ...each, file })))
  const holds = (node: ts.Node, at: number): boolean => node.getStart() <= at && at < node.end
  const isGone = (path: string, at: number): boolean => gone.some(({ file, node }) => file.fileName === path && holds(node, at))
  const candidates: (Piece & { readonly name: ts.Node })[] = files.flatMap((file) => {
    const found: (Piece & { readonly name: ts.Node })[] = []
    const visit = (node: ts.Node): void => {
      const isPiece = ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node) || ts.isPropertyDeclaration(node) || ts.isGetAccessor(node)
      if (isPiece && node.name) found.push({ file, node, by: "", name: node.name })
      ts.forEachChild(node, visit)
    }
    visit(file)
    return found
  })
  const names: string[] = []
  /** Not what an interface says, no imports, and not the first prototype, which only lends its types. */
  const isUse = ({ isDefinition, isWriteAccess, fileName, textSpan }: ts.ReferencedSymbolEntry): boolean => {
    if (isDefinition || isWriteAccess || fileName.includes("/lab/home/")) return false
    if (fileName.endsWith("abi/calls.ts") || fileName.endsWith("files/src/store.ts")) return false
    return !/^\s*import\b/.test(lineAt(program, fileName, textSpan.start))
  }
  const usesOf = ({ file, name }: (typeof candidates)[number]): readonly ts.ReferencedSymbolEntry[] =>
    (service.findReferences(file.fileName, name.getStart()) ?? []).flatMap(({ references }) => references).filter(isUse)
  const pass = (): boolean => {
    const before = gone.length
    for (const piece of candidates) {
      const path = piece.file.fileName
      if (isGone(path, piece.name.getStart())) continue
      const uses = usesOf(piece)
      const isUsed = uses.some(({ fileName, textSpan }) => !isGone(fileName, textSpan.start) && !(fileName === path && holds(piece.node, textSpan.start)))
      // What nothing used before does not count as these calls' own.
      if (isUsed || uses.length === 0) continue
      gone.push(piece)
      names.push(`${path.split("/").at(-1)!}: ${piece.name.getText()}`)
    }
    return gone.length > before
  }
  while (pass());
  const edited = new Map<string, string>()
  for (const file of files) {
    const mine = gone.filter((piece) => piece.file === file && piece.by !== undefined)
    if (mine.length === 0) continue
    let { text } = file
    const outer = mine.filter(({ node }) => !mine.some((other) => other.node !== node && holds(other.node, node.getStart())))
    for (const { node, by } of outer.toSorted((a, b) => b.node.getStart() - a.node.getStart())) text = text.slice(0, node.getStart()) + by! + text.slice(node.end)
    edited.set(file.fileName, text)
  }
  return { edited, names }
}
function lineAt(program: ts.Program, path: string, at: number): string {
  const { text } = program.getSourceFile(path)!
  return text.slice(text.lastIndexOf("\n", at) + 1, text.indexOf("\n", at))
}
function every<T extends ts.Node>(file: ts.SourceFile, is: (node: ts.Node) => node is T, wanted: readonly string[]): readonly T[] {
  const found: T[] = []
  const visit = (node: ts.Node): void => {
    const name = (node as unknown as { name?: ts.Node }).name
    if (is(node) && name && wanted.includes(name.getText().replaceAll('"', ""))) found.push(node)
    ts.forEachChild(node, visit)
  }
  visit(file)
  return found
}
const PLAIN = ["runtime_proc.signal_mask", "wasi_snapshot_preview1.fd_close", "wasi_snapshot_preview1.path_filestat_get", "wasi_snapshot_preview1.path_open", "runtime_fs.path_filestat_ext", "runtime_fs.path_open_mode", "runtime_proc.fd_dup"]
/** The first way to answer the five calls, from before there were versions. Every version stands in its place. */
function firstWay(file: ts.SourceFile): readonly Cut[] {
  if (!file.fileName.endsWith("abi/imports.ts")) return []
  const entries = every(file, ts.isPropertyAssignment, PLAIN).map((node): Cut => ({ node, by: `${node.name.getText()}: undefined` }))
  if (entries.length !== PLAIN.length) throw new Error(`found ${entries.length} imports`)
  return entries
}
/** And the general code of the calls, as if a version also did what is rare, and `posix_spawn` used it for its file actions. */
function allOfIt(file: ts.SourceFile): readonly Cut[] {
  const bodies = file.fileName.endsWith("core/five.ts") ? every(file, ts.isFunctionDeclaration, ["generalCalls"]).map(({ body }): Cut => ({ node: body!, by: "{ return {} }" })) : []
  const actions = file.fileName.endsWith("combined/calls.ts") ? every(file, ts.isMethodDeclaration, ["act", "openAt"]).map((node): Cut => ({ node })) : []
  return firstWay(file).concat(bodies, actions)
}

console.log("".padEnd(58), ["raw", "gzip -9", "brotli"].map((name) => name.padStart(10)).join(""))
const modules = await Promise.all(["kernel", "bridge"].map(async (name) => measured(await Bun.file(`${HERE}/out/plain/${name}.wasm`).bytes())))
const none: Text = new Map()
const whole = async (kind: string, edited: Text): Promise<Sizes> => {
  const scripts = await Promise.all(["page", "worker", "disk-worker"].map(async (name) => measured(await build(`${COMBINED}/${name}.ts`, KINDS[kind]!, edited))))
  if (edited === none) ["page", "worker", "disk-worker"].forEach((name, i) => show(`  ${name}.js, ${kind}`, scripts[i]!))
  return sum(kind === "rust" ? scripts.concat(modules) : scripts)
}
const standing = new Map<string, Sizes>()
for (const kind of Object.keys(KINDS)) standing.set(kind, await whole(kind, none))
show("  kernel.wasm", modules[0]!)
show("  bridge.wasm", modules[1]!)
for (const [kind, sizes] of standing) show(`all files, ${kind}`, sizes)
for (const kind of ["ts", "rust"]) show(`${kind} adds`, less(standing.get(kind)!, standing.get("general")!))

for (const [title, cut] of [["the first way", firstWay], ["any general code for them", allOfIt]] as const) {
  const { edited, names } = unreached(cut)
  console.log(`\nWithout ${title}, and what only that uses: ${names.join(", ")}`)
  const sizes = new Map(await Promise.all(Object.keys(KINDS).map(async (kind) => [kind, await whole(kind, edited)] as const)))
  for (const [kind, each] of sizes) show(`all files, ${kind}`, each)
  for (const [kind, each] of sizes) show(`  ${kind}: less than before`, less(standing.get(kind)!, each))
}
