//! One private instance per call. Rust owns all buffers, including the input the host fills.
//! No caller-supplied pointer is ever dereferenced. Dropping the instance frees the whole heap.
//! The host sizes the imported memory for each input; [`exhausted`] says whether a trap was
//! the heap reaching that size.
#![cfg(target_arch = "wasm32")]

use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::{Cell, RefCell};
use wafflify::interrupt::Profile;
use wafflify::lazy::{SynthesisOptions, TargetOrdinals, synthesize_companion as synthesize};
use wafflify::{MAX_INPUT_BYTES, ProcessOptions};
use wafflify_cli::{check_cutoff, receipt_json};

#[derive(Default)]
struct Call {
    input: Vec<u8>,
    output: Vec<u8>,
    message: String,
}

thread_local! {
    static CALL: RefCell<Call> = RefCell::default();
    static EXHAUSTED: Cell<bool> = const { Cell::new(false) };
}

/// The system allocator, recording a refused allocation before the runtime aborts on it.
struct Recording;

fn record(pointer: *mut u8) -> *mut u8 {
    if pointer.is_null() {
        EXHAUSTED.set(true);
    }
    pointer
}

unsafe impl GlobalAlloc for Recording {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        record(unsafe { System.alloc(layout) })
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        record(unsafe { System.alloc_zeroed(layout) })
    }

    unsafe fn realloc(&self, pointer: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        record(unsafe { System.realloc(pointer, layout, size) })
    }

    unsafe fn dealloc(&self, pointer: *mut u8, layout: Layout) {
        unsafe { System.dealloc(pointer, layout) }
    }
}

#[global_allocator]
static ALLOCATOR: Recording = Recording;

/// Whether an allocation failed: the memory the host gave this call is used up.
#[unsafe(no_mangle)]
pub extern "C" fn exhausted() -> bool {
    EXHAUSTED.get()
}

#[unsafe(no_mangle)]
pub extern "C" fn allocate(length: usize) -> *mut u8 {
    if length > MAX_INPUT_BYTES {
        return std::ptr::null_mut();
    }
    CALL.with_borrow_mut(|call| {
        call.input.resize(length, 0);
        call.input.as_mut_ptr()
    })
}

fn prepare(input: &[u8], profile: Profile) -> Result<(Vec<u8>, String), String> {
    let mut options = ProcessOptions::default();
    options.interrupt.profile = profile;
    let result = wafflify::process(input, &options).map_err(|error| error.to_string())?;
    check_cutoff(
        result.cutoff_breaches,
        &format!("largest body {} bytes", result.largest_body_bytes),
    )?;
    let receipt = receipt_json(input, &result, profile).to_string();
    Ok((result.bytes, receipt))
}

/// The message is the receipt on success or a UTF-8 diagnostic on failure.
#[unsafe(no_mangle)]
pub extern "C" fn process(supervised: bool) -> bool {
    let profile = if supervised {
        Profile::Supervised
    } else {
        Profile::Ordinary
    };
    CALL.with_borrow_mut(|call| {
        let input = std::mem::take(&mut call.input);
        match prepare(&input, profile) {
            Ok((bytes, receipt)) => {
                call.output = bytes;
                call.message = receipt;
                true
            }
            Err(error) => {
                call.output.clear();
                call.message = error;
                false
            }
        }
    })
}

/// Synthesizes the whole-closure lazy companion for a prepared ABI 2 `main.wasm` buffer placed
/// into `input` via [`allocate`]. On success `output`/`output_len` holds the companion Wasm
/// bytes; on failure `message`/`message_len` holds a UTF-8 diagnostic.
#[unsafe(no_mangle)]
pub extern "C" fn synthesize_companion() -> bool {
    CALL.with_borrow_mut(|call| {
        let input = std::mem::take(&mut call.input);
        match synthesize(&input, TargetOrdinals::All, &SynthesisOptions::default()) {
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
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn output() -> *const u8 {
    CALL.with_borrow(|call| call.output.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn output_len() -> usize {
    CALL.with_borrow(|call| call.output.len())
}

#[unsafe(no_mangle)]
pub extern "C" fn message() -> *const u8 {
    CALL.with_borrow(|call| call.message.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn message_len() -> usize {
    CALL.with_borrow(|call| call.message.len())
}
