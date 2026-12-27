//! Emit a module with no stack, data, or Rust references into concurrently writable memory.
//! The host owns the file and holds its lock throughout exchange. See contract.ts.
#![forbid(unsafe_code)]
mod merge;
mod pick;
mod step;

use std::io::{self, Write};
use wasm_encoder::{
    CodeSection, EntityType, ExportKind, ExportSection, FunctionSection, ImportSection, MemArg,
    MemArgTarget, MemoryType, Module, TypeSection,
    ValType::{I32, I64},
};

const PIECE_SHIFT: i32 = 14;
const PIECE: i32 = 1 << PIECE_SHIFT;
const BATCH: i32 = 1024;
const FILE_NOTES: u64 = BATCH as u64 * 4;
const STAGE: i32 = 16 * 1024;
const VECTOR: i32 = 16;
const _: () = assert!(FILE_NOTES + BATCH as u64 * 8 <= STAGE as u64);

// Function indices, in link order. Guest code sees neither exports nor imports.
const READ_HOME: u32 = 0;
const RAISE: u32 = 1;
const MARK: u32 = 2;
const WRITE: u32 = 3;
const PUT: u32 = 4;
const DIFFERS: u32 = 5;
const MERGE: u32 = 6;
const PICK: u32 = 7;
const EXCHANGE: u32 = 8;
const NOTE: u32 = 9;

fn at(offset: u64) -> MemArg {
    MemArg {
        offset,
        align: 0,
        target: MemArgTarget::Memory(0),
        ordering: None,
    }
}

fn module() -> Vec<u8> {
    let mut types = TypeSection::new();
    let mut imports = ImportSection::new();
    imports.import(
        "env",
        "memory",
        MemoryType {
            minimum: 0,
            maximum: Some(65536),
            memory64: false,
            shared: true,
            page_size_log2: None,
        },
    );
    for (index, name, args) in [
        (READ_HOME, "read", 3),
        (RAISE, "raise", 0),
        (MARK, "mark", 1),
        (WRITE, "write", 3),
    ] {
        types.ty().function(std::iter::repeat_n(I32, args), []);
        imports.import("home", name, EntityType::Function(index));
    }
    let mut functions = FunctionSection::new();
    let mut code = CodeSection::new();
    let mut exports = ExportSection::new();
    let scan = [I32, I32, I32, I32, I32, I32, I64, I32];
    let mut part = scan.to_vec();
    part.push(I32);
    for (index, params, result, name, body) in [
        (PUT, &[I32, I64, I64][..], &[][..], None, merge::put()),
        (DIFFERS, &[I32; 2], &[I32], None, merge::differs()),
        (MERGE, &[I32; 5], &[I32], Some("merge"), merge::bytes()),
        (PICK, &scan, &[I32], Some("pick"), pick::pieces()),
        (EXCHANGE, &part, &[I32], Some("exchange"), step::part()),
        (NOTE, &[I32; 4], &[], Some("note"), pick::note()),
    ] {
        types
            .ty()
            .function(params.iter().copied(), result.iter().copied());
        functions.function(index);
        code.function(&body);
        if let Some(name) = name {
            exports.export(name, ExportKind::Func, index);
        }
    }
    let mut wasm = Module::new();
    wasm.section(&types)
        .section(&imports)
        .section(&functions)
        .section(&exports)
        .section(&code);
    wasm.finish()
}

fn main() -> io::Result<()> {
    io::stdout().write_all(&module())
}

#[test]
fn exchange_on_real_shared_memories() {
    use std::process::{Command, Stdio};
    let bytes = module();
    println!("exchange module: {} bytes", bytes.len());
    let mut test = Command::new("bun")
        .arg("test.ts")
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    test.stdin.take().unwrap().write_all(&bytes).unwrap();
    assert!(test.wait().unwrap().success());
}
