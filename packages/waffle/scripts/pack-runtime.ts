import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"
import ts from "typescript-api"
import { CHECKED_OPERANDS } from "./packed-source/checked-operands.ts"
import { count, rewritePackage, type RewriteReport } from "./packed-source/rewrite.ts"
import { NAME_TABLE } from "./stack-names.ts"

const packageRoot = resolve(import.meta.dirname, "..")
const buildDirectory = join(packageRoot, ".build")
const compiler = join(packageRoot, "node_modules/typescript/bin/tsc")
const CHECK_CONFIG = "tsconfig.json"
/** Prepared archives carry both wasm files, so preparing one never compiles anything. */
const PREBUILT = { WAFFLE_NETWORK_PREBUILT: "1", WAFFLE_WAFFLIFY_PREBUILT: "1" }

function run(command: string, args: readonly string[], cwd: string, env = process.env): void {
  execFileSync(command, args, { cwd, env, stdio: ["ignore", "ignore", "inherit"] })
}

function compilerOptions(): ts.CompilerOptions {
  const path = join(packageRoot, "tsconfig.json")
  const { config, error } = ts.readConfigFile(path, ts.sys.readFile)
  assert.ok(!error, "The package tsconfig does not parse")
  const { options, errors } = ts.convertCompilerOptionsFromJson(
    config.compilerOptions,
    packageRoot,
    path,
  )
  assert.equal(errors.length, 0, "The package tsconfig has invalid options")
  return options
}

/** Rewritten source must type-check exactly as Git source does: with no errors at all. */
function checkTypes(stage: string): void {
  const config = join(stage, CHECK_CONFIG)
  writeFileSync(
    config,
    JSON.stringify({
      extends: join(packageRoot, "tsconfig.json"),
      include: ["**/*.ts"],
      exclude: ["dist", "tooling"],
    }),
  )
  try {
    execFileSync(process.execPath, [compiler, "-p", config], { stdio: ["ignore", 2, 2] })
  } finally {
    rmSync(config)
  }
}

/**
 * Turns an extracted package into the one that is published: rewrites its TypeScript, checks the
 * result and builds the Node output from it with the package's own prepare script. Any problem
 * throws, so a package is never packed with its source half rewritten.
 */
export function rewriteStage(stage: string): RewriteReport {
  assert.ok(
    stage.startsWith(buildDirectory),
    "The stage must be able to resolve the package's types",
  )
  rmSync(join(stage, "dist"), { recursive: true, force: true })
  const report = rewritePackage(stage, compilerOptions(), CHECKED_OPERANDS)
  writeFileSync(join(stage, NAME_TABLE), `${JSON.stringify(report.nameTable)}\n`)
  checkTypes(stage)
  run(process.execPath, ["prepare.ts"], stage, { ...process.env, ...PREBUILT })
  return report
}

/** Extracts what a prepared checkout would publish and rewrites it. The caller owns `scratch`. */
export function stageRuntime(scratch: string): { stage: string; report: RewriteReport } {
  const intermediate = join(scratch, "prepared.tgz")
  run("bun", ["pm", "pack", "--ignore-scripts", "--filename", intermediate], packageRoot)
  run("tar", ["-xzf", intermediate, "-C", scratch], packageRoot)
  const stage = join(scratch, "package")
  return { stage, report: rewriteStage(stage) }
}

/** A directory below the package, where the stage finds the compiler's types. */
export function createStageScratch(): string {
  mkdirSync(buildDirectory, { recursive: true })
  return mkdtempSync(join(buildDirectory, "stage-"))
}

const tally = (totals: Readonly<Record<string, number>>): string[] =>
  Object.entries(totals).map(([reason, total]) => `    ${total}: ${reason}`)

/** What the rewrite did, and how many places it left alone for each reason. */
function describe({ tables, constants, initializers, names }: RewriteReport): string {
  const leftTables = Object.entries(tables.left).map(
    ([reason, all]) => [reason, all.length] as const,
  )
  return [`constant tables: ${tables.proven} proven unable to change`]
    .concat(
      tally(Object.fromEntries(leftTables)),
      `constant uses: ${constants.written} written as values, ${constants.left.length} left`,
      tally(count(constants.left.map(({ reason }) => reason))),
      `freeze calls: ${initializers.marked} marked removable`,
      tally(initializers.left),
      `private names: ${names.shortened} shortened`,
      tally(names.left),
    )
    .join("\n")
}

/** Packs the working tree the way a release does, apart from the commit a release records. */
export function packRuntime(destination: string): void {
  run(process.execPath, ["prepare.ts"], packageRoot)
  mkdirSync(destination, { recursive: true })
  const scratch = createStageScratch()
  try {
    const { stage, report } = stageRuntime(scratch)
    run("bun", ["pm", "pack", "--ignore-scripts", "--destination", resolve(destination)], stage)
    console.log(describe(report))
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { destination: { type: "string" } } })
  assert.ok(values.destination, "Usage: bun scripts/pack-runtime.ts --destination DIR")
  packRuntime(values.destination)
}
