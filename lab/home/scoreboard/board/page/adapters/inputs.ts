export interface InputFile {
  readonly rel: string
  readonly bytes: Uint8Array<ArrayBuffer>
}

/** Every file a guest needs, fetched from the local server and verified later inside the guest. */
export async function inputFiles(): Promise<InputFile[]> {
  const names = ["b.sh", "gen.awk", "bench.py", "data4m", "lines20k"]
  const flat = await Promise.all(
    names.map(async (rel) => ({ rel, bytes: new Uint8Array(await (await fetch(`/inputs/${rel}`)).arrayBuffer()) })),
  )
  const tree = (await (await fetch("/inputs/tree.json")).json()) as { rel: string; text: string }[]
  const encoder = new TextEncoder()
  return flat.concat(tree.map((f) => ({ rel: `tree/${f.rel}`, bytes: encoder.encode(f.text) })))
}
