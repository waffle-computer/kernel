//! Five calls of the kernel, on the tables that every Worker shares. One instance per Worker, without state of its own: who is
//! calling comes with every call, and everything else is in the tables.
#![no_std]
#![feature(asm_experimental_arch, stdarch_wasm_atomic_wait)]

mod area;
mod calls;
mod change;
mod create;
mod files;
#[allow(dead_code)]
mod layout;
mod path;
mod stat;
mod table;

/// A panic is a trap. The host then treats this Worker as lost.
#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

// Rust has no way to return more than one value, so this small function loads what `stat_into` left in the caller's area:
// inode, mode, user, group, links and device in three pairs, then size, access, change and status times.
core::arch::global_asm!(
    ".functype stat_into (i32, i32, i32, i32, v128, v128, v128, v128) -> (i32)",
    ".globl stat",
    ".type stat, @function",
    "stat:",
    ".functype stat (i32, i32, i32, i32, v128, v128, v128, v128) -> (i32, i64, i64, i64, f64, f64, f64, f64)",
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
    "local.get 0",
    "i32.const 16",
    "i32.shr_u",
    "i32.const {last}",
    "i32.and",
    "i32.const {bytes}",
    "i32.mul",
    "i32.const {out}",
    "i32.add",
    "local.tee 8",
    "i64.load 0",
    "local.get 8",
    "i64.load 8",
    "local.get 8",
    "i64.load 16",
    "local.get 8",
    "f64.load 24",
    "local.get 8",
    "f64.load 32",
    "local.get 8",
    "f64.load 40",
    "local.get 8",
    "f64.load 48",
    "end_function",
    ".export_name stat, stat",
    last = const layout::area::COUNT - 1,
    bytes = const layout::area::BYTES,
    out = const layout::area::START + layout::area::OUT,
);
