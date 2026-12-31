use crate::{mutexes, report};
use libc::*;
use std::mem::MaybeUninit;

const NANOS: c_long = 1_000_000_000;
const WAIT_NANOS: c_long = 20_000_000;

fn now(clock: clockid_t) -> timespec {
    let mut time = MaybeUninit::uninit();
    unsafe {
        assert_eq!(clock_gettime(clock, time.as_mut_ptr()), 0);
        time.assume_init()
    }
}

fn order(time: timespec) -> (time_t, c_long) {
    (time.tv_sec, time.tv_nsec)
}

fn soon(clock: clockid_t) -> timespec {
    let mut deadline = now(clock);
    deadline.tv_nsec += WAIT_NANOS;
    if deadline.tv_nsec >= NANOS {
        deadline.tv_nsec -= NANOS;
        deadline.tv_sec += 1;
    }
    deadline
}

/// Nobody signals. A wait against the wrong clock ends before this clock reaches the deadline.
fn waits_until(
    clock: clockid_t,
    cond: *mut pthread_cond_t,
    mutex: *mut pthread_mutex_t,
    deadline: timespec,
) {
    unsafe {
        let mut code = 0;
        while code == 0 {
            code = pthread_cond_timedwait(cond, mutex, &deadline);
        }
        // The wait returns with the mutex held again.
        report("  timed wait", [code, pthread_mutex_trylock(mutex)]);
    }
    assert!(order(now(clock)) >= order(deadline));
}

pub fn untimed() {
    let mut cond = PTHREAD_COND_INITIALIZER;
    let cond = &raw mut cond;
    unsafe {
        report(
            "condition without waiters",
            [
                pthread_cond_signal(cond),
                pthread_cond_broadcast(cond),
                pthread_cond_destroy(cond),
            ],
        );
    }
}

pub fn realtime() {
    let mut mutex = PTHREAD_MUTEX_INITIALIZER;
    let mut cond = PTHREAD_COND_INITIALIZER;
    let (mutex, cond) = (&raw mut mutex, &raw mut cond);
    println!("static condition");
    unsafe {
        assert_eq!(pthread_mutex_lock(mutex), 0);
        waits_until(CLOCK_REALTIME, cond, mutex, now(CLOCK_REALTIME));
        waits_until(CLOCK_REALTIME, cond, mutex, soon(CLOCK_REALTIME));
        assert_eq!(pthread_mutex_unlock(mutex), 0);
        assert_eq!(pthread_cond_destroy(cond), 0);
        assert_eq!(pthread_mutex_destroy(mutex), 0);
    }
}

fn initialize_monotonic(cond: *mut pthread_cond_t) {
    let mut storage = MaybeUninit::uninit();
    let attr = storage.as_mut_ptr();
    let mut clock = CLOCK_REALTIME;
    let mut shared = -1;
    unsafe {
        assert_eq!(pthread_condattr_init(attr), 0);
        assert_eq!(pthread_condattr_getpshared(attr, &mut shared), 0);
        assert_eq!(shared, PTHREAD_PROCESS_PRIVATE);
        assert_eq!(pthread_condattr_setclock(attr, CLOCK_MONOTONIC), 0);
        assert_eq!(pthread_condattr_getclock(attr, &mut clock), 0);
        assert_eq!(pthread_cond_init(cond, attr), 0);
        assert_eq!(pthread_condattr_setpshared(attr, PTHREAD_PROCESS_SHARED), 0);
        assert_eq!(pthread_condattr_getpshared(attr, &mut shared), 0);
        assert_eq!(shared, PTHREAD_PROCESS_SHARED);
        assert_eq!(pthread_condattr_destroy(attr), 0);
    }
    // clockid_t is a pointer on Waffle. Only its readings can be compared.
    let before = order(now(CLOCK_MONOTONIC));
    let reading = order(now(clock));
    assert!(before <= reading && reading <= order(now(CLOCK_MONOTONIC)));
}

pub fn monotonic() {
    let mut mutex = PTHREAD_MUTEX_INITIALIZER;
    let mut cond = MaybeUninit::uninit();
    let (mutex, cond) = (&raw mut mutex, cond.as_mut_ptr());
    println!("monotonic condition");
    initialize_monotonic(cond);
    unsafe {
        assert_eq!(pthread_mutex_lock(mutex), 0);
        waits_until(CLOCK_MONOTONIC, cond, mutex, now(CLOCK_MONOTONIC));
        waits_until(CLOCK_MONOTONIC, cond, mutex, soon(CLOCK_MONOTONIC));
        assert_eq!(pthread_mutex_unlock(mutex), 0);
        assert_eq!(pthread_cond_destroy(cond), 0);
        assert_eq!(pthread_mutex_destroy(mutex), 0);
    }
}

pub fn refusals() {
    let mut mutex = MaybeUninit::uninit();
    let mut cond = PTHREAD_COND_INITIALIZER;
    let (mutex, cond) = (mutex.as_mut_ptr(), &raw mut cond);
    let past = timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    let invalid = timespec {
        tv_sec: 0,
        tv_nsec: NANOS,
    };
    mutexes::initialize(mutex, PTHREAD_MUTEX_ERRORCHECK);
    unsafe {
        report(
            "refused waits",
            [
                pthread_cond_timedwait(cond, mutex, &past),
                pthread_mutex_lock(mutex),
                pthread_cond_timedwait(cond, mutex, &invalid),
                pthread_mutex_unlock(mutex),
                pthread_cond_destroy(cond),
                pthread_mutex_destroy(mutex),
            ],
        );
    }
}
