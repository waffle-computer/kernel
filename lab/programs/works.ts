/** Real work, and one thing done many times, to find what is slow. Each prints the same on Linux and on every kernel. */
export interface Work {
  readonly id: string
  readonly shell: "dash" | "bash"
  /** Not in the time. */
  readonly before?: string
  readonly script: string
  /** Needs Python's modules. */
  readonly python?: boolean
}
const DATA = "/data"
const times = (count: number, body: string): string => `i=0; while [ $i -lt ${count} ]; do ${body}; i=$((i+1)); done`
const dash = (id: string, script: string, before?: string): Work => ({ id, shell: "dash", script, ...(before && { before }) })
const bash = (id: string, script: string, before?: string): Work => ({ id, shell: "bash", script, ...(before && { before }) })
const python = (id: string, script: string, before?: string): Work => ({ ...dash(id, script, before), python: true })
const both = (id: string, script: string, before?: string): Work[] => [dash(`${id}-dash`, script, before), bash(`${id}-bash`, script, before)]
const UNPACK = `rm -rf readline; mkdir readline; cd readline; tar xf ${DATA}/readline.tar`
const TREE = `rm -rf tree copy; tar xf ${DATA}/tree.tar`
const configure = (shell: string): string => `cd readline; ${shell} ./configure CC=cc --disable-shared --build=x86_64-pc-linux-gnu >log 2>&1; echo $?; grep -c yes log; cksum <config.h`

/** Rows of the scoreboard, on its files. */
const BOARD = `[ -f lines20k ] || tar xf ${DATA}/board.tar`
export const ROWS: readonly Work[] = [
  dash("row-clear", `${times(20, "clear >/dev/null")}; echo $i`),
  dash("row-pipeline", `${times(3, "seq 1 5000 | sort -r | head -n 100 | wc -l")}`),
  dash("row-loop", `${times(50_000, ":")}; echo $i`),
  dash("row-sha", "sha256sum data4m", BOARD),
  dash("row-sort", "sort lines20k >o; cksum <o", BOARD),
  dash("row-grep", "grep -Eor WAFFLE_NEEDLE_ tree >o; wc -l <o", BOARD),
  dash("row-find", `${times(5, "find tree -type f >o")}; wc -l <o`, BOARD),
  dash("row-copy", "cp -r tree t; find t -type f | wc -l", `rm -rf t; ${BOARD}`),
  python("row-python", "python3 -S bench.py", BOARD),
]
export const ALL = (): readonly Work[] => WORKS.concat(PROBES, ROWS)

/** What people do. */
export const WORKS: readonly Work[] = [
  dash("configure-dash", configure("dash"), UNPACK),
  bash("configure-bash", configure("bash"), UNPACK),
  dash("make", "cd readline; make steps | tail -n 1; cksum <libreadline.a", UNPACK),
  dash("untar", `tar xf ${DATA}/tree.tar; find tree | wc -l`, "rm -rf tree copy"),
  dash("tar", "tar cf t.tar tree; tar tf t.tar | wc -l", TREE),
  dash("copy-tree", "cp -r tree copy; find copy -type f | wc -l", TREE),
  dash("list-tree", "ls -lR tree | wc -l; find tree -type f -size +4 | wc -l", TREE),
  dash("read-tree", "find tree -type f | sort | xargs cat | cksum; grep -r 'line 7 ' tree | wc -l", TREE),
  dash("rm-tree", "rm -rf tree; ls | grep -c tree", TREE),
  bash("long-script", `bash ${DATA}/long.sh /work/long 60`, "rm -rf long"),
  python("python-starts", `python3 -S ${DATA}/starts.py 50`),
]
/** One thing many times. */
export const PROBES: readonly Work[] = [
  ...both("read-pipe", "seq 1 20000 | { n=0; while read -r a; do n=$((n+1)); done; echo $n; }"),
  ...both("read-file", "n=0; while read -r a; do n=$((n+1)); done <f; echo $n", "seq 1 20000 >f"),
  ...both("echo-many", `${times(20_000, "echo line $i")} >f; wc -l <f`),
  ...both("append", `rm -f f; ${times(5000, "echo $i >>f")}; wc -l <f`),
  ...both("substitute", `${times(1000, "x=$(echo $i)")}; echo $x`),
  ...both("substitute-big", `y=$(head -c 16000000 /dev/zero | tr '\\0' x); ${times(100, "x=$(echo $i)")}; echo $x \${#y}`),
  ...both("test-files", `: >f; ${times(20_000, "[ -f f ] && [ ! -d g ]")}; echo $i`),
  ...both("subshells", `${times(1000, "(:)")}; echo $i`),
  ...both("signals", `n=0; trap 'n=$((n+1))' USR1; ${times(2000, "kill -USR1 $$")}; echo $n`),
  dash("shells", `${times(500, "sh -c :")}; echo $i`),
  dash("bash-starts", `${times(200, "bash -c :")}; echo $i`),
  dash("env-starts", `${times(500, "env A=1 clear >/dev/null")}; echo $i`),
  dash("xargs-each", "seq 1 1000 | xargs -n 1 echo | wc -l"),
  dash("pipeline-10", "head -c 20000000 /dev/zero | cat | cat | cat | cat | cat | cat | cat | cat | wc -c"),
  dash("jobs-60", `${times(60, "sleep 0.1 & :")}; wait; echo done`),
  dash("big-directory", `rm -rf d; mkdir d; ${times(2000, ": >d/file$i")}; ls d | wc -l; ls -l d | wc -l; rm -rf d`),
  dash("deep-paths", `d=/work/deep; i=0; while [ $i -lt 25 ]; do d=$d/n$i; i=$((i+1)); done; mkdir -p $d; : >$d/f; ${times(5000, "[ -f $d/f ]")}; echo $i`),
  dash("big-file", "head -c 40000000 /dev/zero >big; cp big big2; cksum <big2; rm big big2"),
  dash("stop-early", "for i in 1 2 3 4 5 6 7 8 9 10; do seq 1 100000000 | head -n 1; done | wc -l"),
  dash("sort-numbers", "seq 1 200000 | sort -r | tail -n 1; seq 1 200000 | sort -n | tail -n 1"),
  dash("sort-lines", "sort f | cksum", `awk 'BEGIN { x = 7; for (i = 0; i < 100000; i++) { x = (x * 69069 + 1) % 2147483648; printf "k%010d some words here\\n", x } }' >f`),
  dash("awk", `awk '{ n[$1 % 1000] += $1; s += length($0) } END { for (k in n) t += n[k]; printf "%d %d\\n", t, s }' f`, "seq 1 500000 >f"),
  dash("sed", "sed -e 's/1\\([0-9]\\)/<\\1>/g' -e '/77/d' f | cksum", "seq 1 200000 >f"),
  dash("grep", "grep -c -E '([0-9])7[0-4]*9' f; grep -c -F 777 f; grep -v -c -E '^(1|2|3)+$' f", "seq 1 500000 >f"),
  dash("tr-uniq", "tr 1-5 a-e <f | cut -c1-3 | sort | uniq -c | sort -rn | head -n 3 | tr -s ' '", "seq 1 100000 >f"),
  dash("diff", "diff a b | wc -l", "seq 1 100000 >a; seq 1 100000 | sed 's/99$/x/' >b"),
  dash("jq", "jq '[.[] | select(.a % 7 == 0) | .b | length] | add' f", `seq 1 30000 | awk 'BEGIN { print "[" } { printf "%s{\\"a\\":%d,\\"b\\":\\"text %d\\"}\\n", (NR > 1 ? "," : ""), $1, $1 } END { print "]" }' >f`),
  python("python-start", `${times(10, "python3 -S -c pass")}; echo $i`),
  python("python-imports", "python3 -c 'import json, re, argparse, collections, dataclasses, pathlib; print(len(json.dumps(list(range(10)))))'"),
  python("python-files", `python3 -S -c '
import os
os.makedirs("pf", exist_ok=True)
for i in range(1000):
    with open("pf/%d" % i, "w") as f: f.write("text %d" % i)
print(sum(len(open("pf/%d" % i).read()) for i in range(1000)), len(os.listdir("pf")))
for i in range(1000): os.remove("pf/%d" % i)'`),
  python("python-text", `python3 -S -c '
import re, json
s = " ".join("word%d" % (i * 7919 % 5000) for i in range(100000))
words = re.findall(r"[a-z]+(\\d+)", s)
print(len(words), len(set(words)), len(json.dumps(words)), len(json.loads(json.dumps({"a": words}))["a"]))'`),
]
