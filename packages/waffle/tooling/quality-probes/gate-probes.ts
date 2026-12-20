// Lint, type-check, format, unused-code and duplicate-code gates must fail on fresh synthetic
// sources that break them.
import { rm, writeFile } from "node:fs/promises"
import { join, relative } from "node:path"
import { CommandCleanupError } from "../../scripts/owned-command.ts"
import { mustFail, repository, root, runGate, runParallelProbes } from "./harness.ts"
import { RESTRICTED_PROPERTY_CALLS, type ProbeWorkspace } from "./workspace.ts"

function cloneSource(name: string, salt: number): string {
  const steps = Array.from({ length: 14 }, (_, index) => {
    const shift = index + 1 + salt
    return `  ${name}Value = Math.imul(${name}Value ^ (${name}Value >>> ${shift}), ${31 + index + salt});`
  }).join("\n")
  return `export function ${name}(input: number): number {\n  let ${name}Value = input;\n${steps}\n  return ${name}Value;\n}\n`
}

function structuralCloneSource(name: string, salt: number): string {
  const steps = Array.from({ length: 14 }, (_, index) => {
    const factor = 17 + index * 2 + salt
    return `  ${name}Acc = ((${name}Acc + ${factor}) | 0) ^ ((${name}Acc << ${((index + salt) % 5) + 1}) | 0);`
  }).join("\n")
  return `export function ${name}(seed: number): number {\n  let ${name}Acc = seed | 0;\n${steps}\n  return ${name}Acc >>> 0;\n}\n`
}

interface BatchCheck {
  readonly label: string
  readonly match: (output: string) => boolean
  readonly expected: string
}

function hasDiagnosticBlock(output: string, file: string, rule: string): boolean {
  const blocks = output.split(/\n\s*\n/)
  return blocks.some((block) => block.includes(file) && block.includes(rule))
}

function hasDiagnosticLine(output: string, file: string, evidence: string): boolean {
  const lines = output.split("\n")
  return lines.some((line) => line.includes(file) && line.includes(evidence))
}

function assertBatchFailed(
  gate: string,
  result: { exit: number; output: string },
  checks: readonly BatchCheck[],
): void {
  if (result.exit === 0) {
    throw new Error(`${gate}: expected a failing gate\n${result.output}`)
  }
  for (const check of checks) {
    if (!check.match(result.output)) {
      throw new Error(
        `${check.label}: expected a failing gate mentioning ${check.expected}\n${result.output}`,
      )
    }
    console.log(`PASS quality probe: ${check.label}`)
  }
}

async function seedRestrictedGroup(
  seeds: readonly string[],
  baseDir: string,
  label: string,
): Promise<BatchCheck[]> {
  const checks: BatchCheck[] = []
  for (let index = 0; index < RESTRICTED_PROPERTY_CALLS.length; index += 1) {
    const call = RESTRICTED_PROPERTY_CALLS[index]!
    const seed = seeds[index]!
    await writeFile(seed, `export const qualityProbe = ${call};\n`)
    const rel = relative(baseDir, seed)
    checks.push({
      label: `${label} ${call}`,
      expected: `${rel} with no-restricted-properties`,
      match: (output) => hasDiagnosticBlock(output, rel, "no-restricted-properties"),
    })
  }
  return checks
}

async function removeFiles(paths: readonly string[]): Promise<void> {
  for (const path of paths) await rm(path, { force: true })
}

async function withProbeFiles(paths: readonly string[], run: () => Promise<void>): Promise<void> {
  let cleanupFailed = false
  try {
    await run()
  } catch (error) {
    if (error instanceof CommandCleanupError) cleanupFailed = true
    throw error
  } finally {
    if (!cleanupFailed) await removeFiles(paths)
  }
}

async function lintAndSiteProbes(workspace: ProbeWorkspace): Promise<void> {
  const { directory, site, shippedSeeds } = workspace
  const probeVar = join(directory, "probe-var.ts")
  const probeGlobal = join(directory, "probe-global.ts")
  const relayRoot = join(repository, "packages", "waffle-relay")
  await writeFile(probeVar, "var qualityProbe = 1;\nconsole.log(qualityProbe);\n")
  await writeFile(probeGlobal, "console.log(name);\n")
  await writeFile(site, "export const qualityProbe: number = 'not a number';\n")
  const runtimeChecks = await seedRestrictedGroup(shippedSeeds.runtime, root, "runtime")
  const hostfsChecks = await seedRestrictedGroup(shippedSeeds.hostfs, root, "host directory")
  const relayChecks = await seedRestrictedGroup(shippedSeeds.relay, relayRoot, "relay")
  const baseChecks: BatchCheck[] = [
    {
      label: "lint",
      expected: `${relative(root, probeVar)} with no-var`,
      match: (output) => hasDiagnosticBlock(output, relative(root, probeVar), "no-var"),
    },
    {
      label: "accidental browser-global name",
      expected: `${relative(root, probeGlobal)} with no-restricted-globals`,
      match: (output) =>
        hasDiagnosticBlock(output, relative(root, probeGlobal), "no-restricted-globals"),
    },
  ]
  const waffleChecks = baseChecks.concat(runtimeChecks, hostfsChecks)
  const files = [probeVar, probeGlobal, site].concat(
    shippedSeeds.runtime,
    shippedSeeds.hostfs,
    shippedSeeds.relay,
  )
  await withProbeFiles(files, async () => {
    const [waffleLint, relayLint, siteCheck] = await runParallelProbes([
      (signal) => runGate(["lint"], {}, signal),
      (signal) => runGate(["--cwd", "../waffle-relay", "lint"], {}, signal),
      (signal) => runGate(["--cwd", "../../site", "typecheck"], {}, signal),
    ])
    assertBatchFailed("lint", waffleLint, waffleChecks)
    assertBatchFailed("relay lint", relayLint, relayChecks)
    assertBatchFailed("site typecheck", siteCheck, [
      {
        label: "separate site package type check",
        expected: "2322",
        match: (output) => output.includes("2322"),
      },
    ])
  })
}

async function typeSourceFormatProbes(workspace: ProbeWorkspace): Promise<void> {
  const { probe, javascript } = workspace
  await writeFile(probe, "export const qualityProbe:number='not a number'\n")
  await writeFile(
    javascript,
    "// @ts-check\n/** @type {number} */\nconst qualityProbe = 'not a number';\nconsole.log(qualityProbe);\n",
  )
  const probeRel = relative(root, probe)
  const jsRel = relative(root, javascript)
  await withProbeFiles([probe, javascript], async () => {
    const [toolingCheck, sourceCheck, formatCheck] = await runParallelProbes([
      (signal) => runGate(["check:tooling"], {}, signal),
      (signal) => runGate(["check:source"], {}, signal),
      (signal) => runGate(["format:check"], {}, signal),
    ])
    assertBatchFailed("check:tooling", toolingCheck, [
      {
        label: "strict tooling type check",
        expected: `${probeRel} TS2322`,
        match: (output) => hasDiagnosticLine(output, probeRel, "TS2322"),
      },
      {
        label: "authored JavaScript type check",
        expected: `${jsRel} TS2322`,
        match: (output) => hasDiagnosticLine(output, jsRel, "TS2322"),
      },
    ])
    assertBatchFailed("check:source", sourceCheck, [
      {
        label: "handwritten JavaScript",
        expected: "Handwritten JavaScript",
        match: (output) => output.includes("Handwritten JavaScript"),
      },
    ])
    assertBatchFailed("format:check", formatCheck, [
      {
        label: "formatter",
        expected: probeRel,
        match: (output) => output.includes(probeRel),
      },
    ])
  })
}

async function unusedProbes(workspace: ProbeWorkspace): Promise<void> {
  const { probe, orphanWorker, entry } = workspace
  await writeFile(probe, "export const qualityProbe = 1;\n")
  await writeFile(orphanWorker, "export {};\n")
  await writeFile(entry, "export const unusedEntryExport = 1;\n")
  const probeRel = relative(root, probe)
  const workerRel = relative(root, orphanWorker)
  await withProbeFiles([probe, orphanWorker, entry], async () => {
    const result = await runGate(["unused"])
    assertBatchFailed("unused", result, [
      {
        label: "unused file",
        expected: probeRel,
        match: (output) => output.includes(probeRel),
      },
      {
        label: "orphaned worker fixture",
        expected: workerRel,
        match: (output) => output.includes(workerRel),
      },
      {
        label: "unused export in a real test entry",
        expected: "unusedEntryExport",
        match: (output) => output.includes("unusedEntryExport"),
      },
    ])
  })
}

async function duplicateProbes(workspace: ProbeWorkspace): Promise<void> {
  const { directory, probe } = workspace
  const exactCopy = join(directory, "exact-copy.ts")
  const structA = join(directory, "struct-a.ts")
  const structB = join(directory, "struct-b.ts")
  await writeFile(probe, cloneSource("qualityOriginal", 0))
  await writeFile(exactCopy, cloneSource("qualityOriginal", 0))
  await writeFile(structA, structuralCloneSource("qualityStruct", 0))
  await writeFile(structB, structuralCloneSource("qualityStructRenamed", 3))
  const exactRel = relative(root, exactCopy)
  const structRel = relative(root, structB)
  await withProbeFiles([probe, exactCopy, structA, structB], async () => {
    const [dupesResult] = await runParallelProbes([
      (signal) => runGate(["duplicates"], {}, signal),
      (signal) =>
        mustFail(
          "rejected duplicate scope override",
          ["duplicates", "--pattern", "**/*.quality-never"],
          "rejected argument",
          {},
          signal,
        ),
    ])
    assertBatchFailed("duplicates", dupesResult, [
      {
        label: "new exact clone",
        expected: `${exactRel} with has no baseline entry`,
        match: (output) => output.includes("has no baseline entry") && output.includes(exactRel),
      },
      {
        label: "new structural clone",
        expected: `${structRel} with has no baseline entry`,
        match: (output) => output.includes("has no baseline entry") && output.includes(structRel),
      },
    ])
  })
}

export async function gateProbes(workspace: ProbeWorkspace): Promise<void> {
  await lintAndSiteProbes(workspace)
  await typeSourceFormatProbes(workspace)
  await unusedProbes(workspace)
  await duplicateProbes(workspace)
}
