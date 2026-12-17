//! Shared pointer-drag interpolation and release-guaranteed state machine.
//!
//! Both the macOS and Windows backends run their physical drags through `run_drag`,
//! which guarantees that once the left mouse button is pressed it is always
//! released before returning—even when the drag is cancelled, runs out of time,
//! or an intermediate event fails.

use crate::failure::{Failure, Outcome, codes};

/// Default number of interpolated drag steps between start and end.
pub const DEFAULT_DRAG_STEPS: u32 = 10;

/// Upper bound on interpolated drag steps so a single drag stays bounded.
pub const MAX_DRAG_STEPS: u32 = 200;

/// Phases of a pointer drag checked against the caller's guard (`proceed`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DragPhase {
    /// Before moving the pointer to the start point.
    Move,
    /// After moving to the start point, right before pressing the left button.
    Down,
    /// Before each interpolated drag step (1-based).
    Step(u32),
}

/// Interpolated points along the straight path from `from` to `to`, ending at `to`.
pub(crate) fn drag_points(from: (f64, f64), to: (f64, f64), steps: Option<u32>) -> Vec<(f64, f64)> {
    let count = steps.unwrap_or(DEFAULT_DRAG_STEPS).clamp(1, MAX_DRAG_STEPS);
    (1..=count)
        .map(|step| {
            if step == count {
                to
            } else {
                let t = f64::from(step) / f64::from(count);
                (from.0 + (to.0 - from.0) * t, from.1 + (to.1 - from.1) * t)
            }
        })
        .collect()
}

/// Integer mouse-event delta for one drag step so the sum of deltas across all steps
/// equals the rounded total displacement rather than accumulating per-step rounding error.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn step_delta(prev: (f64, f64), at: (f64, f64)) -> (i64, i64) {
    (at.0.round() as i64 - prev.0.round() as i64, at.1.round() as i64 - prev.1.round() as i64)
}

/// Validates that both endpoints of a drag are finite numbers before any window or pointer call runs.
pub(crate) fn validate_points(from: (f64, f64), to: (f64, f64)) -> Outcome<()> {
    if !from.0.is_finite() || !from.1.is_finite() || !to.0.is_finite() || !to.1.is_finite() {
        return Err(Failure::refused(codes::INVALID_ARGS, "drag coordinates must be finite numbers"));
    }
    Ok(())
}

/// Combines a mid-drag failure with the outcome of the mandatory mouse-up cleanup,
/// preserving the original error context and surfacing any failed release.
fn finish_after_error(primary: Failure, release: Outcome<()>) -> Failure {
    match release {
        Ok(()) => primary.delivered(),
        Err(up_failure) => {
            let mut details = match primary.details {
                Some(serde_json::Value::Object(map)) => map,
                _ => serde_json::Map::new(),
            };
            details.insert("buttonStuck".to_string(), serde_json::Value::Bool(true));
            Failure::unconfirmed(primary.code, format!("{}; releasing the mouse button also failed: {}", primary.message, up_failure.message))
                .with_details(serde_json::Value::Object(details))
        }
    }
}

/// Runs a smooth left-button drag from `from` to `to` over caller-supplied event emitters:
///
/// 1. `proceed(DragPhase::Move)` -> `emit_move(from)`
/// 2. `proceed(DragPhase::Down)` -> `emit_down(from)`
/// 3. For each interpolated point `(step, point)`:
///    `proceed(DragPhase::Step(step))` -> `emit_drag(point, prev)`
/// 4. `emit_up(last)`
///
/// Once `emit_down` succeeds, `emit_up(last)` is always called before returning—even when a later
/// `proceed` or `emit_drag` fails—so the left mouse button is never left stuck pressed.
/// Any failure after `emit_move` succeeded is marked `delivered()`.
#[expect(clippy::too_many_arguments, reason = "four platform event emitters beside the drag arguments and guard")]
pub(crate) fn run_drag(
    from: (f64, f64),
    to: (f64, f64),
    steps: Option<u32>,
    proceed: &dyn Fn(DragPhase) -> Outcome<()>,
    mut emit_move: impl FnMut((f64, f64)) -> Outcome<()>,
    mut emit_down: impl FnMut((f64, f64)) -> Outcome<()>,
    mut emit_drag: impl FnMut((f64, f64), (f64, f64)) -> Outcome<()>,
    mut emit_up: impl FnMut((f64, f64)) -> Outcome<()>,
) -> Outcome<()> {
    validate_points(from, to)?;
    proceed(DragPhase::Move)?;
    emit_move(from)?;
    proceed(DragPhase::Down).map_err(Failure::delivered)?;
    let Some(_pressed) = crate::runs::PressedGuard::try_enter() else {
        return Err(Failure::delivered(Failure::refused(codes::TIMEOUT, "drag was cancelled")));
    };
    emit_down(from).map_err(Failure::delivered)?;
    let mut last = from;
    for (index, point) in drag_points(from, to, steps).into_iter().enumerate() {
        let step = (index + 1) as u32;
        if let Err(failure) = proceed(DragPhase::Step(step)) {
            // Always release at the last reached point so the mouse button is never stuck pressed.
            return Err(finish_after_error(failure, emit_up(last)));
        }
        if let Err(failure) = emit_drag(point, last) {
            return Err(finish_after_error(failure, emit_up(last)));
        }
        last = point;
    }
    emit_up(last).map_err(|up_failure| Failure::unconfirmed(up_failure.code, up_failure.message).with_details(serde_json::json!({ "buttonStuck": true })))
}

#[cfg(test)]
mod tests {
    use super::{DEFAULT_DRAG_STEPS, DragPhase, MAX_DRAG_STEPS, drag_points, run_drag};
    use crate::failure::{Delivery, Failure, codes};
    use std::cell::RefCell;

    #[derive(Debug, PartialEq)]
    enum Event {
        Move(f64, f64),
        Down(f64, f64),
        Drag { to: (f64, f64), from: (f64, f64) },
        Up(f64, f64),
    }

    #[test]
    fn interpolates_steps_and_clamps_bounds() {
        let default = drag_points((0.0, 0.0), (100.0, 50.0), None);
        assert_eq!(default.len(), DEFAULT_DRAG_STEPS as usize);
        assert_eq!(default[0], (10.0, 5.0));
        assert_eq!(default[4], (50.0, 25.0));
        assert_eq!(default.last(), Some(&(100.0, 50.0)));

        // Zero steps clamps to 1 step directly to the destination.
        assert_eq!(drag_points((10.0, 20.0), (40.0, 80.0), Some(0)), vec![(40.0, 80.0)]);
        // Excessively large step counts are capped at MAX_DRAG_STEPS.
        let capped = drag_points((0.0, 0.0), (10.0, 10.0), Some(5_000));
        assert_eq!(capped.len(), MAX_DRAG_STEPS as usize);
        assert_eq!(capped.last(), Some(&(10.0, 10.0)));
    }

    #[test]
    fn emits_move_down_interpolated_drags_and_up() {
        let log = RefCell::new(Vec::new());
        run_drag(
            (10.0, 20.0),
            (50.0, 60.0),
            Some(4),
            &|_| Ok(()),
            |(x, y)| {
                log.borrow_mut().push(Event::Move(x, y));
                Ok(())
            },
            |(x, y)| {
                log.borrow_mut().push(Event::Down(x, y));
                Ok(())
            },
            |to, from| {
                log.borrow_mut().push(Event::Drag { to, from });
                Ok(())
            },
            |(x, y)| {
                log.borrow_mut().push(Event::Up(x, y));
                Ok(())
            },
        )
        .expect("drag succeeds");

        assert_eq!(
            *log.borrow(),
            vec![
                Event::Move(10.0, 20.0),
                Event::Down(10.0, 20.0),
                Event::Drag { to: (20.0, 30.0), from: (10.0, 20.0) },
                Event::Drag { to: (30.0, 40.0), from: (20.0, 30.0) },
                Event::Drag { to: (40.0, 50.0), from: (30.0, 40.0) },
                Event::Drag { to: (50.0, 60.0), from: (40.0, 50.0) },
                Event::Up(50.0, 60.0),
            ]
        );
    }

    #[test]
    fn refuses_non_finite_coordinates_before_sending_anything() {
        let log = RefCell::new(Vec::new());
        for (from, to) in [((f64::NAN, 0.0), (10.0, 10.0)), ((0.0, 0.0), (f64::INFINITY, 10.0)), ((0.0, f64::NEG_INFINITY), (10.0, 10.0))] {
            let err = run_drag(
                from,
                to,
                Some(2),
                &|_| Ok(()),
                |(x, y)| {
                    log.borrow_mut().push(Event::Move(x, y));
                    Ok(())
                },
                |(x, y)| {
                    log.borrow_mut().push(Event::Down(x, y));
                    Ok(())
                },
                |to, from| {
                    log.borrow_mut().push(Event::Drag { to, from });
                    Ok(())
                },
                |(x, y)| {
                    log.borrow_mut().push(Event::Up(x, y));
                    Ok(())
                },
            )
            .expect_err("non-finite coordinates refused");
            assert_eq!((err.code, err.delivery), (codes::INVALID_ARGS, Delivery::NotDelivered));
        }
        assert!(log.borrow().is_empty());
    }

    #[test]
    fn sends_nothing_when_cancelled_before_move_and_does_not_press_when_cancelled_before_down() {
        let log = RefCell::new(Vec::new());
        let before_move = run_drag(
            (0.0, 0.0),
            (10.0, 10.0),
            Some(3),
            &|phase| if phase == DragPhase::Move { Err(Failure::refused(codes::TIMEOUT, "cancelled")) } else { Ok(()) },
            |(x, y)| {
                log.borrow_mut().push(Event::Move(x, y));
                Ok(())
            },
            |(x, y)| {
                log.borrow_mut().push(Event::Down(x, y));
                Ok(())
            },
            |_, _| Ok(()),
            |(x, y)| {
                log.borrow_mut().push(Event::Up(x, y));
                Ok(())
            },
        )
        .expect_err("cancelled before move");
        assert_eq!((before_move.code, before_move.delivery), (codes::TIMEOUT, Delivery::NotDelivered));
        assert!(log.borrow().is_empty());

        let before_down = run_drag(
            (5.0, 6.0),
            (15.0, 16.0),
            Some(3),
            &|phase| if phase == DragPhase::Down { Err(Failure::refused(codes::TIMEOUT, "cancelled")) } else { Ok(()) },
            |(x, y)| {
                log.borrow_mut().push(Event::Move(x, y));
                Ok(())
            },
            |(x, y)| {
                log.borrow_mut().push(Event::Down(x, y));
                Ok(())
            },
            |_, _| Ok(()),
            |(x, y)| {
                log.borrow_mut().push(Event::Up(x, y));
                Ok(())
            },
        )
        .expect_err("cancelled before down");
        assert_eq!((before_down.code, before_down.delivery), (codes::TIMEOUT, Delivery::Unknown));
        assert_eq!(*log.borrow(), vec![Event::Move(5.0, 6.0)]);
    }

    #[test]
    fn always_releases_mouse_up_when_cancelled_or_errored_mid_drag() {
        // Cancelled on step 1: releases at the start point.
        let log = RefCell::new(Vec::new());
        let err = run_drag(
            (10.0, 20.0),
            (50.0, 60.0),
            Some(4),
            &|phase| if phase == DragPhase::Step(1) { Err(Failure::refused(codes::TIMEOUT, "cancelled")) } else { Ok(()) },
            |(x, y)| {
                log.borrow_mut().push(Event::Move(x, y));
                Ok(())
            },
            |(x, y)| {
                log.borrow_mut().push(Event::Down(x, y));
                Ok(())
            },
            |to, from| {
                log.borrow_mut().push(Event::Drag { to, from });
                Ok(())
            },
            |(x, y)| {
                log.borrow_mut().push(Event::Up(x, y));
                Ok(())
            },
        )
        .expect_err("cancelled on step 1");
        assert_eq!((err.code, err.delivery), (codes::TIMEOUT, Delivery::Unknown));
        assert_eq!(*log.borrow(), vec![Event::Move(10.0, 20.0), Event::Down(10.0, 20.0), Event::Up(10.0, 20.0)]);

        // Cancelled on step 3: releases at step 2's reached position.
        log.borrow_mut().clear();
        let err = run_drag(
            (10.0, 20.0),
            (50.0, 60.0),
            Some(4),
            &|phase| if phase == DragPhase::Step(3) { Err(Failure::refused(codes::TIMEOUT, "timed out")) } else { Ok(()) },
            |(x, y)| {
                log.borrow_mut().push(Event::Move(x, y));
                Ok(())
            },
            |(x, y)| {
                log.borrow_mut().push(Event::Down(x, y));
                Ok(())
            },
            |to, from| {
                log.borrow_mut().push(Event::Drag { to, from });
                Ok(())
            },
            |(x, y)| {
                log.borrow_mut().push(Event::Up(x, y));
                Ok(())
            },
        )
        .expect_err("cancelled on step 3");
        assert_eq!((err.code, err.delivery), (codes::TIMEOUT, Delivery::Unknown));
        assert_eq!(
            *log.borrow(),
            vec![
                Event::Move(10.0, 20.0),
                Event::Down(10.0, 20.0),
                Event::Drag { to: (20.0, 30.0), from: (10.0, 20.0) },
                Event::Drag { to: (30.0, 40.0), from: (20.0, 30.0) },
                Event::Up(30.0, 40.0),
            ]
        );

        // Error in emit_drag on step 2: releases at step 1's reached position.
        log.borrow_mut().clear();
        let err = run_drag(
            (0.0, 0.0),
            (40.0, 0.0),
            Some(4),
            &|_| Ok(()),
            |(x, y)| {
                log.borrow_mut().push(Event::Move(x, y));
                Ok(())
            },
            |(x, y)| {
                log.borrow_mut().push(Event::Down(x, y));
                Ok(())
            },
            |to, from| {
                if to.0 > 15.0 {
                    return Err(Failure::refused(codes::INTERNAL, "event failed"));
                }
                log.borrow_mut().push(Event::Drag { to, from });
                Ok(())
            },
            |(x, y)| {
                log.borrow_mut().push(Event::Up(x, y));
                Ok(())
            },
        )
        .expect_err("emit_drag failed");
        assert_eq!((err.code, err.delivery), (codes::INTERNAL, Delivery::Unknown));
        assert_eq!(*log.borrow(), vec![Event::Move(0.0, 0.0), Event::Down(0.0, 0.0), Event::Drag { to: (10.0, 0.0), from: (0.0, 0.0) }, Event::Up(10.0, 0.0)]);
    }

    #[test]
    fn reports_mouse_up_failure_during_cleanup() {
        let err = run_drag(
            (0.0, 0.0),
            (20.0, 0.0),
            Some(2),
            &|phase| if phase == DragPhase::Step(1) { Err(Failure::refused(codes::TIMEOUT, "cancelled")) } else { Ok(()) },
            |_| Ok(()),
            |_| Ok(()),
            |_, _| Ok(()),
            |_| Err(Failure::refused(codes::INTERNAL, "SendInput refused")),
        )
        .expect_err("step cancel with failing mouse-up");
        assert_eq!((err.code, err.delivery), (codes::TIMEOUT, Delivery::Unknown));
        assert!(err.message.contains("cancelled"), "missing primary cause: {}", err.message);
        assert!(err.message.contains("SendInput refused"), "missing release failure: {}", err.message);
        assert_eq!(err.details, Some(serde_json::json!({ "buttonStuck": true })));

        let err = run_drag(
            (0.0, 0.0),
            (20.0, 0.0),
            Some(2),
            &|_| Ok(()),
            |_| Ok(()),
            |_| Ok(()),
            |_, _| Err(Failure::refused(codes::INTERNAL, "drag event failed")),
            |_| Err(Failure::refused(codes::INTERNAL, "up event failed")),
        )
        .expect_err("emit_drag failure with failing mouse-up");
        assert_eq!((err.code, err.delivery), (codes::INTERNAL, Delivery::Unknown));
        assert!(err.message.contains("drag event failed"), "missing primary cause: {}", err.message);
        assert!(err.message.contains("up event failed"), "missing release failure: {}", err.message);
        assert_eq!(err.details, Some(serde_json::json!({ "buttonStuck": true })));
    }

    #[test]
    fn step_deltas_sum_to_rounded_total_displacement() {
        let from = (100.0, 100.0);
        let to = (104.0, 115.0);
        let points = drag_points(from, to, None);
        let mut prev = from;
        let mut total = (0i64, 0i64);
        for point in points {
            let (dx, dy) = super::step_delta(prev, point);
            total.0 += dx;
            total.1 += dy;
            prev = point;
        }
        assert_eq!(total, (4, 15));
    }

    #[test]
    fn skips_mouse_down_when_cancelled_between_down_check_and_pressed_guard() {
        let id = 1_000_105;
        let _run = crate::runs::TypingRun::start(Some(id));
        let log = RefCell::new(Vec::new());
        let err = run_drag(
            (5.0, 6.0),
            (15.0, 16.0),
            Some(2),
            &|phase| {
                if phase == DragPhase::Down {
                    // Simulate a cancel arriving right after proceed(Down) checked cancellation.
                    crate::runs::cancel_input(id);
                }
                Ok(())
            },
            |(x, y)| {
                log.borrow_mut().push(Event::Move(x, y));
                Ok(())
            },
            |(x, y)| {
                log.borrow_mut().push(Event::Down(x, y));
                Ok(())
            },
            |to, from| {
                log.borrow_mut().push(Event::Drag { to, from });
                Ok(())
            },
            |(x, y)| {
                log.borrow_mut().push(Event::Up(x, y));
                Ok(())
            },
        )
        .expect_err("cancelled before entering pressed guard");
        assert_eq!((err.code, err.delivery), (codes::TIMEOUT, Delivery::Unknown));
        assert!(!crate::runs::input_pressed(id));
        assert_eq!(*log.borrow(), vec![Event::Move(5.0, 6.0)]);
    }

    #[test]
    fn handles_zero_distance_drag_cleanly() {
        let log = RefCell::new(Vec::new());
        run_drag(
            (25.0, 35.0),
            (25.0, 35.0),
            Some(2),
            &|_| Ok(()),
            |(x, y)| {
                log.borrow_mut().push(Event::Move(x, y));
                Ok(())
            },
            |(x, y)| {
                log.borrow_mut().push(Event::Down(x, y));
                Ok(())
            },
            |to, from| {
                log.borrow_mut().push(Event::Drag { to, from });
                Ok(())
            },
            |(x, y)| {
                log.borrow_mut().push(Event::Up(x, y));
                Ok(())
            },
        )
        .expect("zero-distance drag succeeds");
        assert_eq!(
            *log.borrow(),
            vec![
                Event::Move(25.0, 35.0),
                Event::Down(25.0, 35.0),
                Event::Drag { to: (25.0, 35.0), from: (25.0, 35.0) },
                Event::Drag { to: (25.0, 35.0), from: (25.0, 35.0) },
                Event::Up(25.0, 35.0),
            ]
        );
    }
}
