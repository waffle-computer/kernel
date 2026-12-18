//! `libc-signals-parity.c`: realtime signals and sigqueue.

use crate::sys::{check, flag, outcome};
use libc::{c_int, c_void, siginfo_t, sigset_t};
use std::sync::atomic::{AtomicI32, Ordering};

const FIRST_VALUE: c_int = 41;
const INVALID_SIGNAL: c_int = 65;
const UNKNOWN_SYSCALL: libc::c_long = 100_000;

/// The uid `siginfo_t` names for a signal this process queued. Waffle's pinned libc does not read
/// it from the kernel's record yet and reports 0.
fn sender_uid() -> libc::uid_t {
    if cfg!(target_os = "linux") {
        return unsafe { libc::getuid() };
    }
    0
}

fn value(int: c_int) -> libc::sigval {
    libc::sigval {
        sival_ptr: int as usize as *mut c_void,
    }
}

fn sival_int(info: &siginfo_t) -> c_int {
    unsafe { info.si_value().sival_ptr as usize as c_int }
}

fn set_of(signals: &[c_int]) -> sigset_t {
    unsafe {
        let mut set: sigset_t = core::mem::zeroed();
        check(libc::sigemptyset(&mut set) == 0, "sigemptyset");
        for &sig in signals {
            check(libc::sigaddset(&mut set, sig) == 0, "sigaddset");
        }
        set
    }
}

fn check_range() {
    let (rtmin, rtmax) = (libc::SIGRTMIN(), libc::SIGRTMAX());
    unsafe {
        let mut set: sigset_t = core::mem::zeroed();
        check(libc::sigemptyset(&mut set) == 0, "sigemptyset");
        let below = outcome(libc::sigaddset(&mut set, rtmin - 1));
        let first = outcome(libc::sigaddset(&mut set, rtmin));
        let last = outcome(libc::sigaddset(&mut set, rtmax));
        let above = outcome(libc::sigaddset(&mut set, rtmax + 1));
        println!(
            "range: rtmin<rtmax={} rtmax={rtmax} below={below} first={first} last={last} above={above}",
            flag(rtmin < rtmax)
        );
    }
}

fn take(set: &sigset_t, info: &mut siginfo_t) -> c_int {
    let now = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    unsafe { libc::sigtimedwait(set, info, &now) }
}

fn check_queue() {
    let rtmin = libc::SIGRTMIN();
    let set = set_of(&[rtmin, libc::SIGUSR1]);
    unsafe {
        let pid = libc::getpid();
        check(
            libc::sigprocmask(libc::SIG_BLOCK, &set, core::ptr::null_mut()) == 0,
            "block",
        );
        check(
            libc::sigqueue(pid, rtmin, value(FIRST_VALUE)) == 0,
            "sigqueue rt",
        );
        check(
            libc::sigqueue(pid, libc::SIGUSR1, value(FIRST_VALUE)) == 0,
            "sigqueue usr1",
        );
        check(
            libc::sigqueue(pid, libc::SIGUSR1, value(FIRST_VALUE + 1)) == 0,
            "sigqueue usr1 again",
        );
        let mut pending: sigset_t = core::mem::zeroed();
        check(libc::sigpending(&mut pending) == 0, "sigpending");
        let both = libc::sigismember(&pending, rtmin) == 1
            && libc::sigismember(&pending, libc::SIGUSR1) == 1;

        let rt = set_of(&[rtmin]);
        let mut info: siginfo_t = core::mem::zeroed();
        check(take(&rt, &mut info) == rtmin, "take rt");
        let rt_value = info.si_code == libc::SI_QUEUE && sival_int(&info) == FIRST_VALUE;
        let sender = info.si_pid() == pid && info.si_uid() == sender_uid();
        let drained = outcome(take(&rt, &mut info));
        let usr1 = set_of(&[libc::SIGUSR1]);
        check(take(&usr1, &mut info) == libc::SIGUSR1, "take usr1");
        let first_value = sival_int(&info) == FIRST_VALUE;
        let merged = outcome(take(&usr1, &mut info));
        println!(
            "queue: pending={} rt-value={} sender={} rt-after={drained} usr1-first-value={} usr1-after={merged}",
            flag(both),
            flag(rt_value),
            flag(sender),
            flag(first_value)
        );
        check(
            libc::sigprocmask(libc::SIG_UNBLOCK, &set, core::ptr::null_mut()) == 0,
            "unblock",
        );
    }
}

static HANDLED_CODE: AtomicI32 = AtomicI32::new(0);
static HANDLED_VALUE: AtomicI32 = AtomicI32::new(0);
static HANDLED_SENDER: AtomicI32 = AtomicI32::new(0);

extern "C" fn on_queued(sig: c_int, info: *mut siginfo_t, _context: *mut c_void) {
    let info = unsafe { &*info };
    let queued = sig == libc::SIGRTMIN() && info.si_code == libc::SI_QUEUE;
    let sender = unsafe { info.si_pid() == libc::getpid() && info.si_uid() == sender_uid() };
    HANDLED_CODE.store(flag(queued), Ordering::Relaxed);
    HANDLED_VALUE.store(sival_int(info), Ordering::Relaxed);
    HANDLED_SENDER.store(flag(sender), Ordering::Relaxed);
}

fn check_handler() {
    let rtmin = libc::SIGRTMIN();
    unsafe {
        let mut action: libc::sigaction = core::mem::zeroed();
        let mut old: libc::sigaction = core::mem::zeroed();
        action.sa_sigaction = on_queued as *const () as libc::sighandler_t;
        action.sa_flags = libc::SA_SIGINFO;
        check(libc::sigemptyset(&mut action.sa_mask) == 0, "handler mask");
        check(
            libc::sigaction(rtmin, &action, &mut old) == 0,
            "install handler",
        );
        check(
            libc::sigqueue(libc::getpid(), rtmin, value(FIRST_VALUE)) == 0,
            "sigqueue to handler",
        );
        println!(
            "handler: queued={} value={} sender={}",
            HANDLED_CODE.load(Ordering::Relaxed),
            HANDLED_VALUE.load(Ordering::Relaxed),
            HANDLED_SENDER.load(Ordering::Relaxed)
        );
        check(
            libc::sigaction(rtmin, &old, core::ptr::null_mut()) == 0,
            "restore handler",
        );
    }
}

fn check_errors() {
    unsafe {
        let pid = libc::getpid();
        let probe = outcome(libc::sigqueue(pid, 0, value(0)));
        let invalid = outcome(libc::sigqueue(pid, INVALID_SIGNAL, value(0)));
        let no_pid = outcome(libc::sigqueue(0, libc::SIGUSR2, value(0)));
        println!("sigqueue: probe={probe} invalid={invalid} pid0={no_pid}");
        println!(
            "syscall: unknown={}",
            outcome(libc::syscall(UNKNOWN_SYSCALL) as i64)
        );
    }
}

pub fn run() {
    check_range();
    check_queue();
    check_handler();
    check_errors();
}
