// The owners check reading its comparison base through Git instead of `--base-map`.
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { BASE_VARIABLE } from "../owners/git-base.ts"
import {
  mustPass,
  ownersMustFail,
  ownersMustPass,
  realMap,
  runParallelProbes,
  withEnv,
} from "./harness.ts"
import { PROBE_CHANGE, seededMap, type ProbeWorkspace } from "./workspace.ts"

// The Git-backed comparison probes use a disposable repository inside the probe directory, with
// a fixed identity and no user or system configuration, so they need nothing from the checkout:
// not its history, its depth or its Git identity, and they add no objects to it.
function fixtureEnv(directory: string): Record<string, string> {
  return {
    GIT_DIR: join(directory, "base.git"),
    GIT_INDEX_FILE: join(directory, "base.index"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Quality Probe",
    GIT_AUTHOR_EMAIL: "probe@example.invalid",
    GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z",
    GIT_COMMITTER_NAME: "Quality Probe",
    GIT_COMMITTER_EMAIL: "probe@example.invalid",
    GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
  }
}

function fixtureGit(directory: string, args: string[], stdin?: string): string {
  const result = Bun.spawnSync(["git"].concat(args), {
    cwd: directory,
    env: { ...process.env, ...fixtureEnv(directory) },
    stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
  })
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`)
  return result.stdout.toString().trim()
}

/** A fixture commit whose tree holds `owners.md` at its path, or only a placeholder file. */
function fixtureCommit(directory: string, map: string | undefined): string {
  fixtureGit(directory, ["read-tree", "--empty"])
  const path = map === undefined ? "README.md" : "docs/architecture/owners.md"
  const blob = fixtureGit(
    directory,
    ["hash-object", "-w", "--stdin"],
    map ?? "No owners map yet.\n",
  )
  fixtureGit(directory, ["update-index", "--add", "--cacheinfo", `100644,${blob},${path}`])
  return fixtureGit(directory, [
    "commit-tree",
    fixtureGit(directory, ["write-tree"]),
    "-m",
    "quality probe base",
  ])
}

/** The comparison base read through Git, the path the gate takes without `--base-map`. */
export async function gitBaseProbes(workspace: ProbeWorkspace): Promise<void> {
  const { directory } = workspace
  fixtureGit(directory, ["init", "--quiet", "--bare", join(directory, "base.git")])
  const env = fixtureEnv(directory)
  const processEnv = withEnv(env)
  const broken = await readFile(
    await seededMap(workspace, { "Retired import exemptions": "| `core/rights.ts` |" }),
    "utf8",
  )
  const brokenCommit = fixtureCommit(directory, broken)
  const emptyCommit = fixtureCommit(directory, undefined)
  const base = fixtureCommit(directory, await readFile(realMap, "utf8"))
  fixtureGit(directory, ["update-ref", "HEAD", base])
  fixtureGit(directory, ["update-ref", "refs/remotes/origin/main", base])
  const defaultBaseOverrides = {
    ...env,
    GITHUB_BASE_REF: "",
    GITHUB_ACTIONS: "",
    [BASE_VARIABLE]: "",
  }
  const recorded = await seededMap(workspace, {
    "Known violations": `| \`core/rights.ts imports kernel/abi/imports.ts\` | \`${PROBE_CHANGE}\` |`,
  })

  // Both CLI probes and the in-process probes only read the finished fixture repository above.
  await runParallelProbes([
    (signal) =>
      mustPass(
        "a comparison base commit without the map",
        ["check:owners", "--base-ref", emptyCommit],
        "",
        env,
        signal,
      ),
    (signal) =>
      mustPass(
        "the default Git comparison base through the CLI",
        ["check:owners"],
        "",
        defaultBaseOverrides,
        signal,
      ),
    async (signal) => {
      await ownersMustFail(
        "a comparison base ref that does not exist",
        { baseRef: "refs/quality-probe/missing", env: processEnv },
        "comparison base refs/quality-probe/missing is not a commit",
        signal,
      )
      await ownersMustFail(
        "a comparison base map that does not parse",
        { baseRef: brokenCommit, env: processEnv },
        "does not parse",
        signal,
      )
      await ownersMustPass(
        "a comparison base with today's map",
        { baseRef: base, env: processEnv },
        "",
        signal,
      )
      await ownersMustPass(
        "the default Git comparison base in-process",
        { env: withEnv(defaultBaseOverrides) },
        "",
        signal,
      )
      await ownersMustFail(
        "a known violation added against the Git comparison base",
        { mapPath: recorded, baseRef: base, env: processEnv },
        "known violations may only shrink; added: core/rights.ts imports kernel/abi/imports.ts",
        signal,
      )
    },
  ])
}
