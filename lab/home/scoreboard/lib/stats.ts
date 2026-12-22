import { createHash } from "node:crypto"
import { readdir, readFile, writeFile } from "node:fs/promises"
import { join, relative } from "node:path"
import type { SummaryStats } from "./types.ts"

function round3(value: number): number {
  return Math.round(value * 1000) / 1000
}

export function percentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1))
  return sorted[idx]!
}

export function summarizeSamples(samples: readonly number[]): SummaryStats {
  if (samples.length === 0) {
    return { count: 0, minMs: 0, p50Ms: 0, p95Ms: 0, maxMs: 0, meanMs: 0, iqrMs: 0, samplesMs: [] }
  }
  const sorted = samples.toSorted((a, b) => a - b)
  let sum = 0
  for (const value of sorted) sum += value
  const q1 = percentile(sorted, 0.25)
  const q3 = percentile(sorted, 0.75)
  const mid = Math.floor(sorted.length / 2)
  const p50 = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
  return {
    count: sorted.length,
    minMs: round3(sorted[0]!),
    p50Ms: round3(p50),
    p95Ms: round3(percentile(sorted, 0.95)),
    maxMs: round3(sorted[sorted.length - 1]!),
    meanMs: round3(sum / sorted.length),
    iqrMs: round3(q3 - q1),
    samplesMs: samples.map(round3),
  }
}

export function csvEscape(value: string | number | boolean | undefined | null): string {
  if (value === undefined || value === null) return ""
  const text = String(value)
  if (text.includes(",") || text.includes('"') || text.includes("\n")) {
    return `"${text.replaceAll('"', '""')}"`
  }
  return text
}

export function toCsv(headers: readonly string[], rows: readonly (readonly (string | number | boolean | undefined | null)[])[]): string {
  const lines = [headers.map(csvEscape).join(",")]
  for (const row of rows) {
    lines.push(row.map(csvEscape).join(","))
  }
  return `${lines.join("\n")}\n`
}

async function collectFiles(root: string, dir: string, out: string[]): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      await collectFiles(root, full, out)
      continue
    }
    if (!entry.isFile()) continue
    if (entry.name === "SHA256SUMS") continue
    out.push(full)
  }
}

export async function writeSha256Sums(dir: string): Promise<string> {
  const files: string[] = []
  await collectFiles(dir, dir, files)
  files.sort()
  const lines: string[] = []
  for (const file of files) {
    const data = await readFile(file)
    const digest = createHash("sha256").update(data).digest("hex")
    lines.push(`${digest}  ${relative(dir, file)}`)
  }
  const outputPath = join(dir, "SHA256SUMS")
  await writeFile(outputPath, `${lines.join("\n")}\n`)
  return outputPath
}
