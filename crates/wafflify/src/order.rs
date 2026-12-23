//! One stable sort by an integer key, compiled once instead of once per element type.

use alloc::vec::Vec;

/// Longest list sorted by insertion, which needs no second list. The standard library's own cut
/// is 20.
const INSERTION_MAX: usize = 20;

/// Sorts `items` by `key`, keeping the order of equal keys.
pub fn sort_by_key<T>(items: &mut Vec<T>, key: impl Fn(&T) -> u64) {
    if items.len() <= INSERTION_MAX {
        insertion(items, key);
        return;
    }
    let mut order: Vec<(u64, u32)> = items.iter().map(key).zip(0u32..).collect();
    order.sort_unstable();
    let mut slots: Vec<Option<T>> = items.drain(..).map(Some).collect();
    items.extend(
        order
            .iter()
            .filter_map(|(_, from)| slots[*from as usize].take()),
    );
}

fn insertion<T>(items: &mut [T], key: impl Fn(&T) -> u64) {
    for end in 1..items.len() {
        let mut at = end;
        while at > 0 && key(&items[at - 1]) > key(&items[at]) {
            items.swap(at - 1, at);
            at -= 1;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::sort_by_key;
    use alloc::vec::Vec;

    #[test]
    fn matches_the_standard_stable_sort() {
        for length in [0usize, 1, 2, 19, 20, 21, 64, 500] {
            let mut state = length as u32 + 1;
            let mut items: Vec<(u32, usize)> = (0..length)
                .map(|at| {
                    state = state.wrapping_mul(1_103_515_245).wrapping_add(12_345);
                    ((state >> 16) % 17, at)
                })
                .collect();
            let mut expected = items.clone();
            expected.sort_by_key(|(key, _)| *key);
            sort_by_key(&mut items, |(key, _)| u64::from(*key));
            assert_eq!(items, expected);
        }
    }
}
