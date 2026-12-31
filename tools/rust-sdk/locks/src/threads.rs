use crate::report;
use libc::*;
use std::cell::UnsafeCell;
use std::mem::MaybeUninit;
use std::ptr;
use std::sync::atomic::{AtomicUsize, Ordering};

/// The mutex guards the counters.
struct Gate {
    mutex: UnsafeCell<pthread_mutex_t>,
    cond: UnsafeCell<pthread_cond_t>,
    waiting: UnsafeCell<usize>,
    open: UnsafeCell<bool>,
}

unsafe impl Sync for Gate {}

impl Gate {
    fn new() -> Self {
        Self {
            mutex: UnsafeCell::new(PTHREAD_MUTEX_INITIALIZER),
            cond: UnsafeCell::new(PTHREAD_COND_INITIALIZER),
            waiting: UnsafeCell::new(0),
            open: UnsafeCell::new(false),
        }
    }

    fn lock(&self) {
        assert_eq!(unsafe { pthread_mutex_lock(self.mutex.get()) }, 0);
    }

    fn unlock(&self) {
        assert_eq!(unsafe { pthread_mutex_unlock(self.mutex.get()) }, 0);
    }

    /// The waiters release the mutex only inside pthread_cond_wait, so all of them wait there
    /// once their count is visible.
    fn open_when(&self, waiting: usize, wake: unsafe extern "C" fn(*mut pthread_cond_t) -> c_int) {
        self.lock();
        while unsafe { *self.waiting.get() } < waiting {
            self.unlock();
            assert_eq!(unsafe { sched_yield() }, 0);
            self.lock();
        }
        unsafe {
            *self.open.get() = true;
            assert_eq!(wake(self.cond.get()), 0);
        }
        self.unlock();
    }

    /// Takes a reference, because a used lock must not move.
    fn destroy(&self) {
        unsafe {
            assert_eq!(pthread_cond_destroy(self.cond.get()), 0);
            assert_eq!(pthread_mutex_destroy(self.mutex.get()), 0);
        }
    }
}

type Start = extern "C" fn(*mut c_void) -> *mut c_void;

fn spawn(start: Start, gate: &Gate) -> pthread_t {
    let mut thread = MaybeUninit::uninit();
    let arg = ptr::from_ref(gate).cast_mut().cast();
    unsafe {
        assert_eq!(
            pthread_create(thread.as_mut_ptr(), ptr::null(), start, arg),
            0
        );
        thread.assume_init()
    }
}

fn join(thread: pthread_t, gate: &Gate) {
    let mut result = ptr::null_mut();
    assert_eq!(unsafe { pthread_join(thread, &mut result) }, 0);
    assert!(ptr::eq(result.cast(), gate));
}

extern "C" fn wait(arg: *mut c_void) -> *mut c_void {
    let gate = unsafe { &*arg.cast::<Gate>() };
    gate.lock();
    unsafe { *gate.waiting.get() += 1 };
    while !unsafe { *gate.open.get() } {
        let code = unsafe { pthread_cond_wait(gate.cond.get(), gate.mutex.get()) };
        assert_eq!(code, 0);
    }
    gate.unlock();
    arg
}

pub fn wakes() {
    for (waiters, wake) in [
        (1, pthread_cond_signal as unsafe extern "C" fn(_) -> _),
        (3, pthread_cond_broadcast),
    ] {
        let gate = Gate::new();
        let threads = Vec::from_iter((0..waiters).map(|_| spawn(wait, &gate)));
        gate.open_when(waiters, wake);
        for thread in threads {
            join(thread, &gate);
        }
        gate.destroy();
        println!("woke and joined {waiters}");
    }
}

const ROUNDS: usize = 1000;

extern "C" fn count(arg: *mut c_void) -> *mut c_void {
    let gate = unsafe { &*arg.cast::<Gate>() };
    for _ in 0..ROUNDS {
        gate.lock();
        unsafe { *gate.waiting.get() += 1 };
        gate.unlock();
    }
    arg
}

pub fn contention() {
    let gate = Gate::new();
    let threads = [(); 3].map(|()| spawn(count, &gate));
    for thread in threads {
        join(thread, &gate);
    }
    println!("counted {}", unsafe { *gate.waiting.get() });
    gate.destroy();
}

static HANDLED_ON: AtomicUsize = AtomicUsize::new(0);

extern "C" fn record(_: c_int) {
    HANDLED_ON.store(unsafe { pthread_self() } as usize, Ordering::SeqCst);
}

extern "C" fn await_signal(arg: *mut c_void) -> *mut c_void {
    while HANDLED_ON.load(Ordering::SeqCst) == 0 {
        assert_eq!(unsafe { sched_yield() }, 0);
    }
    arg
}

pub fn signals() {
    let handler = record as extern "C" fn(c_int) as sighandler_t;
    let gate = Gate::new();
    unsafe {
        assert_ne!(signal(SIGUSR1, handler), SIG_ERR);
        let thread = spawn(await_signal, &gate);
        report(
            "thread signals",
            [
                pthread_kill(thread, 0),
                pthread_kill(thread, SIGRTMAX() + 1),
                pthread_kill(thread, SIGUSR1),
            ],
        );
        join(thread, &gate);
        assert_eq!(HANDLED_ON.load(Ordering::SeqCst), thread as usize);
        assert_ne!(signal(SIGUSR1, SIG_DFL), SIG_ERR);
    }
    gate.destroy();
}
