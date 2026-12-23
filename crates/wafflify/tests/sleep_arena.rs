//! Drive the generated sleep preflight against the ordinary ABI 2 chunk helpers.

use wafflify::abi::{self, Mode, chunk, header, record};
use wafflify::arena::{MAX_WALK_CHUNKS, MAX_WALK_FRAMES};
use wafflify::runtime::{self, Levers, PAGE_BYTES, PassFunctions, PassGlobals, Shared, TypeTable};
use wasm_encoder::{
    BlockType, CodeSection, ConstExpr, ExportKind, ExportSection, Function, FunctionSection,
    GlobalSection, GlobalType, Instruction, MemorySection, MemoryType, Module, TypeSection,
    ValType::I32,
};
use wasmtime::{Engine, Instance, Memory, Store, TypedFunc, Val};

const ARENA: u32 = 1024;
const LEN: u32 = 64;
const NEED: u32 = 0;
const FRAMES: u32 = 1;
const GLOBALS: u32 = 4;
const GLOBALS_BYTES: u32 = GLOBALS * 4 + record::TRAILER_BYTES;
const LEAF: u32 = 32_760;
const CALLER: u32 = 32_728;
const MIN_USABLE: u32 = 65_504;
const MAX_PAGES: u64 = 65_536;
const POLICY: i32 = 4;
const ENOMEM: i32 = -48;
const EINVAL: i32 = -28;

// Two frames, with the caller's record length taken from the tracked byte count.
// The generated root adds the actual globals record and runs the same entry on
// rewind, so a misplaced record or a corrupt previous link fails the round trip.
fn entry(shared: &Shared, leaf_bytes: u32) -> Function {
    let f = shared.functions;
    let mut body = Function::new([]);
    let instructions = [
        Instruction::GlobalGet(shared.globals.mode),
        Instruction::I32Const(Mode::Rewind.value() as i32),
        Instruction::I32Eq,
        Instruction::If(BlockType::Empty),
        Instruction::I32Const(1),
        Instruction::GlobalGet(NEED),
        Instruction::Call(f.pop),
        Instruction::Drop,
        Instruction::I32Const(0),
        Instruction::I32Const(leaf_bytes as i32),
        Instruction::Call(f.pop),
        Instruction::Drop,
        Instruction::End,
        Instruction::I32Const(ARENA as i32),
        Instruction::I32Const(LEN as i32),
        Instruction::Call(f.leaf),
        Instruction::If(BlockType::Empty),
        Instruction::Return,
        Instruction::End,
        Instruction::I32Const(0),
        Instruction::I32Const(0),
        Instruction::I32Const(leaf_bytes as i32),
        Instruction::Call(f.push),
        Instruction::Drop,
        Instruction::I32Const(0),
        Instruction::I32Const(1),
        Instruction::GlobalGet(NEED),
        Instruction::Call(f.push),
        Instruction::Drop,
        Instruction::End,
    ];
    for instruction in instructions {
        body.instruction(&instruction);
    }
    body
}

fn module(minimum: u64, maximum: u64, largest: u32) -> Vec<u8> {
    let levers = Levers::default();
    let f = PassFunctions::after(1, &levers);
    let g = PassGlobals::after(GLOBALS);
    let shared = Shared::new(levers, g, f, TypeTable::empty(0));
    let saved = (0..GLOBALS)
        .map(|i| (i, wasmparser::ValType::I32))
        .collect::<Vec<_>>();
    let mut types = TypeSection::new();
    let mut functions = FunctionSection::new();
    let mut code = CodeSection::new();
    for (params, results, body) in [
        (0, 0, entry(&shared, largest)),
        (2, 1, runtime::leaf(&shared)),
        (
            0,
            0,
            runtime::root(&shared, 0, None, &[], &[], &saved).unwrap(),
        ),
        (1, 0, runtime::rewind(&shared)),
        (0, 1, runtime::getter(g.mode)),
        (0, 1, runtime::getter(g.arena)),
        (1, 0, runtime::grow(&shared, largest)),
        (0, 0, runtime::pop_chunk(&shared)),
        (3, 1, runtime::push(&shared)),
        (2, 1, runtime::pop(&shared)),
        (
            3,
            1,
            runtime::prepare_sleep(NEED, FRAMES, largest, GLOBALS_BYTES),
        ),
    ] {
        functions.function(types.len());
        types.ty().function(vec![I32; params], vec![I32; results]);
        code.function(&body);
    }
    let mut memories = MemorySection::new();
    memories.memory(MemoryType {
        minimum,
        maximum: Some(maximum),
        memory64: false,
        shared: false,
        page_size_log2: None,
    });
    let mut globals = GlobalSection::new();
    for _ in 0..g.abi {
        globals.global(
            GlobalType {
                val_type: I32,
                mutable: true,
                shared: false,
            },
            &ConstExpr::i32_const(0),
        );
    }
    let mut exports = ExportSection::new();
    exports.export("memory", ExportKind::Memory, 0);
    exports.export("need", ExportKind::Global, NEED);
    exports.export("frames", ExportKind::Global, FRAMES);
    exports.export("prepare", ExportKind::Func, f.layouts);
    exports.export(abi::ROOT_EXPORT, ExportKind::Func, f.root);
    exports.export(abi::REWIND_EXPORT, ExportKind::Func, f.rewind);
    exports.export(abi::STATE_EXPORT, ExportKind::Func, f.state);
    let mut module = Module::new();
    module
        .section(&types)
        .section(&functions)
        .section(&memories)
        .section(&globals)
        .section(&exports)
        .section(&code);
    module.finish()
}

struct Fixture {
    store: Store<()>,
    instance: Instance,
    memory: Memory,
    prepare: TypedFunc<(u32, u32, i32), i32>,
}

impl Fixture {
    fn new(minimum: u64, maximum: u64, largest: u32) -> Self {
        let engine = Engine::default();
        let module = wasmtime::Module::new(&engine, module(minimum, maximum, largest)).unwrap();
        let mut store = Store::new(&engine, ());
        let instance = Instance::new(&mut store, &module, &[]).unwrap();
        let memory = instance.get_memory(&mut store, "memory").unwrap();
        let prepare = instance.get_typed_func(&mut store, "prepare").unwrap();
        Self {
            store,
            instance,
            memory,
            prepare,
        }
    }

    fn track(&mut self, need: u32, frames: u32) {
        for (name, value) in [("need", need), ("frames", frames)] {
            let global = self.instance.get_global(&mut self.store, name).unwrap();
            global.set(&mut self.store, Val::I32(value as i32)).unwrap();
        }
    }

    fn pages(&self) -> u64 {
        self.memory.size(&self.store)
    }

    fn word(&self, address: u32) -> u32 {
        let mut bytes = [0; 4];
        self.memory
            .read(&self.store, address as usize, &mut bytes)
            .unwrap();
        u32::from_le_bytes(bytes)
    }

    fn write(&mut self, address: u32, value: u32) {
        self.memory
            .write(&mut self.store, address as usize, &value.to_le_bytes())
            .unwrap();
    }

    fn unchanged(&mut self, arena: u32, len: u32, max_missing: i32, expected: i32) {
        let before = self.memory.data(&self.store).to_vec();
        let result = self
            .prepare
            .call(&mut self.store, (arena, len, max_missing))
            .unwrap();
        assert_eq!(result, expected);
        assert!(self.memory.data(&self.store) == before, "memory changed");
    }

    fn grow(&mut self, max_missing: i32, pages: u64) {
        let result = self
            .prepare
            .call(&mut self.store, (ARENA, LEN, max_missing))
            .unwrap();
        assert_eq!(result, 0);
        assert_eq!(self.pages(), pages);
    }

    fn round_trip(&mut self) {
        let root = self
            .instance
            .get_typed_func::<(), ()>(&mut self.store, abi::ROOT_EXPORT)
            .unwrap();
        let rewind = self
            .instance
            .get_typed_func::<u32, ()>(&mut self.store, abi::REWIND_EXPORT)
            .unwrap();
        let state = self
            .instance
            .get_typed_func::<(), u32>(&mut self.store, abi::STATE_EXPORT)
            .unwrap();
        let pages = self.pages();
        root.call(&mut self.store, ()).unwrap();
        assert_eq!(
            state.call(&mut self.store, ()).unwrap(),
            Mode::Captured.value()
        );
        assert_eq!(self.pages(), pages);
        rewind.call(&mut self.store, ARENA).unwrap();
        root.call(&mut self.store, ()).unwrap();
        assert_eq!(
            state.call(&mut self.store, ()).unwrap(),
            Mode::Normal.value()
        );
    }
}

#[test]
fn shortened_final_spare_needs_a_second_chunk_for_the_globals_image() {
    let mut run = Fixture::new(MAX_PAGES - 2, MAX_PAGES, LEAF);
    run.track(CALLER, 1);
    assert_eq!(LEAF + CALLER + GLOBALS_BYTES, MIN_USABLE + 8);
    run.grow(2, MAX_PAGES);
    let last = u32::MAX - PAGE_BYTES + 1;
    assert_eq!(run.word(ARENA + header::SPARE_HEAD), last);
    assert_eq!(run.word(last + chunk::CAPACITY), PAGE_BYTES - chunk::BYTES);
    assert_eq!(run.word(last + chunk::NEXT_SPARE), last - PAGE_BYTES);
    assert_eq!(run.word(last - PAGE_BYTES + chunk::CAPACITY), PAGE_BYTES);
    assert_eq!(run.word(ARENA + header::GENERATION), 0);
    run.round_trip();
    assert_eq!(run.word(ARENA + header::TOP_CHUNK_BASE), last - PAGE_BYTES);
    assert_eq!(
        run.word(ARENA + header::TOP),
        last - PAGE_BYTES + chunk::BYTES + GLOBALS_BYTES
    );
    // Both spares returned by rewind are accepted in a full memory. A later
    // ordinary fork can reuse them with no further allocation.
    run.grow(0, MAX_PAGES);
    run.round_trip();
    run.round_trip();
    assert_eq!(run.word(ARENA + header::GENERATION), 3);
}

#[test]
fn first_chunk_and_spare_boundaries_are_inclusive() {
    let mut run = Fixture::new(1, 3, LEAF);
    let exact = header::BYTES + chunk::BYTES + LEAF + GLOBALS_BYTES;
    run.unchanged(0, runtime::MIN_ARENA_BYTES, 0, ENOMEM);
    run.unchanged(ARENA, exact, 0, 0);
    run.unchanged(ARENA, exact - 1, 0, ENOMEM);
    run.track(MIN_USABLE - LEAF - GLOBALS_BYTES, 1);
    run.grow(1, 2);
    run.unchanged(ARENA, LEN, 0, 0);
    run.track(CALLER, 1);
    run.unchanged(ARENA, LEN, 0, ENOMEM);
    run.grow(1, 3);
    run.unchanged(ARENA, LEN, 0, 0);
}

#[test]
fn full_spares_leave_strictly_less_than_one_record_free() {
    let mut run = Fixture::new(1, 7, LEAF);
    run.grow(1, 2);
    // The total fits the guaranteed fill of four spares plus one final
    // spare exactly. Rounding the fill down by one would refuse this call.
    let exact = 4 * (MIN_USABLE - LEAF + 1) + MIN_USABLE;
    let need = exact - LEAF - GLOBALS_BYTES;
    run.track(need, 5);
    run.grow(POLICY, 6);
    run.track(need + 4, 5);
    run.unchanged(ARENA, LEN, 0, ENOMEM);
    run.grow(1, 7);
}

#[test]
fn denied_growth_never_partially_allocates_or_initializes() {
    // There is space for one of the two spares, so a loop of individual
    // memory.grow instructions would leak a page on failure.
    let mut run = Fixture::new(1, 2, LEAF);
    run.track(CALLER, 1);
    run.unchanged(ARENA, LEN, POLICY, ENOMEM);
    run.track(0, 0);
    run.grow(POLICY, 2);
    run.track(CALLER, 1);
    run.unchanged(ARENA, LEN, POLICY, ENOMEM);
}

#[test]
fn policy_limits_only_missing_chunks_in_the_modules_record_class() {
    let largest = runtime::MAX_RECORD_BYTES;
    let mut run = Fixture::new(1, 100, largest);
    let pages = u64::from(runtime::chunk_pages(largest));
    assert_eq!(pages, 17);
    run.track(largest * 3, 3);
    run.unchanged(ARENA, LEN, POLICY, ENOMEM);
    run.track(largest * 2, 2);
    run.unchanged(ARENA, LEN, -1, ENOMEM);
    run.grow(POLICY, 1 + 4 * pages);
    run.track(largest * 3, 3);
    run.grow(1, 1 + 5 * pages);
    run.unchanged(ARENA, LEN, 0, 0);
}

#[test]
fn invalid_or_saturated_inputs_fail_before_writing() {
    let mut run = Fixture::new(1, MAX_PAGES, LEAF);
    for (arena, len) in [
        (ARENA + 1, LEN),
        (ARENA, runtime::MIN_ARENA_BYTES - 1),
        (ARENA, PAGE_BYTES - ARENA + 1),
        (PAGE_BYTES, LEN),
        (u32::MAX - 15, LEN),
        (ARENA, u32::MAX),
    ] {
        run.unchanged(arena, len, POLICY, EINVAL);
    }
    for (need, frames) in [
        (u32::MAX, 1),
        (u32::MAX - LEAF, 1),
        (0, u32::MAX),
        (0, u32::MAX - 1),
        (0, MAX_WALK_FRAMES as u32),
        (u32::MAX - LEAF - GLOBALS_BYTES, MAX_WALK_CHUNKS as u32 - 2),
    ] {
        run.track(need, frames);
        run.unchanged(ARENA, LEN, i32::MAX, ENOMEM);
    }
}

#[test]
fn existing_header_is_checked_even_when_no_spares_are_needed() {
    let mut run = Fixture::new(1, 4, LEAF);
    run.track(CALLER, 1);
    run.grow(POLICY, 3);
    for offset in [
        header::MAGIC,
        header::ABI_REVISION,
        header::FIRST_CHUNK_BASE,
        header::FIRST_CHUNK_CAPACITY,
        header::BYTES + chunk::CAPACITY,
        header::BYTES + chunk::PREVIOUS_BASE,
        header::BYTES + chunk::PREVIOUS_TOP,
        header::GENERATION,
    ] {
        let original = run.word(ARENA + offset);
        run.write(ARENA + offset, u32::MAX);
        run.unchanged(ARENA, LEN, POLICY, EINVAL);
        run.write(ARENA + offset, original);
    }
    run.track(0, 0);
    run.unchanged(ARENA, PAGE_BYTES, POLICY, EINVAL);
}

#[test]
fn spares_must_be_mapped_disjoint_and_acyclic() {
    let mut run = Fixture::new(1, 8, LEAF);
    run.track(LEAF * 2, 2);
    run.grow(POLICY, 4);
    let head = PAGE_BYTES * 3;
    let middle = PAGE_BYTES * 2;
    let tail = PAGE_BYTES;
    assert_eq!(run.word(ARENA + header::SPARE_HEAD), head);
    for (address, bad) in [
        (ARENA + header::SPARE_HEAD, head + 1),
        (ARENA + header::SPARE_HEAD, PAGE_BYTES * 4),
        (ARENA + header::SPARE_HEAD, u32::MAX - 15),
        (head + chunk::CAPACITY, PAGE_BYTES - chunk::BYTES - 1),
        (head + chunk::CAPACITY, PAGE_BYTES + 1),
        (head + chunk::CAPACITY, u32::MAX),
        (tail + chunk::CAPACITY, PAGE_BYTES + 1),
        (head + chunk::NEXT_SPARE, head),
        (middle + chunk::NEXT_SPARE, head),
        (tail + chunk::NEXT_SPARE, head),
    ] {
        let original = run.word(address);
        run.write(address, bad);
        run.unchanged(ARENA, LEN, POLICY, EINVAL);
        run.write(address, original);
    }
    // A spare straddling the arena, with an otherwise valid header.
    run.write(16 + chunk::CAPACITY, PAGE_BYTES);
    run.write(ARENA + header::SPARE_HEAD, 16);
    run.unchanged(ARENA, LEN, POLICY, EINVAL);
}

#[test]
fn unordered_spares_check_the_whole_required_prefix_only() {
    let mut run = Fixture::new(1, 4, LEAF);
    run.track(LEAF * 2, 2);
    run.grow(POLICY, 4);
    let head = PAGE_BYTES * 3;
    let second = PAGE_BYTES;
    let third = PAGE_BYTES * 2;
    run.write(head + chunk::NEXT_SPARE, second);
    run.write(second + chunk::NEXT_SPARE, third);
    run.write(third + chunk::NEXT_SPARE, 0);
    run.unchanged(ARENA, LEN, 0, 0);

    // The third spare intersects the first but not its immediate predecessor.
    let overlapping = third + abi::STATIC_ARENA_ALIGN;
    run.write(second + chunk::NEXT_SPARE, overlapping);
    run.write(overlapping + chunk::CAPACITY, PAGE_BYTES);
    run.unchanged(ARENA, LEN, 0, EINVAL);
    run.track(CALLER, 1);
    run.unchanged(ARENA, LEN, 0, 0);
}
