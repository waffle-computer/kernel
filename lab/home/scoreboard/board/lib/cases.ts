/** Workload definitions shared by the page and the host. One POSIX sh script runs in every guest. */

export const CaseId = {
  GEN: "gen",
  CHECK: "check",
  ENV: "env",
  CLEAR1: "clear1",
  CLEAR20: "clear20",
  EXT20: "ext20",
  PIPE_MIN: "pmin",
  PIPE_DATA: "pdata",
  LOOP: "loop50k",
  SHA: "sha",
  CPU4: "cpu4",
  LOOP4: "loop4",
  SORT: "sort",
  CREATE: "create200",
  COPY: "copy200",
  WALK: "walk",
  GREP: "grep",
  RG: "rg",
  PYTHON: "python",
  GIT: "git",
} as const
export type CaseId = (typeof CaseId)[keyof typeof CaseId]

export interface CaseSpec {
  readonly id: CaseId
  readonly label: string
  /** Units of work inside one timed sample; the reported value is time / divisor. */
  readonly divisor: number
  readonly unit: string
  /** Processes the guest starts per sample, for runtimes that die after too many. */
  readonly forks: number
  readonly timeoutMs: number
  /** `clear` cold is the first use in a fresh page, so it has no warm-up and one sample per page. */
  readonly once?: boolean
}

export const CASES: readonly CaseSpec[] = [
  { id: CaseId.CLEAR1, label: "`clear` cold", divisor: 1, unit: "first use", forks: 2, timeoutMs: 60_000, once: true },
  { id: CaseId.CLEAR20, label: "`clear` warm", divisor: 20, unit: "per command, 20x loop", forks: 21, timeoutMs: 120_000 },
  { id: CaseId.EXT20, label: "external command loop (`cat /dev/null`)", divisor: 20, unit: "per command, 20x loop", forks: 21, timeoutMs: 120_000 },
  { id: CaseId.PIPE_MIN, label: "4-stage pipeline, minimal", divisor: 5, unit: "per pipeline, 5x loop", forks: 21, timeoutMs: 120_000 },
  { id: CaseId.PIPE_DATA, label: "4-stage pipeline, data", divisor: 3, unit: "per pipeline, 3x loop", forks: 13, timeoutMs: 120_000 },
  { id: CaseId.LOOP, label: "shell loop 50k", divisor: 1, unit: "total", forks: 1, timeoutMs: 120_000 },
  { id: CaseId.SHA, label: "`sha256sum` 4 MiB", divisor: 1, unit: "total", forks: 2, timeoutMs: 120_000 },
  { id: CaseId.CPU4, label: "four `sha256sum` of 32 MiB side by side", divisor: 1, unit: "total", forks: 5, timeoutMs: 120_000 },
  { id: CaseId.LOOP4, label: "four shell loops of 200k side by side", divisor: 1, unit: "total", forks: 5, timeoutMs: 120_000 },
  { id: CaseId.SORT, label: "`sort` 20k lines", divisor: 1, unit: "total", forks: 3, timeoutMs: 120_000 },
  { id: CaseId.CREATE, label: "create 200 files", divisor: 1, unit: "total", forks: 5, timeoutMs: 120_000 },
  { id: CaseId.COPY, label: "copy 200 files (`cp -r`)", divisor: 1, unit: "total", forks: 5, timeoutMs: 120_000 },
  { id: CaseId.WALK, label: "walk 200 files (`find`)", divisor: 5, unit: "per walk, 5x loop", forks: 7, timeoutMs: 120_000 },
  { id: CaseId.GREP, label: "`grep -Eor` 200 files", divisor: 1, unit: "total", forks: 3, timeoutMs: 120_000 },
  { id: CaseId.RG, label: "`rg -o` 200 files", divisor: 1, unit: "total", forks: 3, timeoutMs: 120_000 },
  { id: CaseId.PYTHON, label: "`python3` compute", divisor: 1, unit: "total", forks: 2, timeoutMs: 120_000 },
  { id: CaseId.GIT, label: "`git` init/add/commit/status/log, 200 files", divisor: 1, unit: "total", forks: 14, timeoutMs: 150_000 },
]

export const PYTHON_SCRIPT = `
def run():
    n = 100000
    sieve = bytearray(b"\\x01") * (n + 1)
    sieve[0] = sieve[1] = 0
    p = 2
    while p * p <= n:
        if sieve[p]:
            sieve[p * p : n + 1 : p] = bytes(len(range(p * p, n + 1, p)))
        p += 1
    primes = sum(sieve)
    counts = {}
    x = 1234567
    for i in range(20000):
        x = (x * 1103515245 + 12345) & 0x7FFFFFFF
        k = "w" + str(x % 997)
        counts[k] = counts.get(k, 0) + 1
    top_count = max(counts.values())
    arr = []
    for i in range(20000):
        x = (x * 1103515245 + 12345) & 0x7FFFFFFF
        arr.append((x % 50000, i))
    arr.sort()
    mid = arr[10000][0]
    checksum = (primes * 1000003 + top_count * 1009 + mid) & 0xFFFFFFFF
    print("PY_OK %d %d %d %d" % (primes, top_count, mid, checksum))

run()
`.trimStart()

/** The awk form and `buildInputs()` below produce the same bytes; `check` proves it in every guest. */
const GEN_AWK = String.raw`function nx() { x = (x * 69069 + 1) % 2147483648; return x }
BEGIN {
  x = 1234567; f = B "/data4m"
  for (i = 0; i < 65536; i++) { a = nx(); printf "%010d%010d%010d%010d%010d%010dabc\n", a, i, a, i, a, i > f }
  close(f); f = B "/lines20k"
  for (i = 0; i < 20000; i++) { a = nx(); b = nx(); printf "k%010d v%010d line_%05d waffle_bench_payload\n", a, b, i > f }
  close(f)
  for (d = 0; d < 20; d++) for (k = 0; k < 10; k++) {
    f = sprintf("%s/tree/d%02d/f%d.txt", B, d, k)
    for (l = 0; l < 90; l++) {
      a = nx()
      if ((d * 10 + k + l) % 37 == 0) printf "// line %d WAFFLE_NEEDLE_%d_%d_%d token=%d\n", l, d, k, l, a > f
      else printf "export const item_%d_%d_%d = \"%d_payload_padding_data\";\n", d, k, l, a > f
    }
    close(f)
  }
}`

const DIRS = Array.from({ length: 20 }, (_, d) => String(d).padStart(2, "0")).join(" ")

/**
 * `sh b.sh CASE ID` prints `@S<ID>@`, does the timed work, prints `@E<ID>:<status>@`, then checks its
 * own output and prints `@R<ID>:<result>@`. Verification is always outside the timed section.
 */
export const GUEST_SCRIPT = String.raw`export LC_ALL=C TERM="${"$"}{TERM:-xterm}" HOME="${"$"}{HOME:-/tmp}"
B=${"$"}{0%/*}; cd "$B" || exit 9
c=$1; id=$2; x=0
s() { echo "@S$id@"; }
e() { echo "@E$id:$?@"; }
r() { echo "@R$id:$*@"; }
# Command substitution hangs in BrowserPod 5.0.0, so counts go through a file.
count() { wc $1 <$2 >o9; read q z <o9; }
na() { echo "@N$id:$*@"; exit 0; }
need() { command -v "$1" >/dev/null 2>&1 || na "$1 not installed"; }
case $c in
gen) need awk; rm -rf tree; k=tree; for d in ${DIRS}; do k="$k tree/d$d"; done; mkdir $k
  s; awk -v B="$B" -f gen.awk; e; r done;;
check) s; sha256sum data4m >o1; sha256sum lines20k >o2; cat tree/d*/f*.txt >o; sha256sum o >o3; e
  read a z <o1; read b z <o2; read t z <o3; r $a $b $t;;
env) s; e; uname -srm >o1 2>/dev/null; read w <o1; nproc >o2 2>/dev/null; read n <o2; df . 2>/dev/null | tail -n 1 >o3; read m <o3
  r "uname=$w; nproc=$n; df=$m";;
clear1) need clear; s; clear >o; e; count -c o; r $q;;
clear20) need clear; i=0; s; while [ $i -lt 20 ]; do clear >/dev/null || x=1; i=$((i+1)); done; [ $x = 0 ]; e; r $i;;
ext20) k=/bin/cat; [ -x $k ] || k=/usr/bin/cat; $k /dev/null || na "no external cat"
  i=0; s; while [ $i -lt 20 ]; do $k /dev/null || x=1; i=$((i+1)); done; [ $x = 0 ]; e; r $i;;
pmin) rm -f o; i=0; s; while [ $i -lt 5 ]; do echo hello | cat | cat | wc -c >>o; i=$((i+1)); done; e; sort -u o >o1; read a <o1; count -l o; r $a $q;;
pdata) rm -f o; i=0; s; while [ $i -lt 3 ]; do seq 1 5000 | sort -r 2>/dev/null | head -n 100 | wc -l >>o; i=$((i+1)); done; e; sort -u o >o1; read a <o1; count -l o; r $a $q;;
loop50k) i=0; s; while [ $i -lt 50000 ]; do i=$((i+1)); done; e; r $i;;
sha) s; sha256sum data4m >o; e; read a z <o; r $a;;
cpu4) F="data4m data4m data4m data4m data4m data4m data4m data4m"; s; for j in 1 2 3 4; do sha256sum $F >p$j & done; wait; e; cat p1 p2 p3 p4 >o; sort -u o >o1; read a z <o1; count -l o; r $a $q;;
loop4) s; for j in 1 2 3 4; do (i=0; while [ $i -lt 200000 ]; do i=$((i+1)); done; echo $i >p$j) & done; wait; e; cat p1 p2 p3 p4 >o; sort -u o >o1; read a <o1; count -l o; r $a $q;;
sort) s; sort lines20k >o; e; sha256sum o >o1; read a z <o1; r $a;;
create200) rm -rf c; P=; while IFS= read -r l; do P="$P$l
"; done <tree/d00/f0.txt; D="${DIRS}"; s; mkdir c; for d in $D; do mkdir c/$d; for f in 0 1 2 3 4 5 6 7 8 9; do printf '%s' "$P" >c/$d/$f || x=1; done; done; [ $x = 0 ]; e
  cat c/*/* >o; sha256sum o >o1; read a z <o1; r $a;;
copy200) rm -rf t; s; cp -r tree t; e; cat t/d*/f*.txt >o; sha256sum o >o1; read a z <o1; r $a;;
walk) i=0; s; while [ $i -lt 5 ]; do find tree -type f >o || x=1; i=$((i+1)); done; [ $x = 0 ]; e; count -l o; r $q;;
grep) need grep; s; grep -Eor WAFFLE_NEEDLE_ tree >o; e; count -l o; r $q;;
rg) need rg; s; rg -o WAFFLE_NEEDLE_ tree >o; e; count -l o; r $q;;
python) need python3; s; python3 -S bench.py >o 2>o1; e; read a <o; r $a;;
git) need git; rm -rf g; cp -r tree g; cd g; export GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0
  s; git init -q && git config user.name b && git config user.email b@example.com && git add . && git commit -q -m init && git status --short >../o && git log -1 --oneline >../o1; e
  git rev-parse 'HEAD^{tree}' >../o2; read a <../o2; cd ..; count -l o; b=$q; count -l o1; r $a $b $q;;
*) na unknown case;;
esac
`

export { GEN_AWK }

export interface BoardInputs {
  readonly data4m: Uint8Array<ArrayBuffer>
  readonly lines20k: Uint8Array<ArrayBuffer>
  readonly tree: readonly { readonly rel: string; readonly bytes: Uint8Array<ArrayBuffer> }[]
  readonly needles: number
}

export function buildInputs(): BoardInputs {
  let x = 1234567
  const next = (): number => {
    x = (x * 69069 + 1) % 2147483648
    return x
  }
  const enc = new TextEncoder()
  const pad = (n: number, w: number): string => String(n).padStart(w, "0")
  const data: string[] = []
  for (let i = 0; i < 65_536; i++) {
    const a = pad(next(), 10) + pad(i, 10)
    data.push(`${a}${a}${a}abc\n`)
  }
  const lines: string[] = []
  for (let i = 0; i < 20_000; i++) {
    const a = pad(next(), 10)
    lines.push(`k${a} v${pad(next(), 10)} line_${pad(i, 5)} waffle_bench_payload\n`)
  }
  const tree: { rel: string; bytes: Uint8Array<ArrayBuffer> }[] = []
  let needles = 0
  for (let d = 0; d < 20; d++) {
    for (let k = 0; k < 10; k++) {
      const out: string[] = []
      for (let l = 0; l < 90; l++) {
        const a = next()
        if ((d * 10 + k + l) % 37 === 0) {
          needles++
          out.push(`// line ${l} WAFFLE_NEEDLE_${d}_${k}_${l} token=${a}\n`)
          continue
        }
        out.push(`export const item_${d}_${k}_${l} = "${a}_payload_padding_data";\n`)
      }
      tree.push({ rel: `d${pad(d, 2)}/f${k}.txt`, bytes: enc.encode(out.join("")) })
    }
  }
  return { data4m: enc.encode(data.join("")), lines20k: enc.encode(lines.join("")), tree, needles }
}

export type Expected = Readonly<Partial<Record<CaseId, string>>>
