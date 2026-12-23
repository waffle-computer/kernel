// The disposable paths one probe run owns, created fresh and removed even when a gate fails or
// times out.
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { basename, join, relative } from "node:path"
import { realMap, repository, root } from "./harness.ts"

export const RESTRICTED_PROPERTY_CALLS = [
  "(stream: ReadableStream) => stream.getReader().releaseLock()",
  "(word: Int32Array) => Atomics.wait(word, 0, 0)",
  "(word: Int32Array) => globalThis.Atomics.wait(word, 0, 0)",
] as const

export interface ProbeWorkspace {
  /** The probe run's own directory under `tooling/`, inside the linted and type-checked tree. */
  readonly directory: string
  readonly probe: string
  /** A real test entry, so unused-export checks treat it as one. */
  readonly entry: string
  readonly javascript: string
  readonly site: string
  readonly orphanWorker: string
  /** A filesystem-kernel file: ownership probes need production paths. */
  readonly kernelSeed: string
  /** Shipped sources where lint must reject restricted properties under each override. */
  readonly shippedSeeds: {
    readonly runtime: readonly string[]
    readonly relay: readonly string[]
  }
  /** A nested browser directory whose `runtime.ts` must not escape checks for the root one. */
  readonly nestedSeed: string
  readonly ownersMap: string
  /** A seeded transport directory for the operation-set probes. */
  readonly transportSeed: string
  readonly testingCaller: string
  readonly probeManifest: string
}

function numberedSeeds(directory: string, name: string): readonly string[] {
  return RESTRICTED_PROPERTY_CALLS.map((_, index) => join(directory, `${name}-${index}.ts`))
}

export async function createProbeWorkspace(): Promise<ProbeWorkspace> {
  const directory = await mkdtemp(join(root, "tooling", "quality-probe-"))
  const name = basename(directory)
  const entry = join(root, "tests", `${name}.test.ts`)
  return {
    directory,
    probe: join(directory, "probe.ts"),
    entry,
    javascript: entry.replace(/\.ts$/, ".js"),
    site: join(repository, "site", "scripts", `${name}.ts`),
    orphanWorker: join(root, "tests", "fixtures", `${name}-worker.ts`),
    kernelSeed: join(root, "vfs", "worker", `${name}.ts`),
    shippedSeeds: {
      runtime: numberedSeeds(join(root, "browser"), name),
      relay: numberedSeeds(join(repository, "packages", "waffle-relay", "src"), name),
    },
    nestedSeed: join(root, "browser", name),
    ownersMap: join(directory, "owners.md"),
    transportSeed: join(root, "vfs", `${name}-transport`),
    testingCaller: join(root, "testing", `${name}-caller.ts`),
    probeManifest: join(directory, "package.json"),
  }
}

export async function removeProbeWorkspace(workspace: ProbeWorkspace): Promise<void> {
  await rm(workspace.transportSeed, { recursive: true, force: true })
  await rm(workspace.testingCaller, { force: true })
  await rm(workspace.kernelSeed, { force: true })
  for (const seeds of Object.values(workspace.shippedSeeds)) {
    for (const seed of seeds) await rm(seed, { force: true })
  }
  await rm(workspace.nestedSeed, { recursive: true, force: true })
  await rm(workspace.directory, { recursive: true, force: true })
  await rm(workspace.entry, { force: true })
  await rm(workspace.javascript, { force: true })
  await rm(workspace.site, { force: true })
  await rm(workspace.orphanWorker, { force: true })
}

/** The planned change seeded rows name. Every map with seeded rows defines it. */
export const PROBE_CHANGE = "quality-probe-change"

/** Adds rows to the table under each heading, with the change they may name. */
function addRows(lines: string[], rows: Readonly<Record<string, string>>): void {
  const all = { ...rows, Changes: `| \`${PROBE_CHANGE}\` | Only in this seeded map. |` }
  for (const [heading, row] of Object.entries(all)) {
    const section = lines.indexOf(`## ${heading}`)
    const separator = lines.findIndex(
      (line, index) => index > section && /^\|[\s:|-]+\|$/.test(line),
    )
    lines.splice(separator + 1, 0, row)
  }
}

/** Copies the owners map with rows added to the table under each heading. */
export async function seededMap(
  workspace: ProbeWorkspace,
  rows: Readonly<Record<string, string>>,
): Promise<string> {
  const lines = (await readFile(realMap, "utf8")).split("\n")
  addRows(lines, rows)
  await writeFile(workspace.ownersMap, lines.join("\n"))
  return workspace.ownersMap
}

function replaceSectionRows(lines: string[], heading: string, replacementRows: readonly string[]) {
  const section = lines.indexOf(`## ${heading}`)
  const separator = lines.findIndex((line, index) => index > section && /^\|[\s:|-]+\|$/.test(line))
  let end = separator + 1
  while (end < lines.length && lines[end]!.startsWith("|")) end += 1
  lines.splice(separator + 1, end - (separator + 1), ...replacementRows)
}

/**
 * Copies the real owners map's Parties, Owners, Changes, Retired imports and Known violations,
 * replacing the full TypeScript operation sets with one synthetic import-table row so caller,
 * retired-import and file-mutation probes do not rebuild an unrelated full-package TS program.
 */
export async function seededOwnershipMap(
  workspace: ProbeWorkspace,
  rows: Readonly<Record<string, string>> = {},
  destination = workspace.ownersMap,
): Promise<string> {
  const { transportSeed } = workspace
  await mkdir(transportSeed, { recursive: true })
  await writeFile(join(transportSeed, "ownership-abi.md"), "- `ownership_probe`: `ok`\n")
  await writeFile(
    join(transportSeed, "ownership-imports.ts"),
    'export const ownershipProbeImports = { "ownership_probe.ok": () => 0 };\n',
  )
  const rel = relative(root, transportSeed)
  const probeRow = `| Ownership probe | \`${rel}/ownership-abi.md\` \`ownership_probe\` | \`${rel}/\` | \`${rel}/ownership-imports.ts\` \`ownershipProbeImports\` |`
  const lines = (await readFile(realMap, "utf8")).split("\n")
  replaceSectionRows(lines, "Operation sets", [probeRow])
  replaceSectionRows(lines, "Operation violations", [])
  addRows(lines, rows)
  await writeFile(destination, lines.join("\n"))
  return destination
}
