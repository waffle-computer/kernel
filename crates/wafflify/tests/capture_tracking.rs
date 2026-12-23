//! Execute the linked module and its real rewind copies. The independent arena
//! walk measures what the emitter saved at each suspension.

mod common;
mod oracle;

use common::{SUSPEND, module};
use oracle::synthesize_companion;
use wafflify::abi::{self, Mode, chunk, header, record};
use wafflify::arena;
use wafflify::interrupt::{self, Policy};
use wafflify::lazy::{SynthesisOptions, TargetOrdinals};
use wafflify::rewind_map::{ClosureKind, NumericType, RewindMap};
use wafflify::{ProcessOptions, TransformOptions, process, transform};
use wasmtime::{Caller, Engine, Instance, Linker, Module, Ref, Store, TypedFunc};

const ARENA: u32 = 1024;
const LEN: u32 = 32768;
const RESERVE: &str =
    r#"(import "runtime_proc" "sleep_reserve" (func $reserve (param i32 i32) (result i32)))"#;

fn input(body: &str) -> Vec<u8> {
    module(&format!(
        r#"(module {SUSPEND} {RESERVE}
        (memory (export "memory") 1)
        (global $count (mut i32) (i32.const 0))
        (func $sleep (result i32)
          (if (call $reserve (i32.const {ARENA}) (i32.const {LEN})) (then unreachable))
          (call $suspend (i32.const {ARENA}) (i32.const {LEN})))
        {body})"#
    ))
}

#[derive(Clone)]
struct Counters {
    get: TypedFunc<i32, i32>,
    slots: [i32; 2],
    prepare: TypedFunc<(i32, i32, i32), i32>,
}

#[derive(Default)]
struct Host {
    counters: Option<Counters>,
    reserved: Option<[u32; 2]>,
}

fn reserve(mut caller: Caller<'_, Host>, arena: i32, len: i32) -> wasmtime::Result<i32> {
    let counters = caller.data().counters.clone().unwrap();
    let [need, frames] = counters.slots;
    let bytes = counters.get.call(&mut caller, need)? as u32;
    let count = counters.get.call(&mut caller, frames)? as u32;
    assert_eq!((arena as u32, len as u32), (ARENA, LEN));
    assert!(caller.data_mut().reserved.replace([bytes, count]).is_none());
    counters.prepare.call(&mut caller, (arena, len, 0))
}

struct Image {
    module: Module,
    companion: Option<(Module, Vec<u32>)>,
    map: RewindMap,
}

impl Image {
    fn new(engine: &Engine, bytes: &[u8], options: SynthesisOptions) -> Self {
        let map = RewindMap::extract(bytes).unwrap();
        assert_eq!(
            map.capture_globals(),
            Some([map.abi_global + 1, map.abi_global + 2])
        );
        assert_eq!(map.countdown_global, Some(map.abi_global + 3));
        let module = Module::new(engine, bytes).unwrap();
        let lazy = map.closures.iter().any(|e| e.kind == ClosureKind::Lazy);
        let companion = lazy.then(|| {
            let output = synthesize_companion(bytes, TargetOrdinals::All, &options).unwrap();
            if options.outline_above == OUTLINE_LIMIT {
                assert!(output.split_copies > 0 && output.outlined_functions > 0);
            }
            (Module::new(engine, output.bytes).unwrap(), output.ordinals)
        });
        Self {
            module,
            companion,
            map,
        }
    }

    fn instantiate(&self, store: &mut Store<Host>) -> wasmtime::Result<Instance> {
        let mut linker = Linker::new(store.engine());
        linker.func_wrap(abi::HOST_MODULE, abi::SLEEP_RESERVE_IMPORT, reserve)?;
        linker.func_wrap(interrupt::HOST_MODULE, interrupt::FATAL_IMPORT, || 0i32)?;
        let main = linker.instantiate(&mut *store, &self.module)?;
        let slots = &self.map.accessors[NumericType::I32 as usize].get_globals;
        let counters = Counters {
            slots: self
                .map
                .capture_globals()
                .unwrap()
                .map(|global| slots.iter().position(|&i| i == global).unwrap() as i32),
            get: main.get_typed_func(&mut *store, abi::GET_I32_EXPORT)?,
            prepare: main.get_typed_func(&mut *store, abi::PREPARE_SLEEP_EXPORT)?,
        };
        store.data_mut().counters = Some(counters);
        let Some((companion, ordinals)) = &self.companion else {
            return Ok(main);
        };
        linker.instance(&mut *store, abi::COMPANION_MAIN_MODULE, main)?;
        let memory = main.get_memory(&mut *store, "memory").unwrap();
        linker.define(&*store, "env", "memory", memory)?;
        let linked = linker.instantiate(&mut *store, companion)?;
        let copies = main
            .get_table(&mut *store, abi::COPIES_TABLE_EXPORT)
            .unwrap();
        for &ordinal in ordinals {
            let name = format!("{}{ordinal}", abi::COMPANION_COPY_EXPORT_PREFIX);
            let func = linked.get_func(&mut *store, &name).unwrap();
            copies.set(&mut *store, u64::from(ordinal), Ref::Func(Some(func)))?;
        }
        Ok(main)
    }

    fn check_capture(
        &self,
        memory: &[u8],
        counters: [u32; 2],
        reserved: Option<[u32; 2]>,
        frames: u32,
    ) {
        let walk = arena::walk(memory, ARENA, &self.map).unwrap();
        assert_eq!(walk.chunks_visited, 1);
        assert_eq!(walk.frames.len(), frames as usize);
        let read = |at: u32| u32::from_le_bytes(memory[at as usize..][..4].try_into().unwrap());
        let top = read(ARENA + header::TOP);
        let image = self.map.globals_payload_bytes + record::TRAILER_BYTES;
        let actual = top - ARENA - header::BYTES - chunk::BYTES - image;
        assert_eq!(counters, [actual, frames]);
        let pair = top - record::TRAILER_BYTES - 8;
        assert_eq!([read(pair), read(pair + 4)], counters);
        let sizes: Vec<_> = walk
            .frames
            .iter()
            .map(|frame| {
                let closure = &self.map.closures[frame.ordinal as usize];
                let layout = closure.layout_for_site(frame.site_id).unwrap();
                self.map.layouts[layout as usize].record_bytes
            })
            .collect();
        assert_eq!(actual, sizes.iter().sum::<u32>());
        // Only the last capture is an ordinary fork. The linked sleep hook
        // adds exactly one frame after the host observed its counters.
        if frames == 1 {
            assert_eq!(reserved, None);
            return;
        }
        let leaf = *sizes.last().unwrap();
        assert_eq!(reserved, Some([actual - leaf, frames - 1]));
    }

    fn run(&self, frames: &[u32]) -> wasmtime::Result<()> {
        let mut store = Store::new(self.module.engine(), Host::default());
        store.set_fuel(oracle::TRANSFORMED_FUEL)?;
        let mut main = self.instantiate(&mut store)?;
        main.get_typed_func::<(), ()>(&mut store, abi::ROOT_EXPORT)?
            .call(&mut store, ())?;
        for &count in frames {
            assert_eq!(mode(main, &mut store)?, Mode::Captured.value());
            let memory = main.get_memory(&mut store, "memory").unwrap();
            let snapshot = memory.data(&store).to_vec();
            let reserved = store.data_mut().reserved.take();
            self.check_capture(&snapshot, totals(&mut store)?, reserved, count);
            main = self.instantiate(&mut store)?;
            main.get_memory(&mut store, "memory")
                .unwrap()
                .write(&mut store, 0, &snapshot)?;
            main.get_typed_func::<i32, ()>(&mut store, abi::REWIND_EXPORT)?
                .call(&mut store, ARENA as i32)?;
            main.get_typed_func::<(), ()>(&mut store, abi::ROOT_EXPORT)?
                .call(&mut store, ())?;
        }
        assert_eq!(mode(main, &mut store)?, Mode::Normal.value());
        assert_eq!(totals(&mut store)?, [0, 0]);
        Ok(())
    }
}

fn mode(main: Instance, store: &mut Store<Host>) -> wasmtime::Result<u32> {
    let state = main.get_typed_func::<(), i32>(&mut *store, abi::STATE_EXPORT)?;
    Ok(state.call(store, ())? as u32)
}

fn totals(store: &mut Store<Host>) -> wasmtime::Result<[u32; 2]> {
    let counters = store.data().counters.clone().unwrap();
    let [need, frames] = counters.slots;
    Ok([
        counters.get.call(&mut *store, need)? as u32,
        counters.get.call(store, frames)? as u32,
    ])
}

const RECURSION: &str = r#"
    (type $step (func (param i32)))
    (table 1 funcref)
    (elem (i32.const 0) func $walk)
    (func $walk (param $d i32)
      (if (local.get $d)
        (then
          (if (i32.and (local.get $d) (i32.const 1))
            (then (call_indirect (type $step) (i32.sub (local.get $d) (i32.const 1)) (i32.const 0)))
            (else (call $walk (i32.sub (local.get $d) (i32.const 1)))))
          (if (i32.eq (local.get $d) (i32.const 1)) (then (drop (call $sleep)))))
        (else
          (drop (i32.add (i32.const 12) (call $sleep)))
          (drop (call $sleep)))))
    (func (export "_start")
      (call $walk (i32.const 3))
      (drop (call $suspend (i32.const 1024) (i32.const 32768))))"#;

#[test]
fn direct_and_indirect_recursion_track_effective_layouts_across_multiple_rewinds() {
    let engine = oracle::engine().transformed;
    for compact in [false, true] {
        let mut options = ProcessOptions::default();
        options.transform.compact_captures_up_to = if compact { u32::MAX } else { 0 };
        let output = process(&input(RECURSION), &options).unwrap();
        let image = Image::new(&engine, &output.bytes, SynthesisOptions::default());
        let walk = image
            .map
            .closures
            .iter()
            .find(|e| e.site_count == 5)
            .unwrap();
        assert_eq!(walk.compact, compact);
        assert_eq!(walk.kind, ClosureKind::Lazy);
        if !compact {
            assert_ne!(walk.site_layouts[3], walk.site_layouts[4]);
        }
        image.run(&[6, 6, 5, 1]).unwrap();
    }
}

const OUTLINE_LIMIT: u32 = 2_000;

#[test]
fn outlined_main_and_companion_use_the_same_counters() {
    let engine = oracle::engine().transformed;
    let mut options = ProcessOptions::default();
    options.interrupt.policy = Policy::Entry;
    options.transform.compact_captures_up_to = 0;
    // Spread sites between long runs so both the normal and the split
    // resume body can meet the requested threshold by outlining.
    let run = "(global.set $count (i32.add (global.get $count) (i32.const 1)))".repeat(80);
    let sites = format!("{run} (drop (call $sleep))").repeat(8);
    let source = input(&format!(
        r#"
        (func $work {sites}
          (if (i32.ne (global.get $count) (i32.const 640)) (then unreachable)))
        (func (export "_start")
          (call $work)
          (drop (call $suspend (i32.const 1024) (i32.const 32768))))"#
    ));
    let frames = [3, 3, 3, 3, 3, 3, 3, 3, 1];
    let lazy = process(&source, &options).unwrap();
    let split = SynthesisOptions {
        split_copies_above: 0,
        outline_above: OUTLINE_LIMIT,
    };
    Image::new(&engine, &lazy.bytes, split)
        .run(&frames)
        .unwrap();
    options.transform.split_copies_above = 0;
    options.transform.outline_above = OUTLINE_LIMIT;
    let eager = process(&source, &options).unwrap();
    let stats = eager.fork.unwrap();
    assert!(
        stats.normal_outlined_functions > 0 && stats.outlined_functions > 0,
        "{stats:?}"
    );
    let image = Image::new(&engine, &eager.bytes, SynthesisOptions::default());
    assert!(
        image
            .map
            .closures
            .iter()
            .any(|entry| matches!(entry.kind, ClosureKind::Eager { .. }) && entry.site_count == 8)
    );
    image.run(&frames).unwrap();
}

const EXCEPTIONS: &str = r#"
    (tag $jump (param i32))
    (tag $inner (param i32))
    (tag $unused (param i32))
    (func $escape (param $path i32)
      (drop (call $sleep))
      (if (i32.eq (local.get $path) (i32.const 2))
        (then (throw $inner (i32.const 42))))
      (throw $jump (i32.const 43)))
    (func $work (param $path i32)
      (block $shared (result i32)
        (if (i32.eqz (local.get $path)) (then (br $shared (i32.const 40))))
        (try_table (catch $jump $shared)
          (try_table (catch $unused $shared) (catch $inner $shared)
            (if (i32.eq (local.get $path) (i32.const 1))
              (then (br_table $shared $shared (i32.const 41) (i32.const 0))))
            (call $escape (local.get $path))))
        unreachable)
      (if (i32.ne (i32.add (i32.const 40) (local.get $path))) (then unreachable))
      (drop (call $sleep)))
    (func (export "_start")
      (call $work (i32.const 0))
      (call $work (i32.const 1))
      (call $work (i32.const 2))
      (call $work (i32.const 3))
      (drop (call $suspend (i32.const 1024) (i32.const 32768))))"#;

#[test]
fn shared_branches_bypass_catch_restores_and_longjmp_after_rewind_keeps_outer_counts() {
    let engine = oracle::engine().transformed;
    for (eager, split) in [(false, false), (true, false), (true, true)] {
        let mut options = ProcessOptions::default();
        options.transform.compact_captures_up_to = u32::MAX;
        if eager {
            options.transform.outline_above = 0;
        }
        if split {
            options.transform.split_copies_above = 0;
        }
        let output = process(&input(EXCEPTIONS), &options).unwrap();
        let image = Image::new(&engine, &output.bytes, SynthesisOptions::default());
        assert_eq!(image.companion.is_none(), eager);
        image.run(&[3, 3, 4, 3, 4, 3, 1]).unwrap();
    }
}

#[test]
fn try_parameters_results_and_exception_references_survive_trampolines() {
    let body = r#"
        (tag $jump (param i32))
        (func $throw
          (drop (call $sleep))
          (throw $jump (i32.const 17)))
        (func $catch
          (block $shared (result i32 exnref)
            i32.const 77
            (try_table (param i32) (result i32) (catch_ref $jump $shared)
              (call $throw))
            unreachable)
          drop
          (if (i32.ne (i32.const 17)) (then unreachable))
          (drop (block $all (result exnref)
            (try_table (catch_all_ref $all) (call $throw))
            unreachable))
          (block $any
            (try_table (catch_all $any) (call $throw))
            unreachable)
          (block $normal (result i32)
            (try_table (result i32) (catch $jump $normal)
              (try_table (catch $jump $normal) nop)
              (call $sleep)))
          (if (i32.ne (i32.const 1)) (then unreachable)))
        (func (export "_start")
          (call $catch)
          (drop (call $suspend (i32.const 1024) (i32.const 32768))))"#;
    let output = process(&input(body), &ProcessOptions::default()).unwrap();
    let image = Image::new(
        &oracle::engine().transformed,
        &output.bytes,
        SynthesisOptions::default(),
    );
    image.run(&[4, 4, 4, 3, 1]).unwrap();
}

#[test]
fn only_the_runtime_proc_sleep_reserve_import_opts_in() {
    let guest = |extra: &str| {
        let wat = format!(
            r#"(module {SUSPEND} {extra}
            (memory (export "memory") 1)
            (func (export "_start")
              (block $out
                (try_table (catch_all $out)
                  (drop (call $suspend (i32.const 1024) (i32.const 32768)))))))"#
        );
        transform(&module(&wat), &TransformOptions::default()).unwrap()
    };
    for unrelated in [
        "",
        r#"(import "env" "sleep_reserve" (func))"#,
        r#"(import "runtime_proc" "sleep_resume" (func))"#,
    ] {
        let original = guest(unrelated);
        let map = RewindMap::extract(&original.bytes).unwrap();
        assert!(map.capture_globals().is_none());
        assert!(map.saved_globals.is_empty());
        assert_eq!(map.layouts[0].record_bytes, record::TRAILER_BYTES);
        let function = map.closures[0].final_func_idx;
        let ops = common::operators(&original.bytes, function);
        assert!(!ops.iter().any(|op| op.starts_with("GlobalSet")));
        assert_eq!(ops.iter().filter(|op| op.starts_with("Block")).count(), 1);
        assert!(!has_preflight(&original.bytes));
    }
    let tracked = guest(RESERVE);
    assert!(has_preflight(&tracked.bytes));
    let map = RewindMap::extract(&tracked.bytes).unwrap();
    assert_eq!(map.layouts[0].record_bytes, record::TRAILER_BYTES + 16);
    assert_eq!(map.globals_payload_bytes, 8);
}

fn has_preflight(bytes: &[u8]) -> bool {
    for payload in wasmparser::Parser::new(0).parse_all(bytes) {
        if let wasmparser::Payload::ExportSection(reader) = payload.unwrap() {
            return reader
                .into_iter()
                .any(|e| e.unwrap().name == abi::PREPARE_SLEEP_EXPORT);
        }
    }
    false
}

#[test]
fn admission_includes_counter_globals_in_the_record_limit() {
    let lanes = (wafflify::MAX_RECORD_BYTES - record::TRAILER_BYTES) / 16;
    let globals = "(global (mut v128) (v128.const i64x2 0 0))".repeat(lanes as usize);
    // The original image, including its i64 and trailer, fits exactly.
    let wasm = module(&format!(
        r#"(module {SUSPEND} {RESERVE}
        {globals} (global (mut i64) (i64.const 1)) {})"#,
        common::PASS_ROOT
    ));
    let analysis = wafflify::analyze(&wasm, &wafflify::AnalyzeOptions::input(None)).unwrap();
    let Err(wafflify::TransformError::Rejected { rejections, .. }) =
        transform(&wasm, &TransformOptions::default())
    else {
        panic!("oversize globals image admitted");
    };
    assert_eq!(analysis.rejections, rejections);
    assert_eq!(rejections[0].rule, wafflify::admit::Rule::RecordTooLarge);
    assert!(
        rejections[0]
            .detail
            .contains(&(wafflify::MAX_RECORD_BYTES + 8).to_string())
    );
}

#[test]
fn saturated_counters_refuse_sleep_and_restore_the_callers_values() -> wasmtime::Result<()> {
    let source = input(
        r#"
        (func $hook
          (if (i32.eqz (call $reserve (i32.const 1024) (i32.const 32768)))
            (then (drop (call $suspend (i32.const 1024) (i32.const 32768))))))
        (func (export "_start") (call $hook))"#,
    );
    let output = process(&source, &ProcessOptions::default()).unwrap();
    let engine = oracle::engine().transformed;
    let image = Image::new(&engine, &output.bytes, SynthesisOptions::default());
    let mut store = Store::new(&engine, Host::default());
    store.set_fuel(oracle::TRANSFORMED_FUEL)?;
    let main = image.instantiate(&mut store)?;
    let set = main.get_typed_func::<(i32, i32), ()>(&mut store, abi::SET_I32_EXPORT)?;
    let previous = [u32::MAX - 2, u32::MAX];
    let slots = &image.map.accessors[NumericType::I32 as usize].set_globals;
    for (index, value) in image
        .map
        .capture_globals()
        .unwrap()
        .into_iter()
        .zip(previous)
    {
        let slot = slots.iter().position(|&global| global == index).unwrap();
        set.call(&mut store, (value as i32, slot as i32))?;
    }
    main.get_typed_func::<(), ()>(&mut store, abi::ROOT_EXPORT)?
        .call(&mut store, ())?;
    assert_eq!(store.data().reserved, Some([u32::MAX; 2]));
    assert_eq!(mode(main, &mut store)?, Mode::Normal.value());
    assert_eq!(totals(&mut store)?, previous);
    Ok(())
}

#[test]
fn lazy_replay_rejects_a_counter_increment_that_disagrees_with_the_saved_layout() {
    let source = input(r#"(func (export "_start") (drop (call $sleep)))"#);
    let mut output = transform(&source, &TransformOptions::default()).unwrap();
    let map = RewindMap::extract(&output.bytes).unwrap();
    let layout = map.closures[0].layout_for_site(0).unwrap();
    let bytes = map.layouts[layout as usize].record_bytes;
    let body = wasmparser::Parser::new(0)
        .parse_all(&output.bytes)
        .find_map(|payload| match payload.unwrap() {
            wasmparser::Payload::CodeSectionEntry(body) => Some(body),
            _ => None,
        })
        .unwrap();
    let offset = body
        .get_operators_reader()
        .unwrap()
        .into_iter_with_offsets()
        .find_map(|op| match op.unwrap() {
            (wasmparser::Operator::I32Const { value }, offset) if value == bytes as i32 => {
                Some(offset)
            }
            _ => None,
        })
        .unwrap();
    // Change only the positive constant's single LEB byte. The module
    // remains valid, but the recorded bytes would now be underestimated.
    assert!(bytes < 64);
    output.bytes[offset as usize + 1] = (bytes - 1) as u8;
    wasmparser::Validator::new()
        .validate_all(&output.bytes)
        .unwrap();
    let error = synthesize_companion(
        &output.bytes,
        TargetOrdinals::All,
        &SynthesisOptions::default(),
    )
    .err()
    .expect("mismatched increment");
    assert!(
        error.message.contains("capture tracking disagrees"),
        "{error}"
    );
}

/// Threads never sleep, so a supervised image that links the hooks keeps the layout of one that
/// does not: the countdown directly after the ABI revision, and no preflight.
#[test]
fn a_supervised_image_that_links_the_sleep_hooks_is_not_tracked() {
    let suspend = r#"(import "wafflify" "suspend""#;
    let source = include_str!("fixtures/threaded.wat");
    let linked = source.replacen(suspend, &format!("{RESERVE} {suspend}"), 1);
    assert_ne!(linked, source);
    let mut options = ProcessOptions::default();
    options.interrupt.profile = interrupt::Profile::Supervised;
    let output = process(&module(&linked), &options).unwrap();
    let map = RewindMap::extract(&output.bytes).unwrap();
    assert_eq!(map.capture_globals(), None);
    assert_eq!(map.countdown_global, Some(map.abi_global + 1));
    // The companion's binding check refuses a preflight that the map does not describe.
    synthesize_companion(
        &output.bytes,
        TargetOrdinals::All,
        &SynthesisOptions::default(),
    )
    .unwrap();
}
