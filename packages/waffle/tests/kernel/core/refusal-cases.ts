import { casesFor } from "./chosen-cases.ts"

/** Each group has its own build directory and changes one file of the kernel. */
const CALLS = "core/src/calls.rs"
const LOCK = "ground/src/lock.rs"
const SOCKETS = "ground/src/tables/sockets.rs"
interface Planted {
  readonly rust: string
  /** What the compiler, the linker or the build says to it. Left out when it is right. */
  readonly refusal?: RegExp
}
/** The linker leaves no room for data, and the build looks for a stack. */
const HAS_MEMORY = /initial memory too small/
const HAS_STACK = /functions that use a stack in memory/
const call = (body: string): string => `
#[unsafe(no_mangle)]
pub extern "C" fn planted(i: u32) -> u32 { ${body} }
`
/** Wrong uses of what a feature gets. All of it is safe code, so only the types can refuse it. */
const locked = (body: string): string =>
  call(
    `let mut outside = Outside::at_the_start(); ground::lock::with(&mut outside, Owner::at(i), |locked| { ${body} Ok::<_, Refusal>(()) }).is_ok() as u32`,
  )
const committed = (body: string): string =>
  call(
    `let mut outside = Outside::at_the_start(); ground::change::commit(&mut outside, Owner::at(i), |_| Ok(()), |change, ()| { ${body} }).is_ok() as u32`,
  )
const wordAt = (place: string): string => call(`i ^ Network::word::<u32, { ${place} }>().get()`)
const OUTSIDE_THE_WORDS = /E0080.*PLACE <= network::WORDS/s
interface Group {
  readonly file: string
  readonly cases: Readonly<Record<string, Planted>>
}
const groups: Readonly<Record<string, Group>> = {
  memory: {
    file: CALLS,
    cases: {
      nothing: { rust: "" },
      "a static that begins as zeros": {
        rust: `static mut SEEN: [u32; 16] = [0; 16];${call("unsafe { let p = (&raw mut SEEN as *mut u32).add((i & 15) as usize); let n = p.read_volatile(); p.write_volatile(n + 1); n }")}`,
        refusal: HAS_MEMORY,
      },
      "a table of numbers": {
        rust: `static TABLE: [u32; 16] = [3, 1, 4, 1, 5, 9, 2, 6, 5, 3, 5, 8, 9, 7, 9, 3];${call("TABLE[(i & 15) as usize]")}`,
        refusal: HAS_MEMORY,
      },
      "a text": {
        rust: call(
          `let text = b"a text that is long enough to be data"; unsafe { (text.as_ptr()).add((i & 31) as usize).read_volatile() as u32 }`,
        ),
        refusal: HAS_MEMORY,
      },
      "an array on a stack": {
        rust: call(
          "let words = Owner::at(i).area().stage(); let mut a = [0u32; 64]; for k in 0..64 { a[k] = words.word(k as u32 * 4); } a[(i & 63) as usize]",
        ),
        refusal: HAS_STACK,
      },
      // Ordinary Rust that a compiler likes to turn into a table.
      "a match over numbers": {
        rust: call(
          "match i { 0 => 311, 1 => 17, 2 => 45, 3 => 1009, 4 => 52, 5 => 99, 6 => 23, 7 => 64, 8 => 5, 9 => 3111, _ => 0 }",
        ),
      },
    },
  },
  changes: {
    file: CALLS,
    cases: {
      // Outside of `ground` that is all there is of a lock, and it is over with the closure.
      "a proof of the lock that outlives it": {
        rust: call(
          "let mut outside = Outside::at_the_start(); let kept = ground::lock::with(&mut outside, Owner::at(i), |locked| Ok::<_, Refusal>(locked)); kept.is_ok() as u32",
        ),
        refusal: /lifetime may not live long enough/,
      },
      "the right use of a lock": {
        rust: locked("locked.add(ground::tables::global::stopped(), 1);"),
      },
      "a lock within the lock": {
        rust: locked(
          "let _ = ground::lock::with(&mut outside, Owner::at(i), |_| Ok::<_, Refusal>(()));",
        ),
        refusal: /E0499|E0524/,
      },
      "a call into JavaScript under the lock": {
        rust: locked("ground::host::now(&outside);"),
        refusal: /E0502/,
      },
      "a word of a row in use that no undo puts back": {
        rust: locked("locked.fill(Slot::at(i).row().home(), Slot::at(i));"),
        refusal: /E0277.*Unnoted/s,
      },
      "the right use of a commit": {
        rust: committed(
          "let word = change.note(ground::tables::global::stopped()); change.mark().put(word, 1);",
        ),
      },
      "a word that changes and is not written down": {
        rust: committed("change.mark().put(ground::tables::global::stopped(), 1);"),
        refusal: /E0308.*Noted/s,
      },
      "a word that is written down too late": {
        rust: committed(
          "let marked = change.mark(); let word = change.note(ground::tables::global::stopped()); marked.put(word, 1);",
        ),
        refusal: /E0499/,
      },
      "a commit that fails half way": {
        rust: committed("Err::<(), Refusal>(Refusal::Busy)"),
        refusal: /E0277.*Small/s,
      },
    },
  },
  release: {
    file: LOCK,
    cases: {
      "a path that forgets the lock": {
        rust: call(
          "let Some(held) = Held::take(&mut Outside(()), Owner::at(i)) else { return 0 }; if head().undo().is(7) { return 1 } held.finish(); 2",
        ),
        refusal: /the lock is not given back/,
      },
      "a lock that is given back on every path": {
        rust: call(
          "let Some(held) = Held::take(&mut Outside(()), Owner::at(i)) else { return 0 }; if head().undo().is(7) { held.give_up(); return 1 } held.finish(); 2",
        ),
      },
    },
  },
  places: {
    file: SOCKETS,
    cases: {
      "the last word that the sockets share": { rust: wordAt("network::WORDS - WORD") },
      "a place between two words": {
        rust: wordAt("1"),
        refusal: /E0080.*PLACE as usize\)\.is_multiple_of/s,
      },
      "the first place behind the words": {
        rust: wordAt("network::WORDS"),
        refusal: OUTSIDE_THE_WORDS,
      },
      // Added to where the words begin, it would lead in front of them.
      "a place that no memory has": { rust: wordAt("u32::MAX - 3"), refusal: OUTSIDE_THE_WORDS },
    },
  },
}

export const REFUSED = "refused"
export const PART = "--part"
export const refusalParts = Object.keys(groups)

/** The suite chooses a whole group. A direct invocation can search all cases by substring. */
export function refusals(args: readonly string[]) {
  const [option, part] = args
  if (option === PART && (!part || !Object.hasOwn(groups, part)))
    throw new Error(`Unknown refusal group: ${part}`)
  const isPart = option === PART
  const all = (isPart ? [part!] : refusalParts).flatMap((key) => {
    const { file, cases } = groups[key]!
    return Object.entries(cases).map(
      ([name, planted]) => [name, { name, file, ...planted }] as const,
    )
  })
  return casesFor(Object.fromEntries(all), isPart ? [] : args).runs.map(([, one]) => one)
}
