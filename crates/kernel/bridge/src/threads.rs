//! What the threads of a program ask about each other: their numbers, `pthread_kill`, and the end of one.
use crate::signals::in_tables;
use crate::turns::{Call, Done, caller, elsewhere, finish, turns};
use crate::{Here, once_free, or_negative};
use abi::layout::Errno;

mod kernel {
    use abi::Answer;
    // SAFETY: the kernel's module offers functions with these types. They take numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn thread_id(caller: u32, thread: i32) -> Answer;
        pub safe fn thread_kill(caller: u32, thread: i32, signal: i32) -> Answer;
        pub safe fn retire(caller: u32) -> Answer;
    }
}
/// The imports as they were. Each has the name of the export that stands in for it.
mod slow {
    // SAFETY: the program was made for these types. They take numbers.
    #[link(wasm_import_module = "slow")]
    unsafe extern "C" {
        #[link_name = "runtime_proc.thread_id"]
        pub safe fn thread_id() -> i32;
        #[link_name = "runtime_proc.thread_id_of"]
        pub safe fn thread_id_of(thread: i32) -> i32;
        #[link_name = "runtime_proc.thread_kill"]
        pub safe fn thread_kill(thread: i32, signal: i32) -> i32;
        #[link_name = "runtime_proc.thread_exit"]
        pub safe fn thread_exit() -> i32;
        #[link_name = "wasi.thread-spawn"]
        pub safe fn thread_spawn(argument: i32) -> i32;
    }
}

/// Whether a program can call a thread that.
#[inline(always)]
fn is_name(thread: i32) -> bool {
    thread >= 1
}
#[inline(always)]
fn id(thread: i32) -> Here<u32> {
    once_free(|| kernel::thread_id(caller(), thread))
}
#[unsafe(export_name = "runtime_proc.thread_id")]
pub extern "C" fn thread_id() -> Done {
    const CALLER: i32 = 0;
    turns(0);
    match id(CALLER) {
        Some(id) => finish(Call::ThreadId, 0, or_negative(id)),
        None => elsewhere(Call::ThreadId, 0, 0, || slow::thread_id()),
    }
}
#[unsafe(export_name = "runtime_proc.thread_id_of")]
pub extern "C" fn thread_id_of(thread: i32) -> Done {
    turns(0);
    if !is_name(thread) {
        return finish(Call::ThreadIdOf, 0, -(Errno::EINVAL as i32));
    }
    match id(thread) {
        Some(id) => finish(Call::ThreadIdOf, 0, or_negative(id)),
        None => elsewhere(Call::ThreadIdOf, 0, 0, || slow::thread_id_of(thread)),
    }
}
#[unsafe(export_name = "runtime_proc.thread_kill")]
pub extern "C" fn thread_kill(thread: i32, signal: i32) -> Done {
    match send(thread, signal) {
        Some(sent) => finish(Call::ThreadKill, 0, or_negative(sent)),
        None => elsewhere(Call::ThreadKill, 0, 0, || slow::thread_kill(thread, signal)),
    }
}
#[inline(always)]
fn send(thread: i32, signal: i32) -> Here<u32> {
    const NO_SIGNAL: i32 = 0;
    turns(0);
    let signal = if signal == NO_SIGNAL {
        Some(NO_SIGNAL)
    } else {
        in_tables(signal)
    };
    let Some(signal) = signal.filter(|_| is_name(thread)) else {
        return Some(Err(Errno::EINVAL.into()));
    };
    once_free(|| kernel::thread_kill(caller(), thread, signal))
}
/// It runs only the end of libc's own code from now on.
#[unsafe(export_name = "runtime_proc.thread_exit")]
pub extern "C" fn thread_exit() -> Done {
    turns(0);
    match once_free(|| kernel::retire(caller())) {
        Some(retired) => finish(Call::ThreadExit, 0, or_negative(retired)),
        None => elsewhere(Call::ThreadExit, 0, 0, || slow::thread_exit()),
    }
}
/// Another thread. The host begins it. This is here for the end of the call: a program that was told to end starts none, and must
/// not hear of that, because it could end itself with a status of its own first.
#[unsafe(export_name = "wasi.thread-spawn")]
pub extern "C" fn thread_spawn(argument: i32) -> Done {
    turns(0);
    elsewhere(Call::SpawnThread, 0, 0, || slow::thread_spawn(argument))
}
