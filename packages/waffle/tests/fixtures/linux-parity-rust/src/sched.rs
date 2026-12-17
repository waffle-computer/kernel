//! `libc-sched-parity.c`: scheduling policies and priorities, and thread attributes.

use crate::sys::{check, error_name, flag, outcome};
use libc::{c_int, pthread_attr_t, rlimit, sched_param};
use std::mem::MaybeUninit;
use std::ptr;

const UNKNOWN_POLICY: c_int = 99;
const STORED_PRIORITY: c_int = 7;
const UNTOUCHED: c_int = -9;
const FIFO_RESET: c_int = libc::SCHED_FIFO | libc::SCHED_RESET_ON_FORK;

const POLICIES: [(&str, c_int); 8] = [
    ("other", libc::SCHED_OTHER),
    ("fifo", libc::SCHED_FIFO),
    ("rr", libc::SCHED_RR),
    ("batch", libc::SCHED_BATCH),
    ("idle", libc::SCHED_IDLE),
    ("deadline", libc::SCHED_DEADLINE),
    ("unknown", UNKNOWN_POLICY),
    ("negative", -1),
];

// SCHED_BATCH and SCHED_IDLE at priority 0 are left out: Linux grants them.
const CHANGES: [(&str, c_int, c_int); 18] = [
    ("other", libc::SCHED_OTHER, 0),
    ("other", libc::SCHED_OTHER, 1),
    ("other", libc::SCHED_OTHER, -1),
    ("fifo", libc::SCHED_FIFO, 0),
    ("fifo", libc::SCHED_FIFO, 1),
    ("fifo", libc::SCHED_FIFO, 99),
    ("fifo", libc::SCHED_FIFO, 100),
    ("rr", libc::SCHED_RR, 0),
    ("rr", libc::SCHED_RR, 1),
    ("rr", libc::SCHED_RR, 99),
    ("rr", libc::SCHED_RR, 100),
    ("batch", libc::SCHED_BATCH, 1),
    ("idle", libc::SCHED_IDLE, 1),
    ("deadline", libc::SCHED_DEADLINE, 0),
    ("unknown", UNKNOWN_POLICY, 0),
    ("negative", -1, 0),
    ("fifo|reset", FIFO_RESET, 0),
    ("fifo|reset", FIFO_RESET, 1),
];

// C libraries keep different reserved fields after the priority, so a literal is not portable.
fn priority(value: c_int) -> sched_param {
    let mut param: sched_param = unsafe { std::mem::zeroed() };
    param.sched_priority = value;
    param
}

// Real-time limits would let this user raise its priority.
fn drop_limits() {
    let none = rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    for resource in [libc::RLIMIT_RTPRIO, libc::RLIMIT_NICE] {
        check(
            unsafe { libc::setrlimit(resource, &none) } == 0,
            "lower a scheduling limit",
        );
    }
}

fn report_current(label: &str) {
    let (mut process, mut thread) = (priority(UNTOUCHED), priority(UNTOUCHED));
    let mut policy = UNTOUCHED;
    unsafe {
        check(libc::sched_getparam(0, &mut process) == 0, "sched_getparam");
        check(
            libc::pthread_getschedparam(libc::pthread_self(), &mut policy, &mut thread) == 0,
            "pthread_getschedparam",
        );
        println!(
            "{label}: process={}/{} thread={policy}/{}",
            libc::sched_getscheduler(0),
            process.sched_priority,
            thread.sched_priority
        );
    }
}

fn report_bounds() {
    for (name, policy) in POLICIES {
        let low = unsafe { libc::sched_get_priority_min(policy) };
        let low_error = outcome(low);
        let high = unsafe { libc::sched_get_priority_max(policy) };
        println!("bounds {name}: {low}..{high} {low_error} {}", outcome(high));
    }
}

fn report_changes() {
    let thread = unsafe { libc::pthread_self() };
    for (name, policy, value) in CHANGES {
        let param = priority(value);
        let by_process = outcome(unsafe { libc::sched_setscheduler(0, policy, &param) });
        let by_thread = unsafe { libc::pthread_setschedparam(thread, policy, &param) };
        println!(
            "set {name}/{value}: process={by_process} thread={}",
            error_name(by_thread)
        );
    }
    for value in -1..=1 {
        let by_process = outcome(unsafe { libc::sched_setparam(0, &priority(value)) });
        let by_thread = unsafe { libc::pthread_setschedprio(thread, value) };
        println!(
            "priority {value}: process={by_process} thread={}",
            error_name(by_thread)
        );
    }
}

// A missing process is reported before a policy that does not exist.
fn report_processes() {
    let mut param = priority(0);
    let (own_pid, own_tid) = unsafe { (libc::getpid(), libc::gettid()) };
    for (name, pid) in [
        ("own pid", own_pid),
        ("own tid", own_tid),
        ("negative pid", -1),
        ("missing pid", c_int::MAX),
    ] {
        let policy = outcome(unsafe { libc::sched_getscheduler(pid) });
        let get = outcome(unsafe { libc::sched_getparam(pid, &mut param) });
        let set = outcome(unsafe { libc::sched_setscheduler(pid, libc::SCHED_OTHER, &param) });
        println!("{name}: policy={policy} get={get} set={set}");
    }
    let unknown = unsafe { libc::sched_setscheduler(c_int::MAX, UNKNOWN_POLICY, &param) };
    println!("missing pid, unknown policy: {}", outcome(unknown));
    let get = outcome(unsafe { libc::sched_getparam(0, ptr::null_mut()) });
    let set = outcome(unsafe { libc::sched_setscheduler(0, libc::SCHED_OTHER, ptr::null()) });
    println!("null parameters: get={get} set={set}");
}

fn report_attributes(label: &str, attr: *const pthread_attr_t) {
    let (mut inherit, mut policy) = (UNTOUCHED, UNTOUCHED);
    let mut param = priority(UNTOUCHED);
    unsafe {
        check(
            libc::pthread_attr_getinheritsched(attr, &mut inherit) == 0,
            "get inheritsched",
        );
        check(
            libc::pthread_attr_getschedpolicy(attr, &mut policy) == 0,
            "get schedpolicy",
        );
        check(
            libc::pthread_attr_getschedparam(attr, &mut param) == 0,
            "get schedparam",
        );
    }
    println!(
        "attributes {label}: explicit={} {policy}/{}",
        flag(inherit == libc::PTHREAD_EXPLICIT_SCHED),
        param.sched_priority
    );
}

fn check_attributes() {
    let mut attr = MaybeUninit::uninit();
    let attr = attr.as_mut_ptr();
    unsafe {
        check(libc::pthread_attr_init(attr) == 0, "attr init");
        report_attributes("initial", attr);
        check(
            libc::pthread_attr_setinheritsched(attr, libc::PTHREAD_EXPLICIT_SCHED) == 0,
            "set inheritsched",
        );
        check(
            libc::pthread_attr_setschedpolicy(attr, libc::SCHED_RR) == 0,
            "set schedpolicy",
        );
        check(
            libc::pthread_attr_setschedparam(attr, &priority(STORED_PRIORITY)) == 0,
            "set schedparam",
        );
        report_attributes("stored", attr);
        let unknown = libc::pthread_attr_setinheritsched(attr, 2);
        println!("attributes unknown inherit: {}", error_name(unknown));
        check(libc::pthread_attr_destroy(attr) == 0, "attr destroy");
    }
}

pub fn run() {
    drop_limits();
    report_current("initial");
    report_bounds();
    report_changes();
    report_current("after changes");
    report_processes();
    check_attributes();
}
