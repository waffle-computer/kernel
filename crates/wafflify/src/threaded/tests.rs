//! The shapes are copied from the SDK fixture's linked and optimized bytes, reduced to the
//! operators the analysis reads. `real_sdk_fixture` reads the fixture itself.

extern crate std;

use super::{Placement, Reason, Shape, ShapeError, Template};
use crate::admit::Rule;
use alloc::string::String;
use alloc::vec::Vec;
use std::path::PathBuf;

/// `wasm-opt -Oz` output: constant addresses, the TLS base set before its address is pushed,
/// and `__wasi_thread_start_C` inlined so the start routine is a `call_indirect` in the root.
const OPTIMIZED: &str = include_str!("../../tests/fixtures/threaded.wat");

fn module(wat: &str) -> Vec<u8> {
    wat::parse_str(wat).expect("fixture parses")
}

fn analyze(bytes: &[u8]) -> Result<Shape, ShapeError> {
    let module = crate::module::scan_with_profile(
        bytes,
        crate::admit::Side::Input,
        crate::admit::Profile::Threaded,
    )?;
    let leaf = module
        .imports
        .iter()
        .position(|import| import.module == crate::abi::INTRINSIC_MODULE)
        .map_or(u32::MAX, |i| i as u32);
    let closure = super::Closure::compute(&module, leaf, crate::closure::Refinement::Canonical);
    super::analyze(module.threaded.as_ref().unwrap(), &module, &closure)
}

fn shape(wat: &str) -> Shape {
    analyze(&module(wat)).expect("threaded shape")
}

fn rejected(wat: &str) -> Reason {
    let input = module(wat);
    let mut options = crate::ProcessOptions::default();
    options.interrupt.profile = crate::interrupt::Profile::Supervised;
    assert!(matches!(
        crate::process(&input, &options),
        Err(crate::ProcessError::Fork(_))
    ));
    analyze(&input).expect_err("rejected").reason
}

/// Replaces exactly one occurrence, so a mutation can't silently miss.
fn edit(from: &str, to: &str) -> String {
    assert_eq!(OPTIMIZED.matches(from).count(), 1, "{from}");
    OPTIMIZED.replacen(from, to, 1)
}

#[test]
fn optimized_initializer_and_both_roots() {
    let shape = shape(OPTIMIZED);
    assert_eq!((shape.initial_pages, shape.maximum_pages), (2, 16));
    assert_eq!(shape.guard, 70000);
    let rodata = Placement {
        segment: 0,
        address: 65536,
        len: 4,
    };
    let tdata = Placement {
        segment: 1,
        address: 65600,
        len: 8,
    };
    assert_eq!(shape.placements, [rodata, tdata]);
    assert_eq!(shape.fills, [(65616, 64)]);
    let template = Template {
        placement: tdata,
        base: 1,
    };
    assert_eq!(shape.template, Some(template));
    assert_eq!(shape.dropped, [0]);
    // $copy_tls: pthread_create's copy of the template for a new thread.
    assert_eq!(shape.template_copies, [5]);
    assert!(shape.main.reaches_leaf);
    assert_eq!(shape.main.sites.len(), 1);
    let thread = shape.thread.as_ref().expect("a thread root");
    assert!(thread.root.reaches_leaf);
    assert_eq!((thread.stack_pointer, thread.tls_base), (0, 1));
    let [site] = thread.root.sites.as_slice() else {
        panic!("one thread-root site: {:?}", thread.root.sites);
    };
    assert!(*site > thread.prefix_end);
}

/// The linked form before `wasm-opt`: addresses relative to an immutable base global, and the
/// TLS template's address pushed before the base is set.
#[test]
fn linked_initializer_operand_order() {
    let linked = edit(
        "        i32.const 65600\n        global.set $tls\n        i32.const 65600\n",
        "        global.get $memory_base\n        i32.const 65600\n        i32.add\n        i32.const 65600\n        global.set $tls\n",
    )
    .replace(
        "          i32.const 70000\n          i32.const 0\n",
        "          global.get $memory_base\n          i32.const 70000\n          i32.add\n          i32.const 0\n",
    );
    let shape = shape(&linked);
    assert_eq!(shape.guard, 70000);
    assert_eq!(shape.template.map(|t| t.placement.address), Some(65600));
}

/// A module without the suspend import has the same shape and no sites.
#[test]
fn roots_without_a_leaf() {
    let plain = edit(
        r#"(import "wafflify" "suspend" (func $suspend (param i32 i32) (result i32)))"#,
        "(func $suspend (param i32 i32) (result i32) i32.const 0)",
    );
    let shape = shape(&plain);
    assert!(!shape.main.reaches_leaf && shape.main.sites.is_empty());
    let thread = shape.thread.expect("a thread root").root;
    assert!(!thread.reaches_leaf && thread.sites.is_empty());
}

const SPAWN: &str = r#"(import "wasi" "thread-spawn" (func (param i32) (result i32)))"#;

/// What `-pthread` links for a program that forks and has no `pthread_create`: a shared memory, and
/// neither the import that starts a thread nor the function in which one begins.
#[test]
fn a_program_that_never_starts_a_thread_has_one_root() {
    let entry = r#"(export "wasi_thread_start" (func $wasi_thread_start))"#;
    has_one_root(&edit(SPAWN, "").replace(entry, ""));
}

/// The linker drops the import when nothing reaches `pthread_create`, and keeps the exported entry.
#[test]
fn an_entry_for_threads_that_nobody_starts_is_no_root() {
    has_one_root(&edit(SPAWN, ""));
    let typed = edit(
        "(func $wasi_thread_start (param i32 i32)",
        "(func $wasi_thread_start (param i32 i32 i32)",
    );
    assert_eq!(
        rejected(&typed.replace(SPAWN, "")),
        Reason::RootSignature("wasi_thread_start")
    );
}

fn has_one_root(single: &str) {
    let shape = shape(single);
    assert!(shape.thread.is_none());
    assert!(shape.main.reaches_leaf);

    let mut options = crate::ProcessOptions::default();
    options.interrupt.profile = crate::interrupt::Profile::Supervised;
    let processed = crate::process(&module(single), &options).expect("process");
    let map = crate::rewind_map::RewindMap::extract(&processed.bytes).expect("rewind map");
    assert_eq!(map.thread_roots, None);
    assert!(
        map.start_fidx.is_some(),
        "its start function still fills the memory"
    );
}

/// The ordinary profile still rejects the threaded image.
#[test]
fn admission_unchanged() {
    let analysis =
        crate::analyze(&module(OPTIMIZED), &crate::AnalyzeOptions::input(None)).expect("analysis");
    let mut rules: Vec<Rule> = analysis.rejections.iter().map(|r| r.rule).collect();
    rules.sort_by_key(|rule| rule.name());
    rules.dedup();
    let expected = [
        Rule::PassiveData,
        Rule::SharedMemory,
        Rule::StartSection,
        Rule::Threads,
    ];
    assert_eq!(rules, expected);
}

#[test]
fn rejects_memory_and_data_shapes() {
    let unshared = edit("(memory 2 16 shared)", "(memory 2 16)");
    assert_eq!(rejected(&unshared), Reason::Memory);
    let active = edit(
        r#"(data $rodata "abcd")"#,
        r#"(data $rodata "abcd") (data (i32.const 8) "x")"#,
    );
    assert_eq!(rejected(&active), Reason::ActiveData);
    let no_start = edit("(start $init)", "");
    assert_eq!(rejected(&no_start), Reason::Start);
}

#[test]
fn rejects_initializer_effects() {
    let effect = edit(
        "        br 1\n",
        "        call $fork\n        drop\n        br 1\n",
    );
    assert_eq!(rejected(&effect), Reason::Initializer);
    let mutable = edit("        i32.const 65616\n", "        global.get $sp\n");
    assert_eq!(rejected(&mutable), Reason::NonConstantOperand);
    let unpublished = edit("        i32.const 2\n", "        i32.const 3\n");
    assert_eq!(rejected(&unpublished), Reason::Guard);
    let other_wait = edit(
        "      i32.const 70000\n      i32.const 1\n",
        "      i32.const 70004\n      i32.const 1\n",
    );
    assert_eq!(rejected(&other_wait), Reason::Guard);
    let guard_filled = edit("        i32.const 64\n", "        i32.const 8192\n");
    assert_eq!(rejected(&guard_filled), Reason::Guard);
}

#[test]
fn guard_is_in_the_initial_memory_and_selects_the_path() {
    // The memory has two pages. An aligned guard one word past the last slot cannot work.
    let beyond = OPTIMIZED.replace("i32.const 70000", "i32.const 131072");
    assert_eq!(rejected(&beyond), Reason::Guard);
    let ignored = edit(
        "          br_table",
        "          drop\n          i32.const 0\n          br_table",
    );
    assert_eq!(rejected(&ignored), Reason::Guard);
}

#[test]
fn rejects_segment_layouts() {
    let partial = edit(
        "        i32.const 4\n        memory.init $rodata\n",
        "        i32.const 3\n        memory.init $rodata\n",
    );
    assert_eq!(rejected(&partial), Reason::Segment(0));
    let overlap = edit("        i32.const 65616\n", "        i32.const 65604\n");
    assert_eq!(rejected(&overlap), Reason::Overlap);
    let moved = edit(
        "        i32.const 65600\n        i32.const 0\n        i32.const 8\n",
        "        i32.const 65608\n        i32.const 0\n        i32.const 8\n",
    );
    assert_eq!(rejected(&moved), Reason::Template);
    let template_dropped = edit(
        "    data.drop $rodata)",
        "    data.drop $rodata\n    data.drop $tdata)",
    );
    assert_eq!(rejected(&template_dropped), Reason::Drops);
}

#[test]
fn rejects_later_segment_changes() {
    let dropped = edit(
        "    call $fork)\n  (func $copy_tls",
        "    data.drop $rodata\n    call $fork)\n  (func $copy_tls",
    );
    assert_eq!(rejected(&dropped), Reason::DropOutsideStart(4));
    let reinit = edit("    memory.init $tdata)", "    memory.init $rodata)");
    assert_eq!(rejected(&reinit), Reason::InitOutsideStart(5));
}

#[test]
fn rejects_roots() {
    let no_command = edit(r#"(export "_start" (func $_start))"#, "");
    assert_eq!(rejected(&no_command), Reason::MissingRoot("_start"));
    let missing = edit(
        r#"(export "wasi_thread_start" (func $wasi_thread_start))"#,
        "",
    );
    assert_eq!(rejected(&missing), Reason::MissingRoot("wasi_thread_start"));
    let signature = edit(
        "(func $wasi_thread_start (param i32 i32)",
        "(func $wasi_thread_start (param i32 i32 i32)",
    );
    assert_eq!(
        rejected(&signature),
        Reason::RootSignature("wasi_thread_start")
    );
    let prefix = edit(
        "    i32.load offset=4\n    global.set $tls\n",
        "    i32.load offset=4\n    global.set $sp\n",
    );
    assert_eq!(rejected(&prefix), Reason::ThreadPrefix);
}

#[test]
fn requires_supervision_and_one_typed_spawn() {
    assert_eq!(rejected(&edit(SPAWN, &SPAWN.repeat(2))), Reason::Spawn);
    assert_eq!(
        rejected(&edit(SPAWN, &SPAWN.replace("param i32", "param i64"))),
        Reason::Spawn
    );
    assert_eq!(
        rejected(&edit(
            "(start $init)",
            "(start $init) (export \"again\" (func $init))"
        )),
        Reason::ReenteredStart
    );
    assert!(crate::process(&module(OPTIMIZED), &crate::ProcessOptions::default()).is_err());
}

#[test]
fn ordinary_rules_still_apply_to_threaded_fork() {
    let mut options = crate::ProcessOptions::default();
    options.interrupt.profile = crate::interrupt::Profile::Supervised;
    for wat in [
        edit(
            "(table 2 2 funcref)",
            "(table (export \"mutable\") 2 2 funcref)",
        ),
        edit(
            "    call $main",
            "    i32.const 0 ref.null func table.set 0 call $main",
        ),
        edit(
            "(global $sp",
            "(import \"other\" \"run\" (func)) (global $sp",
        ),
        edit(r#""env" "memory""#, r#""bad" "memory""#),
        edit("    call $main", "    return_call $_start call $main"),
    ] {
        assert!(matches!(
            crate::process(&module(&wat), &options),
            Err(crate::ProcessError::Fork(_))
        ));
    }
}

/// Reads the fixture `tools/wafflify-threaded-fixture.ts` built in `WAFFLIFY_THREADED_FIXTURE`.
fn fixture(name: &str) -> Vec<u8> {
    let directory = std::env::var_os("WAFFLIFY_THREADED_FIXTURE")
        .expect("set WAFFLIFY_THREADED_FIXTURE to the fixture directory");
    std::fs::read(PathBuf::from(directory).join(name)).expect("fixture module")
}

/// Checks one build of the real fixture and returns its shape.
fn real_shape(name: &str) -> Shape {
    let bytes = fixture(name);
    let admission = crate::analyze(&bytes, &crate::AnalyzeOptions::input(None)).expect("analysis");
    assert!(
        admission
            .rejections
            .iter()
            .any(|r| r.rule == Rule::SharedMemory)
    );
    let mut options = crate::ProcessOptions::default();
    options.interrupt.profile = crate::interrupt::Profile::Supervised;
    let result = crate::process(&bytes, &options).unwrap_or_else(|error| panic!("{name}: {error}"));
    assert_eq!(result.cutoff_breaches, 0);
    assert!(result.interrupt.waits > 0);
    assert!(result.fork.is_some());
    let shape = analyze(&bytes).unwrap_or_else(|error| panic!("{name}: {error:?}"));
    std::eprintln!("{name}: {shape:#?}");
    let template = shape.template.expect("a TLS template");
    assert!(!shape.dropped.contains(&template.placement.segment));
    assert_eq!(shape.dropped.len() + 1, shape.placements.len());
    assert!(
        !shape.template_copies.is_empty(),
        "pthread_create copies the template"
    );
    let threads = shape.thread.as_ref().expect("a thread root");
    assert_eq!(threads.tls_base, template.base);
    // `_start` reaches fork only through `__main_void`. The thread root reaches it only through
    // the start routine: `__wasi_thread_start_C` when linked, its `call_indirect` once inlined.
    assert!(shape.main.reaches_leaf && shape.main.sites.len() == 1);
    let thread = &threads.root;
    assert!(thread.reaches_leaf && thread.sites.len() == 1);
    assert!(thread.sites[0] > threads.prefix_end);
    shape
}

#[test]
#[ignore = "needs WAFFLIFY_THREADED_FIXTURE from tools/wafflify-threaded-fixture.ts"]
fn real_sdk_fixture() {
    let linked = real_shape("linked.wasm");
    let optimized = real_shape("optimized.wasm");
    assert_eq!(linked.placements, optimized.placements);
    assert_eq!(linked.fills, optimized.fills);
    assert_eq!(linked.guard, optimized.guard);
    assert_eq!(linked.template, optimized.template);
    assert_eq!(linked.dropped, optimized.dropped);
}
