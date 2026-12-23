//! Words of the tables that every Worker shares. An address is a byte offset into the module's only memory. A wrong one
//! can at worst hit another table or trap, so whoever follows a number that another Worker may be changing masks it first.
use core::arch::wasm32::v128;
use core::sync::atomic::{AtomicI32, Ordering::SeqCst};

pub type At = u32;

/// A plain load or store, as `words[at]` is in TypeScript. Volatile, because other Workers may write the word, and the
/// compiler must neither repeat the access nor leave it out.
#[inline(always)]
pub fn get(at: At) -> i32 {
    unsafe { (at as *const i32).read_volatile() }
}
#[inline(always)]
pub fn put(at: At, value: i32) {
    unsafe { (at as *mut i32).write_volatile(value) }
}
#[inline(always)]
pub fn get_float(at: At) -> f64 {
    unsafe { (at as *const f64).read_volatile() }
}
#[inline(always)]
pub fn put_float(at: At, value: f64) {
    unsafe { (at as *mut f64).write_volatile(value) }
}
/// Two words of a table that belong together, such as a time.
#[inline(always)]
pub fn get_pair(at: At) -> i64 {
    unsafe { (at as *const i64).read_volatile() }
}
#[inline(always)]
pub fn put_pair(at: At, value: i64) {
    unsafe { (at as *mut i64).write_volatile(value) }
}
#[inline(always)]
pub fn get_long(at: At) -> u64 {
    unsafe { (at as *const u64).read_unaligned() }
}
#[inline(always)]
pub fn put_long(at: At, value: u64) {
    unsafe { (at as *mut u64).write_unaligned(value) }
}
#[inline(always)]
pub fn get_unaligned(at: At) -> u32 {
    unsafe { (at as *const u32).read_unaligned() }
}
#[inline(always)]
pub fn byte(at: At) -> u8 {
    unsafe { (at as *const u8).read_volatile() }
}
#[inline(always)]
pub fn put_byte(at: At, value: u8) {
    unsafe { (at as *mut u8).write_volatile(value) }
}
#[inline(always)]
pub fn get_vector(at: At) -> v128 {
    unsafe { (at as *const v128).read_unaligned() }
}
#[inline(always)]
pub fn put_vector(at: At, value: v128) {
    unsafe { (at as *mut v128).write_unaligned(value) }
}

#[inline(always)]
fn atomic(at: At) -> &'static AtomicI32 {
    unsafe { AtomicI32::from_ptr(at as *mut i32) }
}
#[inline(always)]
pub fn load(at: At) -> i32 {
    atomic(at).load(SeqCst)
}
#[inline(always)]
pub fn store(at: At, value: i32) {
    atomic(at).store(value, SeqCst)
}
#[inline(always)]
pub fn swap(at: At, value: i32) -> i32 {
    atomic(at).swap(value, SeqCst)
}
#[inline(always)]
pub fn add(at: At, value: i32) -> i32 {
    atomic(at).fetch_add(value, SeqCst)
}
#[inline(always)]
pub fn or(at: At, bits: i32) -> i32 {
    atomic(at).fetch_or(bits, SeqCst)
}
/// Answers what was there. It was changed if that is `from`.
#[inline(always)]
pub fn exchange(at: At, from: i32, to: i32) -> i32 {
    match atomic(at).compare_exchange(from, to, SeqCst, SeqCst) {
        Ok(before) | Err(before) => before,
    }
}
pub fn notify(at: At, count: u32) {
    unsafe { core::arch::wasm32::memory_atomic_notify(at as *mut i32, count) };
}
/// Zero everything between two places.
#[inline(always)]
pub fn clear(from: At, to: At) {
    unsafe {
        core::arch::asm!("local.get {}", "i32.const 0", "local.get {}", "memory.fill 0", in(local) from, in(local) to - from, options(nostack))
    };
}
/// Zero bytes.
#[inline(always)]
pub fn clear_bytes(at: At, bytes: u32) {
    clear(at, at + bytes);
}
/// Copy bytes to a place that does not overlap. Not moved past any other access, as a copy that the compiler sees could be.
#[inline(always)]
pub fn carry(from: At, to: At, bytes: u32) {
    unsafe {
        core::arch::asm!("local.get {}", "local.get {}", "local.get {}", "memory.copy 0, 0", in(local) to, in(local) from, in(local) bytes, options(nostack))
    };
}
