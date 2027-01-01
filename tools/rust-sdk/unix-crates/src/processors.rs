use rayon::prelude::*;

const NUMBERS: u64 = 1000;

/// Linux rounds a container's share of a processor up in one crate and down in another.
#[cfg(not(target_family = "wasm"))]
fn counts() {}

#[cfg(target_family = "wasm")]
fn counts() {
    let count = std::thread::available_parallelism().unwrap().get();
    assert_eq!(num_cpus::get(), count);
    assert_eq!(rayon::current_num_threads(), count);
    #[cfg(target_feature = "atomics")]
    {
        // SAFETY: sysconf takes a number.
        let online = unsafe { nix::libc::sysconf(nix::libc::_SC_NPROCESSORS_ONLN) };
        assert_eq!(usize::try_from(online), Ok(count));
    }
    #[cfg(not(target_feature = "atomics"))]
    assert_eq!(count, 1);
}

pub fn check() {
    let sum: u64 = (0..NUMBERS).into_par_iter().sum();
    counts();
    println!("rayon {sum}");
}
