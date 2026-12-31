/** Which jobs CI picks for a change, read from the workflow itself. CI's own tests and `check-change.ts` use this. */
import { Glob, YAML } from "bun"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

type Mapping = Record<string, unknown>
/** What the step `select` answers: `true` or `false` for each output. */
export type Selection = Readonly<Record<string, string>>

export function isMapping(value: unknown): value is Mapping {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
export function mapping(value: unknown): Mapping {
  if (!isMapping(value)) throw new Error("expected a workflow mapping")
  return value
}

export const workflow = mapping(
  YAML.parse(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8")),
)
const jobs = mapping(workflow.jobs)

function selectingStep(id: string): Mapping {
  const { steps } = mapping(jobs.artifacts)
  if (!Array.isArray(steps)) throw new Error("expected artifacts steps")
  return mapping(steps.find((step) => mapping(step).id === id))
}
export const filters = mapping(YAML.parse(String(mapping(selectingStep("paths").with).filters)))

export function filterPatterns(name: string): string[] {
  const patterns = filters[name]
  if (!Array.isArray(patterns)) throw new Error(`expected ${name} path patterns`)
  // A shared list is an alias in the workflow, so it comes as a list within the list.
  const flat: unknown[] = patterns.flat()
  if (!flat.every((pattern) => typeof pattern === "string"))
    throw new Error(`expected ${name} path patterns`)
  return flat
}
export function isSelected(name: string, path: string): boolean {
  return filterPatterns(name).some((pattern) => new Glob(pattern).match(path))
}

/** Runs the step that turns the filters' answers into outputs, as for a pull request. `env` replaces some of what it reads. */
export function runSelect(env: Readonly<Record<string, string>>): Selection {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-ci-select-"))
  const output = join(scratch, "output")
  const unselected = Object.fromEntries(
    Object.keys(filters).map((name) => [variableOf(name), "false"]),
  )
  try {
    const script = String(selectingStep("select").run)
    const { exitCode, stderr } = Bun.spawnSync(["bash", "-eo", "pipefail", "-c", script], {
      env: {
        ...process.env,
        GITHUB_OUTPUT: output,
        EVENT_NAME: "pull_request",
        PATHS_OUTCOME: "success",
        ...unselected,
        ...env,
      },
    })
    if (exitCode !== 0) throw new Error(`CI's selection failed: ${stderr.toString()}`)
    const lines = readFileSync(output, "utf8").trim().split("\n")
    return Object.fromEntries(lines.map((line) => line.split("=")))
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}
const variableOf = (filter: string) => `P_${filter.toUpperCase()}`

export function selectChanges(...paths: readonly string[]): Selection {
  return runSelect(
    Object.fromEntries(
      Object.keys(filters).map((name) => [
        variableOf(name),
        String(paths.some((path) => isSelected(name, path))),
      ]),
    ),
  )
}

const NEEDED_OUTPUT = /needs\.artifacts\.outputs\.(\w+) == 'true'/
/** The names of the jobs that a selection starts, as a pull request shows them. The job Core and the site's build always run. */
export function selectedJobs(selection: Selection): string[] {
  return Object.values(jobs)
    .map(mapping)
    .filter((job) => {
      const output = NEEDED_OUTPUT.exec(String(job.if))?.[1]
      return output !== undefined && selection[output] === "true"
    })
    .flatMap(namesOf)
}
function namesOf(job: Mapping): string[] {
  const name = String(job.name)
  if (!name.includes("${{ matrix.name }}")) return [name]
  const { include } = mapping(mapping(job.strategy).matrix)
  if (!Array.isArray(include)) throw new Error(`expected the parts of ${name}`)
  return include.map((part) => name.replace("${{ matrix.name }}", String(mapping(part).name)))
}
