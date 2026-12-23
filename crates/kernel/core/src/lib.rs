//! Calls of the kernel, on the tables that every Worker shares. One instance per Worker, without state of its own: who is
//! calling comes with every call, and everything else is in the tables.
#![no_std]
#![feature(asm_experimental_arch, stdarch_wasm_atomic_wait)]

mod area;
mod at;
mod calls;
mod change;
mod create;
mod ends;
mod files;
mod host;
#[allow(dead_code)]
mod layout;
mod locked;
mod path;
mod pipes;
mod processes;
mod reads;
mod signals;
mod stat;
mod table;

/// A panic is a trap. The host then treats this Worker as lost.
#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

// Rust has no way to return more than one value, so this small function loads what `stat_into` found: inode, mode, user, group,
// links and device in three pairs, then the size and the three times in nanoseconds. After an error they mean nothing.
core::arch::global_asm!(
    ".functype stat_into (i32, i32, i32, i32, v128, v128, v128, v128) -> (i32)",
    ".globl stat",
    ".type stat, @function",
    "stat:",
    ".functype stat (i32, i32, i32, i32, v128, v128, v128, v128) -> (i32, i64, i64, i64, i64, i64, i64, i64)",
    ".local i32",
    "local.get 0",
    "local.get 1",
    "local.get 2",
    "local.get 3",
    "local.get 4",
    "local.get 5",
    "local.get 6",
    "local.get 7",
    "call stat_into",
    "local.tee 8",
    "i32.const 0",
    "local.get 8",
    "i32.const 0",
    "i32.lt_s",
    "i32.select",
    // Any place with enough bytes behind it will do then.
    "local.get 8",
    "i32.const 0",
    "local.get 8",
    "i32.const 0",
    "i32.gt_s",
    "i32.select",
    "local.tee 8",
    "i64.load 0",
    "local.get 8",
    "i64.load 8",
    "local.get 8",
    "i64.load 16",
    "local.get 8",
    "i64.load 24",
    "local.get 8",
    "i64.load 32",
    "local.get 8",
    "i64.load 40",
    "local.get 8",
    "i64.load 48",
    "end_function",
    ".export_name stat, stat",
);

// The same for the calls that can wait. The first result is what they answer and the second the wake word to wait for, or where
// bytes are. A pipe's two are in `pipes.rs`, and `wait` adds the status of the child.
macro_rules! several {
    ($name:literal, $into:literal, $gives:literal, $($more:literal),*) => {
        core::arch::global_asm!(
            concat!(".functype ", $into, " (i32, i32, i32) -> (i32)"),
            concat!(".globl ", $name),
            concat!(".type ", $name, ", @function"),
            concat!($name, ":"),
            concat!(".functype ", $name, " (i32, i32, i32) -> (", $gives, ")"),
            "local.get 0",
            "local.get 1",
            "local.get 2",
            concat!("call ", $into),
            "local.tee 0",
            "i32.load 0",
            $("local.get 0", concat!("i32.load ", $more),)*
            "end_function",
            concat!(".export_name ", $name, ", ", $name),
        );
    };
}
several!("read", "read_begin", "i32, i32, i32, i32", "4", "8", "12");
several!("write", "write_begin", "i32, i32, i32, i32", "4", "8", "12");
several!("read_file", "file_begin", "i32, i32, i32, i32", "4", "8", "12");

// 64 bytes of a ring. The part beside a program asks only for places that `read` has told it.
core::arch::global_asm!(
    ".globl take_bytes",
    ".type take_bytes, @function",
    "take_bytes:",
    ".functype take_bytes (i32) -> (v128, v128, v128, v128)",
    "local.get 0",
    "v128.load 0:p2align=0",
    "local.get 0",
    "v128.load 16:p2align=0",
    "local.get 0",
    "v128.load 32:p2align=0",
    "local.get 0",
    "v128.load 48:p2align=0",
    "end_function",
    ".export_name take_bytes, take_bytes",
);
core::arch::global_asm!(
    ".functype wait_into (i32, i32, i32, i32) -> (i32)",
    ".globl wait",
    ".type wait, @function",
    "wait:",
    ".functype wait (i32, i32, i32, i32) -> (i32, i32, i32)",
    "local.get 0",
    "local.get 1",
    "local.get 2",
    "local.get 3",
    "call wait_into",
    "local.tee 0",
    "i32.load 0",
    "local.get 0",
    "i32.load 4",
    "local.get 0",
    "i32.load 8",
    "end_function",
    ".export_name wait, wait",
);
