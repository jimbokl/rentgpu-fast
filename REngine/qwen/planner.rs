//! Experimental Qwen4 / DFlash2 policy. A single stateless C ABI call per round.
//! Linux object for Seppia, independently testable with rustc --test on Windows.
#![cfg_attr(not(test), no_std)]

#[repr(C)]
#[derive(Clone, Copy)]
pub struct Forecast {
    pub confidence: [f32; 7],
}

// Microseconds from the first S4 diagnostic run. Use a constant draft cost:
// the next verification width cannot change the cost of the draft already produced.
const VERIFY: [f32; 8] = [6388., 7133., 8135., 7752., 8555., 8943., 9481., 10153.];
const DRAFT: f32 = 1357.;

#[no_mangle]
pub extern "C" fn rengine_prefix(input: Forecast, cap: i32, calibrated: bool) -> i32 {
    let cap = cap.clamp(0, 7) as usize;
    let mut survival = 1.0;
    let mut expected = 1.0;
    let mut best = 0;
    let mut rate = if calibrated {
        1.0 / (DRAFT + VERIFY[0])
    } else {
        1.0 / 0.8
    };
    for (i, p) in input.confidence.into_iter().enumerate() {
        let k = i + 1;
        if calibrated && k > cap {
            break;
        }
        if !(0.0..=1.0).contains(&p) {
            break;
        }
        survival *= p;
        expected += survival;
        let cost = if calibrated {
            DRAFT + VERIFY[k]
        } else {
            1.0 + (i as f32) * 0.095
        };
        let next = expected / cost;
        if next > rate {
            best = k;
            rate = next;
        }
        // Only the linear reference policy has a constant marginal cost.
        if !calibrated && survival <= rate * 0.095 {
            break;
        }
    }
    // S4 applies the remaining context and generation limits after selection.
    best.min(cap) as i32
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn abi_and_bounds() {
        assert_eq!(core::mem::size_of::<Forecast>(), 28);
        for mode in [false, true] {
            for cap in -1..=8 {
                let score = |p| rengine_prefix(Forecast { confidence: [p; 7] }, cap, mode);
                assert_eq!(score(1.), cap.clamp(0, 7));
                for bad in [0., f32::NAN, -1., 2., f32::INFINITY] {
                    assert_eq!(score(bad), 0);
                }
            }
        }
    }

    #[test]
    fn lower_cost_at_three_can_change_the_choice() {
        let f = Forecast {
            confidence: [0.8, 0.5, 0.1, 0., 0., 0., 0.],
        };
        assert_eq!(rengine_prefix(f, 7, false), 2);
        assert_eq!(rengine_prefix(f, 7, true), 3);
        assert!(rengine_prefix(f, 2, true) <= 2);
    }

    #[test]
    fn exhaustive_reference_on_discrete_probabilities() {
        for mut bits in 0..16384_u32 {
            let confidence = core::array::from_fn(|_| {
                let p = [0., 0.2, 0.65, 1.][(bits & 3) as usize];
                bits >>= 2;
                p
            });
            for mode in [false, true] {
                let choice = rengine_prefix(Forecast { confidence }, 7, mode) as usize;
                let rate = |k: usize| {
                    let tokens = 1.0
                        + (1..=k)
                            .map(|j| confidence[..j].iter().product::<f32>())
                            .sum::<f32>();
                    let cost = if mode {
                        DRAFT + VERIFY[k]
                    } else if k == 0 {
                        0.8
                    } else {
                        1. + (k - 1) as f32 * 0.095
                    };
                    tokens / cost
                };
                for k in 0..=7 {
                    assert!(rate(choice) >= rate(k) * 0.999999);
                }
            }
        }
    }
}
