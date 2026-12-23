import { createHash } from "node:crypto"

function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export interface DeterministicInputs {
  readonly data4m: Uint8Array
  readonly data4mSha256: string
  readonly lines20k: Uint8Array
  readonly lines20kFirstSorted: string
  readonly treeFiles: readonly { readonly relPath: string; readonly bytes: Uint8Array }[]
  readonly treeExpectedNeedleCount: number
  readonly treeTotalBytes: number
  readonly pythonScript: string
  readonly pythonExpectedOutput: string
}

let cachedInputs: DeterministicInputs | undefined

export const PYTHON_BENCH_SCRIPT = `
def run():
    # 1. Sieve of Eratosthenes up to 100,000
    n = 100000
    sieve = bytearray(b"\\x01") * (n + 1)
    sieve[0] = sieve[1] = 0
    p = 2
    while p * p <= n:
        if sieve[p]:
            sieve[p * p : n + 1 : p] = bytes(len(range(p * p, n + 1, p)))
        p += 1
    primes = sum(sieve)

    # 2. Hash table word frequency over 20,000 deterministic tokens
    counts = {}
    x = 1234567
    for i in range(20000):
        x = (x * 1103515245 + 12345) & 0x7FFFFFFF
        k = "w" + str(x % 997)
        counts[k] = counts.get(k, 0) + 1
    top_count = max(counts.values())

    # 3. Sort 20,000 tuples
    arr = []
    for i in range(20000):
        x = (x * 1103515245 + 12345) & 0x7FFFFFFF
        arr.append((x % 50000, i))
    arr.sort()
    mid = arr[10000][0]

    checksum = (primes * 1000003 + top_count * 1009 + mid) & 0xFFFFFFFF
    print(f"PY_OK {primes} {top_count} {mid} {checksum}")

run()
`.trimStart()

export function getDeterministicInputs(): DeterministicInputs {
  if (cachedInputs) return cachedInputs

  // 1. 4 MiB deterministic payload
  const data4m = new Uint8Array(4 * 1024 * 1024)
  const rngData = mulberry32(0x57414631)
  const block = new Uint8Array(4096)
  for (let i = 0; i < block.length; i++) {
    block[i] = Math.floor(rngData() * 256)
  }
  for (let offset = 0; offset < data4m.length; offset += block.length) {
    const chunk = offset / block.length
    for (let i = 0; i < block.length; i++) {
      data4m[offset + i] = (block[i]! ^ ((chunk + i) & 0xff)) & 0xff
    }
  }
  const data4mSha256 = createHash("sha256").update(data4m).digest("hex")

  // 2. 20,000 deterministic lines (~1.04 MiB)
  const rngLines = mulberry32(0x57414632)
  const lines: string[] = []
  for (let i = 0; i < 20_000; i++) {
    const key = Math.floor(rngLines() * 1_000_000_000)
      .toString()
      .padStart(9, "0")
    const val = Math.floor(rngLines() * 1_000_000_000)
      .toString(36)
      .padStart(6, "0")
    lines.push(`k${key} v${val} line_${i.toString().padStart(5, "0")} waffle_bench_payload`)
  }
  const lines20k = new TextEncoder().encode(`${lines.join("\n")}\n`)
  const lines20kFirstSorted = lines.toSorted()[0]!

  // 3. 200 files across 20 directories (~1.0 MiB total) with deterministic needles
  const rngTree = mulberry32(0x57414633)
  const treeFiles: { relPath: string; bytes: Uint8Array }[] = []
  let treeExpectedNeedleCount = 0
  let treeTotalBytes = 0
  const encoder = new TextEncoder()
  for (let d = 0; d < 20; d++) {
    const dirName = `d${d.toString().padStart(2, "0")}`
    for (let f = 0; f < 10; f++) {
      const fileLines: string[] = []
      for (let lineIdx = 0; lineIdx < 90; lineIdx++) {
        const token = Math.floor(rngTree() * 1_000_000).toString(16)
        if ((d * 10 + f + lineIdx) % 37 === 0) {
          treeExpectedNeedleCount++
          fileLines.push(`// line ${lineIdx} WAFFLE_NEEDLE_${d}_${f}_${lineIdx} token=${token}`)
        } else {
          fileLines.push(`export const item_${d}_${f}_${lineIdx} = "${token}_payload_padding_data";`)
        }
      }
      const bytes = encoder.encode(`${fileLines.join("\n")}\n`)
      treeTotalBytes += bytes.byteLength
      treeFiles.push({ relPath: `${dirName}/f${f}.txt`, bytes })
    }
  }

  // Verified deterministic output of PYTHON_BENCH_SCRIPT:
  // primes <= 100000 is 9592.
  const pythonExpectedOutput = computeExpectedPythonOutput()

  cachedInputs = {
    data4m,
    data4mSha256,
    lines20k,
    lines20kFirstSorted,
    treeFiles,
    treeExpectedNeedleCount,
    treeTotalBytes,
    pythonScript: PYTHON_BENCH_SCRIPT,
    pythonExpectedOutput,
  }
  return cachedInputs
}

function computeExpectedPythonOutput(): string {
  const n = 100_000
  const sieve = new Uint8Array(n + 1)
  sieve.fill(1)
  sieve[0] = 0
  sieve[1] = 0
  for (let p = 2; p * p <= n; p++) {
    if (!sieve[p]) continue
    for (let m = p * p; m <= n; m += p) sieve[m] = 0
  }
  let primes = 0
  for (let i = 0; i <= n; i++) primes += sieve[i]!

  const counts = new Map<string, number>()
  let x = 1234567
  for (let i = 0; i < 20_000; i++) {
    x = Number((BigInt(x) * 1103515245n + 12345n) & 0x7fffffffn)
    const k = `w${x % 997}`
    counts.set(k, (counts.get(k) ?? 0) + 1)
  }
  let topCount = 0
  for (const c of counts.values()) {
    if (c > topCount) topCount = c
  }

  const arr: [number, number][] = []
  for (let i = 0; i < 20_000; i++) {
    x = Number((BigInt(x) * 1103515245n + 12345n) & 0x7fffffffn)
    arr.push([x % 50000, i])
  }
  arr.sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]))
  const mid = arr[10_000]![0]
  const checksum = Number((BigInt(primes) * 1000003n + BigInt(topCount) * 1009n + BigInt(mid)) & 0xffffffffn)
  return `PY_OK ${primes} ${topCount} ${mid} ${checksum}`
}

export const SHELL_COMMANDS = {
  shellLoop50k: "i=0; while [ $i -lt 50000 ]; do i=$((i+1)); done; echo $i",
  clearCold: "clear >/dev/null",
  clearWarm20: "i=0; while [ $i -lt 20 ]; do clear >/dev/null; i=$((i+1)); done; echo DONE20",
  pipelineMinimal4Stage: "echo hello | cat | cat | wc -c",
  pipelineData4Stage: "seq 1 5000 | sort -r | head -n 100 | wc -l",
} as const
