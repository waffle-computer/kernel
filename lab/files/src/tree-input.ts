import { OpenFlag, ROOT_INO, Store } from "./store.ts"

/** The scoreboard's 200 files in 20 directories, from its `buildInputs`, without the other inputs' random draws kept. */
export interface TreeFile {
  readonly rel: string
  readonly bytes: Uint8Array
}
export function buildTree(): { readonly files: readonly TreeFile[]; readonly needles: number } {
  let x = 1234567
  const next = (): number => {
    x = (x * 69069 + 1) % 2147483648
    return x
  }
  // The board draws these for its other inputs first.
  for (let i = 0; i < 65_536; i++) next()
  for (let i = 0; i < 40_000; i++) next()
  const encoder = new TextEncoder()
  const files: TreeFile[] = []
  let needles = 0
  for (let d = 0; d < 20; d++) {
    for (let k = 0; k < 10; k++) {
      const out: string[] = []
      for (let l = 0; l < 90; l++) {
        const a = next()
        const needle = (d * 10 + k + l) % 37 === 0
        if (needle) needles++
        out.push(needle ? `// line ${l} WAFFLE_NEEDLE_${d}_${k}_${l} token=${a}\n` : `export const item_${d}_${k}_${l} = "${a}_payload_padding_data";\n`)
      }
      files.push({ rel: `d${String(d).padStart(2, "0")}/f${k}.txt`, bytes: encoder.encode(out.join("")) })
    }
  }
  return { files, needles }
}

/** Put the tree at `/work/tree`. */
export function seedTree(store: Store, files: readonly TreeFile[]): void {
  must(store.mkdir(ROOT_INO, "/work", 0o755), "mkdir /work")
  must(store.mkdir(ROOT_INO, "/work/tree", 0o755), "mkdir tree")
  for (const file of files) {
    const dir = `/work/tree/${file.rel.slice(0, file.rel.indexOf("/"))}`
    if (file.rel.endsWith("/f0.txt")) must(store.mkdir(ROOT_INO, dir, 0o755), dir)
    const handle = must(store.open(ROOT_INO, `/work/tree/${file.rel}`, OpenFlag.CREAT | OpenFlag.WRITE, 0o644), file.rel)
    must(store.write(handle, file.bytes, 0) - file.bytes.length, "write")
    must(store.close(handle), "close")
  }
}
export function must(result: number, what: string): number {
  if (result < 0) throw new Error(`${what}: errno ${-result}`)
  return result
}

/** A throw unless `/work/<name>` holds exactly the tree. */
export function checkCopy(store: Store, name: string, files: readonly TreeFile[]): void {
  for (const file of files) {
    const handle = must(store.open(ROOT_INO, `/work/${name}/${file.rel}`, OpenFlag.READ, 0), `check ${name}/${file.rel}`)
    const got = new Uint8Array(file.bytes.length + 1)
    const n = store.read(handle, got, 0)
    store.close(handle)
    if (n !== file.bytes.length) throw new Error(`${name}/${file.rel}: ${n} bytes, want ${file.bytes.length}`)
    for (let i = 0; i < n; i++) if (got[i] !== file.bytes[i]) throw new Error(`${name}/${file.rel} differs at ${i}`)
  }
}
