//! One private instance per call. Rust owns all buffers, including the input the host fills.
//! No caller-supplied pointer is ever dereferenced. Dropping the instance frees the whole heap.
//! The host sizes the imported memory for each input; [`exhausted`] says whether a trap was
//! the heap reaching that size.
//!
//! The default build only synthesizes companions and leaves out the standard library, whose panic
//! formatting has no channel to the host. The `prepare` feature adds [`prepare`] and links it.
#![cfg(target_arch = "wasm32")]
#![no_std]

extern crate alloc;

#[cfg(feature = "prepare")]
mod prepare;

use alloc::string::{String, ToString};
use alloc::vec::Vec;
use core::alloc::{GlobalAlloc, Layout};
use core::cell::RefCell;
use core::sync::atomic::{AtomicBool, Ordering};
use dlmalloc::GlobalDlmalloc;
use wafflify::MAX_INPUT_BYTES;
use wafflify::lazy::{SynthesisOptions, TargetOrdinals, synthesize_companion as synthesize};

/// The trap the standard library's handler ends in.
#[cfg(not(feature = "prepare"))]
#[panic_handler]
fn panic(_: &core::panic::PanicInfo<'_>) -> ! {
    core::arch::wasm32::unreachable()
}

struct Call {
    input: Vec<u8>,
    output: Vec<u8>,
    message: String,
}

struct Instance(RefCell<Call>);

// SAFETY: the driver's memory is not shared, so only one thread ever runs in an instance.
unsafe impl Sync for Instance {}

static CALL: Instance = Instance(RefCell::new(Call {
    input: Vec::new(),
    output: Vec::new(),
    message: String::new(),
}));
static EXHAUSTED: AtomicBool = AtomicBool::new(false);

fn with_call<T>(run: impl FnOnce(&mut Call) -> T) -> T {
    run(&mut CALL.0.borrow_mut())
}

/// The allocator the standard library uses on this target, recording a refused allocation before
/// the runtime aborts on it.
struct Recording;

fn record(pointer: *mut u8) -> *mut u8 {
    if pointer.is_null() {
        EXHAUSTED.store(true, Ordering::Relaxed);
    }
    pointer
}

unsafe impl GlobalAlloc for Recording {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        record(unsafe { GlobalDlmalloc.alloc(layout) })
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        record(unsafe { GlobalDlmalloc.alloc_zeroed(layout) })
    }

    unsafe fn realloc(&self, pointer: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        record(unsafe { GlobalDlmalloc.realloc(pointer, layout, size) })
    }

    unsafe fn dealloc(&self, pointer: *mut u8, layout: Layout) {
        unsafe { GlobalDlmalloc.dealloc(pointer, layout) }
    }
}

#[global_allocator]
static ALLOCATOR: Recording = Recording;

/// Whether an allocation failed: the memory the host gave this call is used up.
#[unsafe(no_mangle)]
pub extern "C" fn exhausted() -> bool {
    EXHAUSTED.load(Ordering::Relaxed)
}

#[unsafe(no_mangle)]
pub extern "C" fn allocate(length: usize) -> *mut u8 {
    if length > MAX_INPUT_BYTES {
        return core::ptr::null_mut();
    }
    with_call(|call| {
        call.input.resize(length, 0);
        call.input.as_mut_ptr()
    })
}

/// Leaves the companion Wasm bytes for these functions of `input` in the output, or a UTF-8
/// diagnostic in the message.
fn synthesize_into(call: &mut Call, input: &[u8], targets: TargetOrdinals<'_>) -> bool {
    match synthesize(input, targets, &SynthesisOptions::default()) {
        Ok(companion) => {
            call.output = companion.bytes;
            call.message.clear();
            true
        }
        Err(error) => {
            call.output.clear();
            call.message = error.to_string();
            false
        }
    }
}

/// Synthesizes the whole-closure lazy companion for a prepared ABI 2 `main.wasm` buffer placed
/// into `input` via [`allocate`]. On success `output`/`output_len` holds the companion Wasm
/// bytes; on failure `message`/`message_len` holds a UTF-8 diagnostic.
#[unsafe(no_mangle)]
pub extern "C" fn synthesize_companion() -> bool {
    with_call(|call| {
        let input = core::mem::take(&mut call.input);
        synthesize_into(call, &input, TargetOrdinals::All)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn output() -> *const u8 {
    with_call(|call| call.output.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn output_len() -> usize {
    with_call(|call| call.output.len())
}

#[unsafe(no_mangle)]
pub extern "C" fn message() -> *const u8 {
    with_call(|call| call.message.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn message_len() -> usize {
    with_call(|call| call.message.len())
}
