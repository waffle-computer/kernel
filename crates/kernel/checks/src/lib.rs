//! For tests only: a second module on the tables that the kernel's module works on, made of the same ground. A late part of the
//! kernel, such as `/proc`, can be a module like this one.
#![no_std]

use abi::layout::{ProcessState, caller};
use abi::{Answer, Refusal, Reply};
use ground::ids::{Slot, WorkerId};
use ground::lock::{self, Locked};
use ground::say;
use ground::tables::global;
use ground::text::Text;

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

/// Repairs what the Worker `gone` left half done, and gives its lock back. Answers how many words were put back, or a number that
/// is no count when the lock is somebody else's.
#[unsafe(no_mangle)]
pub extern "C" fn take_over(worker: u32, gone: u32) -> i32 {
    const NOT_THEIRS: i32 = i32::MIN;
    lock::take_over(WorkerId::at(worker), WorkerId::at(gone)).unwrap_or(NOT_THEIRS)
}
/// Changes a word that nothing else uses and stops before it is finished, with the lock taken: what a Worker leaves that is ended
/// there.
#[unsafe(no_mangle)]
pub extern "C" fn stop_half_way(worker: u32, value: i32) -> Answer {
    // `move`, because the compiler doesn't inline what never comes back, and would pass `value` over a stack.
    lock::with(WorkerId::at(worker), move |locked| -> Result<(), Refusal> {
        locked.set(global::demand(), value);
        ground::trap()
    })
    .into()
}
/// Every process as a line on the stage, all from one moment. Answers how many bytes.
#[unsafe(no_mangle)]
pub extern "C" fn processes(caller: u32) -> Reply {
    let worker = WorkerId::at(caller >> caller::SLOT_BITS);
    lock::with(worker, |locked| {
        let text = Text::begin(worker);
        write_all(locked, text);
        Ok::<u32, Refusal>(text.bytes())
    })
    .into()
}
fn write_all(_: Locked, text: Text) {
    for slot in Slot::first(Slot::MOST) {
        let row = slot.row();
        if row.state().is(ProcessState::Free) {
            continue;
        }
        say!(text, "process ");
        text.number(row.pid().get().0 as u64);
        if let Some(parent) = row.parent().get() {
            say!(text, " of the parent in row ");
            text.number(parent.index() as u64);
        }
        text.byte(b'\n');
    }
}
