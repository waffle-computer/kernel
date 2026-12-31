//! `sysinfo` and `reboot`: what the machine is doing, and its end.
use crate::program::Span;
use crate::turns::{Call, Done, caller, finish, turns};
use crate::{errno_of, once_free, or_negative};
use abi::Failure;
use abi::layout::Errno;

mod kernel {
    use abi::Answer;
    // SAFETY: the kernel's module offers functions with these types. They take numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn sysinfo(caller: u32) -> Answer;
        pub safe fn reboot(caller: u32, command: u32) -> Answer;
    }
}

#[unsafe(export_name = "runtime_fs.sysinfo")]
pub extern "C" fn sysinfo(out: u32, size: u32) -> Done {
    let told = tell_system(out, size);
    finish(Call::System, 0, errno_of(told))
}
#[inline(always)]
fn tell_system(out: u32, size: u32) -> Result<(), Failure> {
    /// `struct sysinfo`, which the kernel puts onto the stage.
    const BYTES: u32 = 64;
    turns(0);
    if size != BYTES {
        return Err(Errno::EINVAL.into());
    }
    let Some(out) = Span::of(out, BYTES) else {
        return Err(Errno::EFAULT.into());
    };
    once_free(|| kernel::sysinfo(caller()))?;
    out.fill_from_stage();
    Ok(())
}
/// Ends all programs, also this one, so it returns only when it can't.
#[unsafe(export_name = "runtime_proc.reboot")]
pub extern "C" fn reboot(command: u32) -> Done {
    turns(0);
    let done = once_free(|| kernel::reboot(caller(), command));
    finish(Call::Reboot, 0, or_negative(done))
}
