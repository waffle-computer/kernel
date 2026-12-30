//! `kill`: the signals that one program sends to others.
use crate::names::reap;
use crate::turns::{Call, Done, caller, finish, turns};
use crate::{once_free, or_negative};
use abi::Failure;

mod kernel {
    use abi::Answer;
    // SAFETY: the kernel's module offers functions with these types. They take numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn kill(caller: u32, pid: i32, signal: i32) -> Answer;
        pub safe fn kill_group(caller: u32, group: i32, signal: i32) -> Answer;
    }
}

#[unsafe(export_name = "runtime_proc.kill")]
pub extern "C" fn kill(pid: i32, signal: i32) -> Done {
    finish(Call::Kill, 0, or_negative(send(pid, signal)))
}
#[inline(always)]
fn send(pid: i32, signal: i32) -> Result<u32, Failure> {
    turns(0);
    let sent = once_free(|| kernel::kill(caller(), pid, signal));
    reap();
    sent
}
#[unsafe(export_name = "runtime_proc.kill_group")]
pub extern "C" fn kill_group(group: i32, signal: i32) -> Done {
    turns(0);
    let sent = once_free(|| kernel::kill_group(caller(), group, signal));
    reap();
    finish(Call::KillGroup, 0, or_negative(sent))
}
/// Whether there is such a process, and whether the program may send it signals.
#[unsafe(export_name = "runtime_proc.probe_process")]
pub extern "C" fn probe_process(pid: i32) -> Done {
    const NO_SIGNAL: i32 = 0;
    finish(Call::Probe, 0, or_negative(send(pid, NO_SIGNAL)))
}
