//! For tests only: a second module on the tables that the kernel's module works on, made of the same ground. A late part of the
//! kernel, such as `/proc`, can be a module like this one.
#![no_std]

use abi::layout::{caller, kernel, proc, state};
use abi::{Answer, Reply};
use ground::lock::{Held, Locked};
use ground::rows::*;
use ground::say;
use ground::table::*;
use ground::text::Text;
use ground::undo;

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

/// Repairs what somebody left half done. The one who calls has the lock.
#[unsafe(no_mangle)]
pub extern "C" fn settle() -> i32 {
    undo::settle()
}
/// Changes a word and stops before it is finished, with the lock taken: what a Worker leaves that is ended there.
#[unsafe(no_mangle)]
pub extern "C" fn stop_half_way(worker: u32, at: At, value: i32) {
    let Some(held) = Held::take(worker) else {
        return;
    };
    held.changes().set(at, value);
    core::arch::wasm32::unreachable()
}
/// Every process as a line on the stage, all from one moment. Answers how many bytes.
#[unsafe(no_mangle)]
pub extern "C" fn processes(caller: u32) -> Reply {
    let worker = caller >> caller::SLOT_BITS;
    let Some(held) = Held::take(worker) else {
        return Reply::only(Answer::BUSY);
    };
    let text = Text::begin(worker);
    write_all(held.changes(), text);
    held.finish();
    Reply::count(text.bytes())
}
fn write_all(_: Locked, text: Text) {
    for slot in 0..kernel::MOST_PROCS {
        let row = process_row(slot);
        if get(row + proc::STATE) == state::FREE {
            continue;
        }
        say!(text, "process ");
        text.number(get(row + proc::PID) as u32 as u64);
        say!(text, " of the parent in row ");
        text.number(get(row + proc::PARENT) as u32 as u64);
        text.byte(b'\n');
    }
}
