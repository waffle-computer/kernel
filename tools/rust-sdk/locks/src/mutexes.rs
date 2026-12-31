use crate::report;
use libc::*;
use std::mem::MaybeUninit;
use std::ptr;

const EPOCH: timespec = timespec {
    tv_sec: 0,
    tv_nsec: 0,
};

type Getter = unsafe extern "C" fn(*const pthread_mutexattr_t, *mut c_int) -> c_int;

fn get(getter: Getter, attr: *const pthread_mutexattr_t) -> c_int {
    let mut value = -1;
    assert_eq!(unsafe { getter(attr, &mut value) }, 0);
    value
}

pub fn attributes() {
    let mut storage = MaybeUninit::uninit();
    let attr = storage.as_mut_ptr();
    unsafe {
        assert_eq!(pthread_mutexattr_init(attr), 0);
        assert_eq!(get(pthread_mutexattr_getprotocol, attr), PTHREAD_PRIO_NONE);
        assert_eq!(
            get(pthread_mutexattr_getpshared, attr),
            PTHREAD_PROCESS_PRIVATE
        );
        assert_eq!(
            get(pthread_mutexattr_getrobust, attr),
            PTHREAD_MUTEX_STALLED
        );
        report(
            "mutex attributes",
            [
                pthread_mutexattr_setprotocol(attr, PTHREAD_PRIO_NONE),
                pthread_mutexattr_setrobust(attr, PTHREAD_MUTEX_STALLED),
                pthread_mutexattr_setpshared(attr, PTHREAD_PROCESS_SHARED),
                pthread_mutexattr_settype(attr, PTHREAD_MUTEX_RECURSIVE),
                pthread_mutexattr_settype(attr, -1),
            ],
        );
        assert_eq!(
            get(pthread_mutexattr_getpshared, attr),
            PTHREAD_PROCESS_SHARED
        );
        assert_eq!(pthread_mutexattr_destroy(attr), 0);
    }
}

/// Initializes the mutex in place. A C lock must never move after this.
pub fn initialize(mutex: *mut pthread_mutex_t, kind: c_int) {
    let mut storage = MaybeUninit::uninit();
    let attr = storage.as_mut_ptr();
    unsafe {
        assert_eq!(pthread_mutexattr_init(attr), 0);
        assert_eq!(pthread_mutexattr_settype(attr, kind), 0);
        assert_eq!(pthread_mutex_init(mutex, attr), 0);
        assert_eq!(pthread_mutexattr_destroy(attr), 0);
    }
}

pub fn kinds() {
    static_initializer();
    let mut storage = MaybeUninit::uninit();
    let mutex = storage.as_mut_ptr();
    unsafe {
        assert_eq!(pthread_mutex_init(mutex, ptr::null()), 0);
        report(
            "default mutex",
            [
                pthread_mutex_lock(mutex),
                pthread_mutex_unlock(mutex),
                pthread_mutex_destroy(mutex),
            ],
        );
        initialize(mutex, PTHREAD_MUTEX_ERRORCHECK);
        report(
            "errorcheck mutex",
            [
                pthread_mutex_lock(mutex),
                pthread_mutex_lock(mutex),
                pthread_mutex_trylock(mutex),
                pthread_mutex_timedlock(mutex, &EPOCH),
                pthread_mutex_unlock(mutex),
                pthread_mutex_unlock(mutex),
                pthread_mutex_destroy(mutex),
            ],
        );
        initialize(mutex, PTHREAD_MUTEX_RECURSIVE);
        report(
            "recursive mutex",
            [
                pthread_mutex_lock(mutex),
                pthread_mutex_lock(mutex),
                pthread_mutex_trylock(mutex),
                pthread_mutex_unlock(mutex),
                pthread_mutex_unlock(mutex),
                pthread_mutex_unlock(mutex),
                pthread_mutex_unlock(mutex),
                pthread_mutex_destroy(mutex),
            ],
        );
    }
}

fn static_initializer() {
    let mut storage = PTHREAD_MUTEX_INITIALIZER;
    let mutex = &raw mut storage;
    unsafe {
        report(
            "static mutex",
            [
                pthread_mutex_lock(mutex),
                pthread_mutex_trylock(mutex),
                pthread_mutex_consistent(mutex),
                pthread_mutex_unlock(mutex),
                pthread_mutex_trylock(mutex),
                pthread_mutex_unlock(mutex),
                pthread_mutex_destroy(mutex),
            ],
        );
        initialize(mutex, PTHREAD_MUTEX_NORMAL);
        report(
            "normal mutex",
            [
                pthread_mutex_lock(mutex),
                // The owner's second lock waits until this deadline, which has passed.
                pthread_mutex_timedlock(mutex, &EPOCH),
                pthread_mutex_unlock(mutex),
                pthread_mutex_destroy(mutex),
            ],
        );
    }
}
