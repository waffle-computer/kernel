//! What the threads of a program ask about each other: their numbers, `pthread_kill`, and the end of one.
use crate::signals::in_tables;
use crate::turns::{Call, Done, caller, elsewhere, finish, turns};
use crate::{once_free, or_negative};
use abi::Failure;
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
/// The host begins a thread.
mod slow {
    // SAFETY: the program was made for this type. It takes a number.
    #[link(wasm_import_module = "slow")]
    unsafe extern "C" {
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
fn id(thread: i32) -> Result<u32, Failure> {
    once_free(|| kernel::thread_id(caller(), thread))
}
#[unsafe(export_name = "runtime_proc.thread_id")]
pub extern "C" fn thread_id() -> Done {
    const CALLER: i32 = 0;
    turns(0);
    let id = id(CALLER);
    finish(Call::ThreadId, 0, or_negative(id))
}
#[unsafe(export_name = "runtime_proc.thread_id_of")]
pub extern "C" fn thread_id_of(thread: i32) -> Done {
    turns(0);
    if !is_name(thread) {
        return finish(Call::ThreadIdOf, 0, -(Errno::EINVAL as i32));
    }
    let id = id(thread);
    finish(Call::ThreadIdOf, 0, or_negative(id))
}
#[unsafe(export_name = "runtime_proc.thread_kill")]
pub extern "C" fn thread_kill(thread: i32, signal: i32) -> Done {
    let sent = send(thread, signal);
    finish(Call::ThreadKill, 0, or_negative(sent))
}
#[inline(always)]
fn send(thread: i32, signal: i32) -> Result<u32, Failure> {
    const NO_SIGNAL: i32 = 0;
    turns(0);
    let signal = if signal == NO_SIGNAL {
        Some(NO_SIGNAL)
    } else {
        in_tables(signal)
    };
    let Some(signal) = signal.filter(|_| is_name(thread)) else {
        return Err(Errno::EINVAL.into());
    };
    once_free(|| kernel::thread_kill(caller(), thread, signal))
}
/// It runs only the end of libc's own code from now on.
#[unsafe(export_name = "runtime_proc.thread_exit")]
pub extern "C" fn thread_exit() -> Done {
    turns(0);
    let retired = once_free(|| kernel::retire(caller()));
    finish(Call::ThreadExit, 0, or_negative(retired))
}
/// Another thread. The host begins it. This is here for the end of the call: a program that was told to end starts none, and must
/// not hear of that, because it could end itself with a status of its own first.
#[unsafe(export_name = "wasi.thread-spawn")]
pub extern "C" fn thread_spawn(argument: i32) -> Done {
    turns(0);
    elsewhere(Call::SpawnThread, 0, 0, || slow::thread_spawn(argument))
}
