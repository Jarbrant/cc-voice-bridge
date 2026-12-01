# Plan: LiveKit silent calls on low-memory Render

## Evidence (2026-12-01)
- Render repeatedly restarts the service; the exact restart cause is still unconfirmed.
- The worker registers with LiveKit, a SIP job is offered and accepted.
- No `lk_job_entry_started` appears in the supplied call logs.
- The service runs the bridge, the LiveKit worker and a prewarmed job process on a small instance.
- `--max-old-space-size=192` limits JS heap, not native modules or total RSS.

## Hypothesis
The worker may be unable to spawn/initialize its job process before a service restart. Memory pressure is plausible but not proven. SIP, OpenAI and configuration faults remain possible.

## Build, phase 1
1. Default `LIVEKIT_IDLE_PROCESSES=0` to avoid always retaining a warmed job process. Permit explicitly setting `1` for larger instances.
2. Emit minimal per-process RSS/heap/external metrics at acceptance and job entry; log child exit code and signal.
3. Keep the existing allowlist, time limits, original AI configuration, and disabled-by-default noise cancellation unchanged.
4. Add unit tests and run GitHub Actions checks.

## Acceptance and rollout
- Merge only after GitHub CI succeeds.
- Render auto-deploy is off; explicitly deploy the new main commit.
- Make one incoming pilot call from an allowlisted number.
- Capture `lk_job_accepted`, `lk_job_entry_started`, `lk_room_connected`, `lk_session_started`, `lk_greeting_requested`.
- Compare Render Events and Metrics with process RSS and child exit events.
- If entry now runs but the session fails, fix the error revealed at the next stage.
- If cold-start timeout or OOM occurs, revert to `LIVEKIT_IDLE_PROCESSES=1` or evaluate a larger plan only with evidence.

## Limitations
CI cannot simulate real SIP media or OpenAI billing/availability. A passing test run does not mean the user heard audio.
