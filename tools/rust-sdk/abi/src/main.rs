#![no_std]
#![no_main]

use libc::{c_char, c_int, c_void, clockid_t};

unsafe extern "C" {
    fn check_value(i: usize, actual: u32);
    fn check_bytes(i: usize, actual: *const c_void, size: usize);
    fn check_startup(
        err: *mut c_int,
        env: *mut *mut c_char,
        mono: clockid_t,
        real: clockid_t,
    ) -> bool;
    fn fail(line: u32, file: *const u8, len: usize) -> !;
    fn passed();
}

fn check(i: usize, actual: u32) {
    unsafe { check_value(i, actual) }
}

/// The build script passes only records without padding.
fn check_object<T>(i: usize, actual: &T) {
    unsafe { check_bytes(i, core::ptr::from_ref(actual).cast(), size_of::<T>()) }
}

#[unsafe(no_mangle)]
unsafe extern "C" fn __main_argc_argv(argc: c_int, argv: *mut *mut c_char) -> c_int {
    // The linker can place libc callbacks before the Rust handler.
    let first = signals::handler as *const () as usize;
    assert!(![libc::SIG_DFL, libc::SIG_IGN, libc::SIG_ERR].contains(&first));
    include!(concat!(env!("OUT_DIR"), "/facts.rs"));
    assert!(argc > 0 && !argv.is_null());
    unsafe {
        assert!(!(*argv).is_null() && (*argv.add(argc as usize)).is_null());
        assert!(check_startup(
            libc::__errno_location(),
            libc::environ,
            libc::CLOCK_MONOTONIC,
            libc::CLOCK_REALTIME
        ));
    }
    signals::round_trip(first, signals::with_info);
    time::equality();
    macros::compare();
    files::round_trip();
    identity::round_trip();
    system::round_trip();
    threads::semaphore();
    sockets::round_trip();
    names::round_trip();
    events::round_trip();
    terminal::round_trip();
    threads::creation(threads::entry);
    unsafe { passed() }
    libc::EXIT_SUCCESS
}

mod events;
mod files;
mod identity;
mod macros;
mod names;
mod signals;
mod sockets;
mod system;
mod terminal;
mod threads;
mod time;

#[panic_handler]
fn panic(info: &core::panic::PanicInfo<'_>) -> ! {
    let Some(location) = info.location() else {
        unsafe { fail(0, b"abi".as_ptr(), 3) }
    };
    let file = location.file();
    unsafe { fail(location.line(), file.as_ptr(), file.len()) }
}
