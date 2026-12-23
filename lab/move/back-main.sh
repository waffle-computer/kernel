#!/bin/bash
# Puts the step-2 file store under main's process kernel, for `back.ts`. Run it in a worktree of main that is for this
# only, with `main-changes.patch` of step 1 and a copy of this `lab`: the driver has to use the same modules as the
# kernel around it. After `bun install`, which would not build a package that imports from outside.
set -euo pipefail
cd "$(dirname "$0")/../../packages/waffle"
cat > vfs/tmpfs.ts <<'TS'
export { TmpfsBudget, TmpfsDriver } from "../../../lab/move/store-driver.ts"
export type { TmpfsActiveMapping } from "./shared/tmpfs-shared.js"
TS
python3 - vfs/worker/kernel-worker.ts <<'PY'
import sys
path = sys.argv[1]
text = open(path).read()
if "openSaved" not in text:
    for old, new in [
        ('import { withPendingContent } from', 'import { openSaved } from "../../../../lab/move/saved-volume.ts"\nimport { withPendingContent } from'),
        ('        volumeId: `tmpfs:${spec.at}`,\n', '        volumeId: `tmpfs:${spec.at}`,\n        saved: spec.at === "/" ? await openSaved() : undefined,\n'),
    ]:
        assert text.count(old) == 1, old
        text = text.replace(old, new)
    open(path, "w").write(text)
PY
python3 - runtime/program-definition.ts <<'PY'
import sys
path = sys.argv[1]
text = open(path).read()
# Step 1's files for forks come with a function that loads them. A registered program has to take that too.
old = "    copy = structuredClone(prepared)\n"
if old in text:
    text = text.replace(old, "    const { copies, ...facts } = prepared\n    copy = { ...structuredClone(facts), ...(copies && { copies }) }\n")
    open(path, "w").write(text)
assert "...structuredClone(facts)" in text
PY
