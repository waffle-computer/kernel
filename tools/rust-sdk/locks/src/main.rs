//! Prints what the C library's locks answer. Linux and Waffle must print the same lines.
mod conditions;
mod mutexes;
mod parking;
#[cfg(any(not(target_family = "wasm"), target_feature = "atomics"))]
mod threads;

/// Error numbers differ between the systems, so the lines name them.
fn name(code: libc::c_int) -> String {
    let known = match code {
        0 => "ok",
        libc::EBUSY => "EBUSY",
        libc::EDEADLK => "EDEADLK",
        libc::EINVAL => "EINVAL",
        libc::EPERM => "EPERM",
        libc::ETIMEDOUT => "ETIMEDOUT",
        _ => return format!("error {code}"),
    };
    known.to_string()
}

fn report<const N: usize>(label: &str, codes: [libc::c_int; N]) {
    println!("{label}: {}", codes.map(name).join(" "));
}

fn main() {
    let mode = std::env::args().nth(1).unwrap();
    match mode.as_str() {
        "locks" => {
            mutexes::attributes();
            mutexes::kinds();
            conditions::untimed();
            conditions::realtime();
            conditions::monotonic();
            conditions::refusals();
            parking::unwoken();
        }
        #[cfg(any(not(target_family = "wasm"), target_feature = "atomics"))]
        "threads" => {
            threads::contention();
            threads::wakes();
            threads::signals();
            parking::woken();
        }
        _ => panic!("unknown case {mode}"),
    }
}
