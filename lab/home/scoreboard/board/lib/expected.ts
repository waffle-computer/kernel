import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { getDeterministicInputs } from "../../tier2/workloads.ts"
import { type BoardInputs, CaseId, type Expected } from "./cases.ts"

const sha = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex")

function concat(parts: readonly Uint8Array[]): Uint8Array {
  return new Uint8Array(Buffer.concat(parts as Uint8Array[]))
}

/** Git's own tree hash, computed by the host's git over the same files. */
function gitTreeHash(inputs: BoardInputs): string {
  const dir = mkdtempSync("/work/tmp/sb-git-")
  try {
    for (const f of inputs.tree) {
      const p = join(dir, f.rel)
      mkdirSync(dirname(p), { recursive: true })
      writeFileSync(p, f.bytes)
    }
    const env = { ...process.env, GIT_DIR: join(dir, ".git") }
    const git = (...args: string[]): string => execFileSync("git", ["-C", dir].concat(args), { env, encoding: "utf8" }).trim()
    git("init", "-q")
    git("--work-tree", dir, "add", ".")
    return git("write-tree")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export function buildExpected(inputs: BoardInputs): Expected {
  const treeSha = sha(concat(inputs.tree.map((f) => f.bytes)))
  const sorted = new TextDecoder().decode(inputs.lines20k).trimEnd().split("\n").toSorted((a, b) => (a < b ? -1 : 1))
  const first = inputs.tree[0]!.bytes
  return {
    [CaseId.GEN]: "done",
    [CaseId.CHECK]: `${sha(inputs.data4m)} ${sha(inputs.lines20k)} ${treeSha}`,
    [CaseId.CLEAR20]: "20",
    [CaseId.EXT20]: "20",
    [CaseId.PIPE_MIN]: "6 5",
    [CaseId.PIPE_DATA]: "100 3",
    [CaseId.LOOP]: "50000",
    [CaseId.SHA]: sha(inputs.data4m),
    [CaseId.CPU4]: `${sha(inputs.data4m)} 32`,
    [CaseId.LOOP4]: "200000 4",
    [CaseId.SORT]: sha(new TextEncoder().encode(`${sorted.join("\n")}\n`)),
    [CaseId.CREATE]: sha(concat(Array.from({ length: 200 }, () => first))),
    [CaseId.COPY]: treeSha,
    [CaseId.WALK]: "200",
    [CaseId.GREP]: String(inputs.needles),
    [CaseId.RG]: String(inputs.needles),
    [CaseId.PYTHON]: getDeterministicInputs().pythonExpectedOutput,
    [CaseId.GIT]: `${gitTreeHash(inputs)} 0 1`,
  }
}
