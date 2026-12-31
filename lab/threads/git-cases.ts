/** Scripts with the released `git` and `rg`, and what they print. */
import type { CASES } from "../../packages/waffle/tests/kernel/cases/shell-cases.ts"

const SETUP = "export GIT_AUTHOR_NAME=a GIT_AUTHOR_EMAIL=a@b.c GIT_COMMITTER_NAME=a GIT_COMMITTER_EMAIL=a@b.c GIT_AUTHOR_DATE='1700000000 +0000' GIT_COMMITTER_DATE='1700000000 +0000' GIT_CONFIG_NOSYSTEM=1; "
const REPO = `${SETUP}rm -rf /work/repo; mkdir /work/repo; cd /work/repo; git init -q -b main . && echo one > one && mkdir sub && echo two > sub/two && git add . && git commit -q -m first; `

export const GIT_CASES: typeof CASES = [
  ["git --version | head -c 12", "git version "],
  [`${REPO}git log --format=%s`, "first\n"],
  [`${REPO}git status --porcelain; echo 2 >> one; git status --porcelain; git diff --stat | grep changed`, " M one\n 1 file changed, 1 insertion(+)\n"],
  [`${REPO}git ls-files; git cat-file -p HEAD:sub/two`, "one\nsub/two\ntwo\n"],
  [`${REPO}echo b > three; git add three; git commit -q -m second; git log --format=%s; git rev-list --count HEAD`, "second\nfirst\n2\n"],
  ["rm -rf /work/tree; mkdir -p /work/tree/a /work/tree/b; echo needle > /work/tree/a/x; echo hay > /work/tree/b/y; cd /work/tree; rg -l needle", "a/x\n"],
]
