//! `libc-clock-parity.c`: the clocks a program reads through libc.

use crate::sys::{check, flag};
use libc::{clockid_t, timespec};

const UPTIME_SLACK: f64 = 2.0;
const READINGS: usize = 1000;
const SLEEP_NS: i64 = 20_000_000;
const NS_PER_SECOND: i64 = 1_000_000_000;
const YEAR_2020: i64 = 1_577_836_800;

fn now_ns(clock: clockid_t) -> i64 {
    let mut value = timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    check(
        unsafe { libc::clock_gettime(clock, &mut value) } == 0,
        "clock_gettime",
    );
    value.tv_sec as i64 * NS_PER_SECOND + value.tv_nsec as i64
}

fn check_readings() {
    let (mut non_negative, mut ordered) = (true, true);
    let mut previous = now_ns(libc::CLOCK_MONOTONIC);
    for _ in 0..READINGS {
        let current = now_ns(libc::CLOCK_MONOTONIC);
        non_negative &= current >= 0;
        ordered &= current >= previous;
        previous = current;
    }
    let monotonic = now_ns(libc::CLOCK_MONOTONIC);
    let boottime = now_ns(libc::CLOCK_BOOTTIME);
    let clocks = [
        libc::CLOCK_REALTIME,
        libc::CLOCK_MONOTONIC,
        libc::CLOCK_BOOTTIME,
    ];
    let resolved = clocks.iter().all(|&clock| {
        let mut resolution = timespec {
            tv_sec: 0,
            tv_nsec: 0,
        };
        let read = unsafe { libc::clock_getres(clock, &mut resolution) };
        read == 0 && resolution.tv_sec == 0 && resolution.tv_nsec > 0
    });
    println!(
        "monotonic: non-negative={} never-decreases={} boottime>=monotonic={} resolution={}",
        flag(non_negative),
        flag(ordered),
        flag(boottime >= monotonic),
        flag(resolved)
    );
    println!(
        "realtime: after-2020={}",
        flag(now_ns(libc::CLOCK_REALTIME) > YEAR_2020 * NS_PER_SECOND)
    );
}

fn check_uptime() {
    let before = now_ns(libc::CLOCK_BOOTTIME);
    let text =
        std::fs::read_to_string("/proc/uptime").unwrap_or_else(|_| crate::sys::fail("read uptime"));
    let fields: Vec<f64> = text
        .split_whitespace()
        .filter_map(|field| field.parse().ok())
        .collect();
    check(fields.len() == 2, "read uptime");
    let after = now_ns(libc::CLOCK_BOOTTIME);
    let low = before as f64 / 1e9 - UPTIME_SLACK;
    let high = after as f64 / 1e9 + UPTIME_SLACK;
    println!(
        "uptime: agrees-with-boottime={} idle-non-negative={}",
        flag(fields[0] >= low && fields[0] <= high),
        flag(fields[1] >= 0.0)
    );
}

fn spec(ns: i64) -> timespec {
    timespec {
        tv_sec: (ns / NS_PER_SECOND) as _,
        tv_nsec: (ns % NS_PER_SECOND) as _,
    }
}

fn check_sleeps() {
    let start = now_ns(libc::CLOCK_MONOTONIC);
    check(
        unsafe { libc::nanosleep(&spec(SLEEP_NS), core::ptr::null_mut()) } == 0,
        "nanosleep",
    );
    let relative = now_ns(libc::CLOCK_MONOTONIC) - start;
    let target = now_ns(libc::CLOCK_MONOTONIC) + SLEEP_NS;
    let none = core::ptr::null_mut();
    let monotonic = libc::CLOCK_MONOTONIC;
    check(
        unsafe { libc::clock_nanosleep(monotonic, libc::TIMER_ABSTIME, &spec(target), none) } == 0,
        "absolute",
    );
    let woke = now_ns(monotonic);
    let past = unsafe { libc::clock_nanosleep(monotonic, libc::TIMER_ABSTIME, &spec(0), none) };
    let invalid = timespec {
        tv_sec: 0,
        tv_nsec: NS_PER_SECOND as _,
    };
    let invalid = unsafe { libc::clock_nanosleep(monotonic, 0, &invalid, none) };
    println!(
        "sleep: relative-at-least={} absolute-at-least={} past={past} invalid-nsec={}",
        flag(relative >= SLEEP_NS),
        flag(woke >= target),
        if invalid == libc::EINVAL {
            "EINVAL"
        } else {
            "other"
        }
    );
}

pub fn run() {
    check_readings();
    check_uptime();
    check_sleeps();
}
