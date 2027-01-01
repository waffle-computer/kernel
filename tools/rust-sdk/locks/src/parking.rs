use parking_lot_core::{DEFAULT_PARK_TOKEN, ParkResult};
use std::time::{Duration, Instant};

fn park(key: &u8, valid: bool, deadline: Option<Instant>) -> ParkResult {
    let address = std::ptr::from_ref(key).addr();
    unsafe {
        parking_lot_core::park(
            address,
            || valid,
            || {},
            |_, _| {},
            DEFAULT_PARK_TOKEN,
            deadline,
        )
    }
}

pub fn unwoken() {
    let key = 0;
    let deadline = Instant::now() + Duration::from_millis(20);
    println!("refused park: {:?}", park(&key, false, None));
    println!("expired park: {:?}", park(&key, true, Some(Instant::now())));
    println!("timed park: {:?}", park(&key, true, Some(deadline)));
    assert!(Instant::now() >= deadline);
}

#[cfg(any(not(target_family = "wasm"), target_feature = "atomics"))]
pub fn woken() {
    const TOKEN: parking_lot_core::UnparkToken = parking_lot_core::UnparkToken(7);
    let distant = Instant::now() + Duration::from_secs(3600);
    for deadline in [None, Some(distant)] {
        let key = 0;
        let result = std::thread::scope(|scope| {
            let parked = scope.spawn(|| park(&key, true, deadline));
            let address = std::ptr::from_ref(&key).addr();
            let unpark = || unsafe { parking_lot_core::unpark_one(address, |_| TOKEN) };
            while unpark().unparked_threads == 0 {
                std::thread::yield_now();
            }
            parked.join().unwrap()
        });
        assert_eq!(result, ParkResult::Unparked(TOKEN));
        println!("woken park: {result:?}");
    }
}
