//! `kill`: the signals that one program sends to others.
use crate::names::reap;
use crate::turns::{Call, Done, caller, elsewhere, finish, turns};
use crate::{Here, once_free, or_negative};

mod kernel {
    use abi::Answer;
    // SAFETY: the kernel's module offers functions with these types. They take numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn kill(caller: u32, pid: i32, signal: i32) -> Answer;
        pub safe fn kill_group(caller: u32, group: i32, signal: i32) -> Answer;
    }
}
/// The imports as they were. Each has the name of the export that stands in for it.
mod slow {
    // SAFETY: the program was made for these types. They take numbers.
    #[link(wasm_import_module = "slow")]
    unsafe extern "C" {
        #[link_name = "runtime_proc.kill"]
        pub safe fn kill(pid: i32, signal: i32) -> i32;
        #[link_name = "runtime_proc.kill_group"]
        pub safe fn kill_group(group: i32, signal: i32) -> i32;
        #[link_name = "runtime_proc.probe_process"]
        pub safe fn probe_process(pid: i32) -> i32;
    }
}

#[unsafe(export_name = "runtime_proc.kill")]
pub extern "C" fn kill(pid: i32, signal: i32) -> Done {
    match send(pid, signal) {
        Some(sent) => finish(Call::Kill, 0, or_negative(sent)),
        None => elsewhere(Call::Kill, 0, 0, || slow::kill(pid, signal)),
    }
}
#[inline(always)]
fn send(pid: i32, signal: i32) -> Here<u32> {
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
    match sent {
        Some(sent) => finish(Call::KillGroup, 0, or_negative(sent)),
        None => elsewhere(Call::KillGroup, 0, 0, || slow::kill_group(group, signal)),
    }
}
/// Whether there is such a process, and whether the program may send it signals.
#[unsafe(export_name = "runtime_proc.probe_process")]
pub extern "C" fn probe_process(pid: i32) -> Done {
    const NO_SIGNAL: i32 = 0;
    match send(pid, NO_SIGNAL) {
        Some(sent) => finish(Call::Probe, 0, or_negative(sent)),
        None => elsewhere(Call::Probe, 0, 0, || slow::probe_process(pid)),
    }
}
