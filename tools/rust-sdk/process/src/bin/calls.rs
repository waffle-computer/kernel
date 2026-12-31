//! Unix calls that programs make through the libc crate. The output is the same on Linux and Waffle.
//! Waffle's known differences are asserted here instead of printed.
#[cfg(target_family = "wasm")]
use libc::tzset;
use std::env;
use std::ffi::CStr;
use std::io;
use std::mem::MaybeUninit;
use std::ptr;

const WAFFLE: bool = cfg!(target_family = "wasm");
const ROOT: u32 = 0;
/// 2024-01-01 00:00:00 UTC and 2024-07-03 09:46:40 UTC.
const WINTER: libc::time_t = 1_704_067_200;
const SUMMER: libc::time_t = 1_720_000_000;
const MINUTE: libc::time_t = 60;

// The crate declares tzset for Waffle but not for Linux.
#[cfg(not(target_family = "wasm"))]
unsafe extern "C" {
    fn tzset();
}

fn main() {
    environment();
    calendar();
    identity();
    priority();
    signals();
    interval_timer();
    #[cfg(target_family = "wasm")]
    flush();
    println!("calls ok");
}

/// Check that a call failed and return its errno.
fn refused(result: libc::c_int) -> libc::c_int {
    assert_eq!(result, -1);
    io::Error::last_os_error().raw_os_error().unwrap()
}

/// Give putenv storage that lives until the process exits.
fn put(entry: &CStr) -> *mut u8 {
    let storage = Box::leak(Box::<[u8]>::from(entry.to_bytes_with_nul())).as_mut_ptr();
    // SAFETY: the leaked string is writable, ends in NUL and is never freed.
    assert_eq!(unsafe { libc::putenv(storage.cast()) }, 0);
    storage
}

fn environment() {
    const NAME: &str = "WAFFLE_CALLS";
    let entry = put(c"WAFFLE_CALLS=one");
    assert_eq!(env::var(NAME).as_deref(), Ok("one"));
    // The environment holds the caller's string, so a write to it changes the variable.
    // SAFETY: three bytes fit between the equals sign and the NUL. No other thread runs.
    unsafe { ptr::copy_nonoverlapping(b"two".as_ptr(), entry.add(NAME.len() + 1), 3) };
    println!("putenv: {}", env::var(NAME).unwrap());
    put(c"WAFFLE_CALLS=three");
    println!("putenv: {}", env::var(NAME).unwrap());
    // SAFETY: no other thread runs.
    unsafe { env::remove_var(NAME) };
    assert_eq!(env::var_os(NAME), None);
}

type Convert = unsafe extern "C" fn(*const libc::time_t, *mut libc::tm) -> *mut libc::tm;

fn convert(call: Convert, seconds: libc::time_t) -> libc::tm {
    // Waffle's C library never writes __tm_nsec, so the call alone does not initialize the output.
    // SAFETY: zero is valid for every field, and a null tm_zone is a valid pointer value.
    let mut time: libc::tm = unsafe { std::mem::zeroed() };
    let output = &raw mut time;
    // SAFETY: both pointers are live.
    assert_eq!(unsafe { call(&seconds, output) }, output);
    time
}

fn show(label: &str, time: &libc::tm) {
    println!(
        "{label}: {}-{:02}-{:02} {:02}:{:02}:{:02} weekday={} day={} summer={} offset={}",
        time.tm_year + 1900,
        time.tm_mon + 1,
        time.tm_mday,
        time.tm_hour,
        time.tm_min,
        time.tm_sec,
        time.tm_wday,
        time.tm_yday,
        time.tm_isdst,
        time.tm_gmtoff,
    );
}

fn calendar() {
    let mut utc = convert(libc::gmtime_r, SUMMER);
    show("gmtime_r", &utc);
    // SAFETY: the structure is initialized and exclusively borrowed.
    assert_eq!(unsafe { libc::timegm(&mut utc) }, SUMMER);
    utc.tm_mday += 31;
    // SAFETY: as above.
    println!("timegm: {}", unsafe { libc::timegm(&mut utc) } - SUMMER);
    show("timegm", &utc);

    put(c"TZ=EST5EDT,M3.2.0,M11.1.0");
    // SAFETY: no other thread reads the environment or the time zone.
    unsafe { tzset() };
    for seconds in [WINTER, SUMMER] {
        let mut local = convert(libc::localtime_r, seconds);
        show("localtime_r", &local);
        // SAFETY: libc keeps the name of the current time zone.
        println!(
            "zone: {}",
            unsafe { CStr::from_ptr(local.tm_zone) }.to_str().unwrap()
        );
        local.tm_isdst = -1;
        // SAFETY: the structure is initialized and exclusively borrowed.
        assert_eq!(unsafe { libc::mktime(&mut local) }, seconds);
    }

    let mut time = MaybeUninit::uninit();
    // SAFETY: both pointers are live. The call fails, and nothing reads the output.
    assert!(unsafe { libc::gmtime_r(&libc::time_t::MAX, time.as_mut_ptr()) }.is_null());
    assert_eq!(
        io::Error::last_os_error().raw_os_error(),
        Some(libc::EOVERFLOW)
    );
}

/// The errno for a switch to root. A Linux user namespace without root rejects the ID itself.
fn root_refusal(map: &str) -> libc::c_int {
    if WAFFLE {
        return libc::EPERM;
    }
    let map = std::fs::read_to_string(map).unwrap();
    let mut first = map
        .lines()
        .map(|line| line.split_whitespace().next().unwrap());
    if first.any(|id| id == "0") {
        libc::EPERM
    } else {
        libc::EINVAL
    }
}

fn identity() {
    // SAFETY: these calls take and return integers.
    unsafe {
        let (uid, gid) = (libc::getuid(), libc::getgid());
        if WAFFLE {
            assert!(uid != ROOT && gid != ROOT);
        }
        assert_eq!((libc::geteuid(), libc::getegid()), (uid, gid));
        assert_eq!((libc::setuid(uid), libc::seteuid(uid)), (0, 0));
        assert_eq!((libc::setgid(gid), libc::setegid(gid)), (0, 0));
        // Linux lets root switch, and lets any process keep an ID it has.
        if uid != ROOT {
            let errno = root_refusal("/proc/self/uid_map");
            assert_eq!(refused(libc::setuid(ROOT)), errno);
            assert_eq!(refused(libc::seteuid(ROOT)), errno);
        }
        if uid != ROOT && gid != ROOT {
            let errno = root_refusal("/proc/self/gid_map");
            assert_eq!(refused(libc::setgid(ROOT)), errno);
            assert_eq!(refused(libc::setegid(ROOT)), errno);
        }
        assert_eq!((libc::getuid(), libc::geteuid()), (uid, uid));
        assert_eq!((libc::getgid(), libc::getegid()), (gid, gid));
    }
    println!("identity: unchanged");
}

fn priority() {
    // SAFETY: these calls take and return integers and change only this process.
    unsafe {
        // -1 is a valid priority, so only errno reports a failure.
        *libc::__errno_location() = 0;
        let current = libc::getpriority(libc::PRIO_PROCESS, 0);
        assert_eq!(*libc::__errno_location(), 0);
        assert!((libc::PRIO_MIN..libc::PRIO_MAX).contains(&current));
        assert_eq!(libc::setpriority(libc::PRIO_PROCESS, 0, current), 0);
        assert_eq!(libc::getpriority(libc::PRIO_PROCESS, 0), current);
        if WAFFLE {
            assert_eq!(current, 0);
            assert_eq!(
                refused(libc::setpriority(libc::PRIO_PROCESS, 0, -1)),
                libc::EACCES
            );
            assert_eq!(
                refused(libc::setpriority(libc::PRIO_PROCESS, 0, 1)),
                libc::EPERM
            );
            assert_eq!(
                refused(libc::getpriority(libc::PRIO_PGRP, 0)),
                libc::ENOTSUP
            );
            assert_eq!(
                refused(libc::getpriority(libc::PRIO_USER, 0)),
                libc::ENOTSUP
            );
        }
    }
    println!("priority: unchanged");
}

fn signals() {
    for signal in [libc::SIGINT, libc::SIGTERM, libc::SIGSEGV] {
        // SAFETY: libc returns a string that stays valid until the next call.
        let text = unsafe { CStr::from_ptr(libc::strsignal(signal)) };
        println!("strsignal: {}", text.to_str().unwrap());
    }
}

fn timeval(tv_sec: libc::time_t, tv_usec: libc::suseconds_t) -> libc::timeval {
    libc::timeval { tv_sec, tv_usec }
}

fn interval_timer() {
    let once = libc::itimerval {
        it_interval: timeval(0, 0),
        it_value: timeval(0, 1000),
    };
    let long = libc::itimerval {
        it_interval: timeval(5, 250_000),
        it_value: timeval(MINUTE, 0),
    };
    // sigemptyset writes only the words that hold signals, not the whole set.
    let mut set = MaybeUninit::zeroed();
    let mut signal = 0;
    let mut left = once;
    // SAFETY: every pointer is live, and zero is valid for every integer of the set.
    // SIGALRM stays blocked, so sigwait takes it.
    unsafe {
        assert_eq!(libc::sigemptyset(set.as_mut_ptr()), 0);
        assert_eq!(libc::sigaddset(set.as_mut_ptr(), libc::SIGALRM), 0);
        let set = set.assume_init();
        assert_eq!(
            libc::pthread_sigmask(libc::SIG_BLOCK, &set, ptr::null_mut()),
            0
        );
        assert_eq!(
            libc::setitimer(libc::ITIMER_REAL, &once, ptr::null_mut()),
            0
        );
        assert_eq!(libc::sigwait(&set, &mut signal), 0);
        assert_eq!(signal, libc::SIGALRM);

        assert_eq!(
            libc::setitimer(libc::ITIMER_REAL, &long, ptr::null_mut()),
            0
        );
        assert_eq!(libc::getitimer(libc::ITIMER_REAL, &mut left), 0);
        assert!((0..=MINUTE).contains(&left.it_value.tv_sec));
        assert_eq!(
            (left.it_interval.tv_sec, left.it_interval.tv_usec),
            (5, 250_000)
        );
        let stop = libc::itimerval {
            it_interval: timeval(0, 0),
            it_value: timeval(0, 0),
        };
        assert_eq!(libc::setitimer(libc::ITIMER_REAL, &stop, &mut left), 0);
        assert_eq!(
            (left.it_interval.tv_sec, left.it_interval.tv_usec),
            (5, 250_000)
        );
        assert_eq!(libc::getitimer(libc::ITIMER_REAL, &mut left), 0);
        assert_eq!((left.it_value.tv_sec, left.it_value.tv_usec), (0, 0));
        if WAFFLE {
            for which in [libc::ITIMER_VIRTUAL, libc::ITIMER_PROF] {
                assert_eq!(refused(libc::getitimer(which, &mut left)), libc::ENOTSUP);
            }
        }
    }
    println!("setitimer: SIGALRM");
}

/// On Linux this call would write out every filesystem of the host.
#[cfg(target_family = "wasm")]
fn flush() {
    std::fs::write("/work/synced", "kept").unwrap();
    // SAFETY: sync has no arguments and returns nothing.
    unsafe { libc::sync() };
    assert_eq!(std::fs::read("/work/synced").unwrap(), b"kept");
}
