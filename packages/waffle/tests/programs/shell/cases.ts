/** Shells, forks and pipelines, and a few large programs. */
import { lines, type ScriptCase, Shell } from "../case.ts"

const DASH = [Shell.Dash]
const BASH = [Shell.Bash]
const BOTH = [Shell.Dash, Shell.Bash]
const GROWN = 3_000_000
const USER = "git config user.name a; git config user.email a@b.c;"

const cases: readonly ScriptCase[] = [
  {
    name: "a few commands",
    shells: BOTH,
    script:
      "mkdir d; echo hello >d/a; cp d/a d/b; ls d; sed s/hello/bye/ d/b; ls missing 2>/dev/null; echo $?",
    out: lines("a", "b", "bye", 2),
  },
  {
    name: "a fork",
    shells: BOTH,
    script: "x=5; (x=6; echo in $x; exit 3); echo out $x $?",
    out: lines("in 6", "out 5 3"),
  },
  {
    name: "forks inside each other",
    shells: BOTH,
    script: 'x=$(echo one; (echo two; y=$(echo three); echo $y)); echo "$x"',
    out: lines("one", "two", "three"),
  },
  {
    name: "a fork deep in functions",
    shells: BOTH,
    script:
      "f() { if [ $1 -gt 0 ]; then f $(($1-1)); else (echo deep $x); fi; }; x=here; f 40; for i in 1 2; do case $i in 2) (echo case $i);; esac; done",
    out: lines("deep here", "case 2"),
  },
  {
    name: "many forks",
    shells: BOTH,
    script: "i=0; while [ $i -lt 30 ]; do i=$((i+1)); n=$(echo $((n+i))); done; echo $n",
    out: lines(465),
  },
  {
    name: "a pipeline",
    shells: BOTH,
    script:
      "f() { while read a; do echo f $a; done; }; printf '3\\n1\\n2\\n' | sort | f | sed 's/f/g/' | (cat; echo end)",
    out: lines("g 1", "g 2", "g 3", "end"),
  },
  {
    name: "a child in the background",
    shells: BOTH,
    script: "(sleep 0.1; exit 7) & wait $!; echo $?; sleep 9 & kill $!; wait $!; echo $?",
    out: lines(7, 143),
  },
  {
    name: "memory that grew before a fork, and grows after it",
    shells: BOTH,
    script: `x=$(head -c ${GROWN} /dev/zero | tr '\\0' a); (y=$x$x; echo \${#y}); (echo \${#x}); z=$x$x; echo \${#z}; (echo \${#z})`,
    out: lines(GROWN * 2, GROWN, GROWN * 2, GROWN * 2),
  },
  {
    name: "bash alone",
    shells: BASH,
    script:
      "a=(1 2 3); for i in ${a[@]}; do (echo $((i*2))); done; while read l; do echo got $l; done < <(echo hi); echo ${a[@]/2/x} | tr ' ' ,",
    out: lines(2, 4, 6, "got hi", "1,x,3"),
  },
  {
    name: "a loop that computes",
    shells: DASH,
    script: "i=0; while [ $i -lt 200000 ]; do i=$((i+1)); done; echo $i",
    out: lines(200000),
  },
  {
    name: "git",
    shells: BOTH,
    script: `git init -q r; cd r; ${USER} echo one >a; git add a; git commit -qm first; echo two >>a; git status --short; git diff | tail -1; git commit -qam second; git log --format=%s; git branch other; git checkout -q other; git branch --show-current; git fsck 2>&1 | grep -c error`,
    out: lines(" M a", "+two", "second", "first", "other", 0),
    // `grep -c` found nothing.
    status: 1,
  },
  {
    name: "git with threads and children",
    shells: DASH,
    script: `git init -q r; cd r; ${USER} for i in 1 2 3 4 5 6 7 8 9; do seq $((i*500)) >f$i; done; git add .; git commit -qm all; git gc -q; ls .git/objects/pack/*.pack | wc -l; git config alias.x '!echo alias; git log --format=%s | cat'; git x; git grep -c 4499; echo more >>f1; git stash -q; git stash list | wc -l; git stash pop -q; git diff --stat | tail -1`,
    out: lines(1, "alias", "all", "f9:1", 1, " 1 file changed, 1 insertion(+)"),
  },
  {
    name: "programs with threads, one after the other",
    shells: DASH,
    script:
      "btop --version >/dev/null; echo $?; seq 50000 >f; rg-threads -c 77 f; git --version | cut -c1-11; rg-threads -c 78 f; git init -q r; ls -d r/.git",
    out: lines(0, 1400, "git version", 1495, "r/.git"),
    fails: { linux: "only we have rg-threads" },
  },
  {
    name: "python computes",
    shells: DASH,
    script: "python3 -c 'print(sum(i*i for i in range(300000)))'",
    out: lines(8999955000050000),
    python: true,
  },
  {
    name: "python and its modules",
    shells: DASH,
    script: `python3 -c '
import json, hashlib, re, sys
def f(n): return n if n < 2 else f(n - 1) + f(n - 2)
print(json.dumps({"f": f(20), "h": hashlib.sha256(b"a" * 5000000).hexdigest()[:8], "r": re.sub("b+", "x", "abbbc")}))
b = bytearray(200000000); print(len(b)); sys.exit(4)'; echo $?`,
    out: lines('{"f": 6765, "h": "7f4a2851", "r": "axc"}', 200000000, 4),
    python: true,
  },
]

export default cases
