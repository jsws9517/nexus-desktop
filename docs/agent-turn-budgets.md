# Agent Turn / Token / Time Budgets — Where Each Knob Lives

> Scope: nexus-desktop run/turn/time budgets across the config surfaces.
> Module keywords: **agent lifecycle, run budget, turn budget, checkpoint,
> token budget, watchdog, sub-agent role budget, stream idle, ACP deadline**.
>
> Goal: one page that answers "which file do I edit to change X?" and "why did
> my long task stop?" without spelunking through five config surfaces.
>
> Related: `docs/permissions-modes.md`, `docs/harness-correction-loop.md`,
> `docs/core-desktop-decoupling.md`.

## The one idea

There are four **different** budgets, and only one of them decides whether the
TASK is allowed to continue:

| Budget | Lifetime | Hitting it means |
|---|---|---|
| **turn** (per cycle) | one LLM cycle inside a chat | a **checkpoint**: continue in a new cycle |
| **run** | one user message / one automation run | the real hard boundary: stop, with evidence |
| **session** | the whole conversation | statistics + security only; never "is the task done" |
| **security** | one boundary crossing | stop immediately, never resume |

A turn cap is NOT the end of the task. The historical bug this document tracks:
`runLlmTurn()` ended the whole chat at `maxTurns` (`turns_exhausted`) and the
run was abandoned — so a 25-turn cap killed healthy long work, and the only
mitigation was a relaxation gated on
`unattended && spendMode==='coding' && inferTaskKind(input)==='coding'`, which
missed `auto` users, scheduled runs, and any follow-up ("继续") classified as
`chat`.

Phase 0 fixed the policy and the counters; Phase 1 (core, landed) removed the
kill at the source: the core now continues in a new cycle and calls the run
budget the only hard stop (see "Core checkpoint" below).

**Terminal vs resumable** (target contract):

- Terminal: `done`, user Stop (`esc`/`user`), `security`, run budget exhausted.
- Resumable pause: `turns_exhausted`, `stalled`/idle, `thinking_loop`,
  `repetition`, correction L4 `loop_no_progress`, session-budget breach.

## Surfaces

| Surface | File | Loaded by | Model-editable? | Resets |
|---|---|---|---|---|
| Per-chat turn budget | `~/.nexus/config.json` → `maxTurns` | core `ConfigManager` at Agent construction | yes | every `chat()` cycle |
| Per-role sub-agent budget | `~/.nexus/config.json` → `subAgents.maxTurns.<role>` | core `getSubAgentMaxTurns(role)` | yes | every sub-agent spawn |
| Run policy (tier floors + continuity) | `~/.nexus/desktop.json` → `runContinuity` (+ legacy `spendMode.relax`) | desktop `desktop-config.ts` (mtime-cached) → `src/shared/run-policy.ts` | yes (host-side) | per run |
| Run watchdogs + correction budgets | `~/.nexus/correction.json` → `session.*` / `budget.*` / `thresholds.*` / `immutablePaths` / `networkAllowlist` | desktop `correction-config.ts` per `beginCorrectionTurn` | **no** | run-scoped |
| ACP remote deadline | `~/.nexus/config.json` → `acp.timeouts.*` | core `timeout-config.ts` | partly | per ACP prompt |

### Why the split is intentional

1. **config.json is model-editable.** Turn budgets the model itself consumes,
   and sub-agent role budgets, live here because the model already operates
   under them; moving them elsewhere would let it raise its own ceiling.
2. **desktop.json is host-only.** The model never touches it. The run policy is
   a *host* decision ("how much room does one run get"), readable via
   `/billing status` but never persisted by the model.
3. **correction.json must survive relaxation.** `session.maxWallClockMs`,
   `immutablePaths` and `networkAllowlist` are safety inputs; the model has no
   write path to them.

## Run policy (Phase 0, landed)

`src/shared/run-policy.ts` resolves the per-cycle turn floors and the run
limits from **billing tier + autonomy**, not from a task-string guess:

| Spend mode | turns / cycle | sub-agent / cycle | stream idle | continuity |
|---|---:|---:|---:|---|
| `coding` (subscription) | 300 | 90 | 10 min | auto |
| `free` | 200 | 60 | 10 min | auto |
| `token` (pay-per-call) | configured value | configured value | 5 min | manual |
| unattended / automation | max(tier, 300 / 90) | max(tier, 90) | 10 min | auto |

Precedence: explicit `runContinuity` field → autonomy floor → tier default →
legacy `spendMode.relax` as an extra floor. Floors are never ceilings
(`Math.max` against the configured value) and are restored in `finally` after
every `runTurn()`.

```json
// ~/.nexus/desktop.json
"runContinuity": {
  "mode": "auto",              // auto | manual | off  (off = old behaviour)
  "maxMinutes": 360,           // hard wall clock for one run; 0 = no cap
  "maxCycles": 30,
  "turnsPerCycle": 0,          // 0 = tier default
  "subAgentTurnsPerCycle": 0,
  "streamIdleMs": 0,           // 0 = tier default
  "continueOn": ["turn_cap", "stalled", "thinking_loop", "repetition", "budget"]
}
```

Unknown keys / out-of-range numbers are dropped by the normalizer, so a
hand-edited garbage value can never widen a safety limit. Accepted ranges:
`maxMinutes` 0–1440, `maxCycles` 1–200, `turnsPerCycle` /
`subAgentTurnsPerCycle` 1–1000, `streamIdleMs` 5 s–60 min.

## Run budget (Phase 0, landed)

`src/agent/session-budget.ts` (class name historical) is now **run-scoped**:

- `beginRun()` is called from `beginCorrectionTurn()` — one user message or one
  automation run = one budget. Session totals survive for `getSessionStats()`
  diagnostics but never gate a turn.
- The wall clock counts **active** time: the gap between two steps is capped at
  5 minutes, so a conversation continued a day later cannot trip the 6h cap on
  its first new message.
- A step classified as **progress** clears the probe window, so the 30th
  legitimate `npm test` of a long repair is not a "spin". Repetition only
  accumulates inside a no-progress window.

## Stream idle window

`chunkIdleMs` is a spend-tier knob: 10 minutes for `coding`/`free`/autonomy,
5 minutes for `token`. The desktop applies it as a runtime **merge**
(`applyConfigTimeouts` in the core no longer replaces the whole layer), so it
cannot wipe a user's `acp.timeouts` values.

Idle timeout handling remains: a stream that produces **zero** text is retried
once (Phase 1), a half-streamed answer becomes a resumable pause, never a
silently dropped task.

## Abort attribution (Phase 0, landed)

`Agent.abort(interrupter)` now records **who** stopped the turn:

| Interrupter | `abortedByUser` | Terminal reason | Resumable? |
|---|---|---|---|
| `user` / `esc` | yes | `abort` | no |
| `security` | no | `security` | no |
| `watchdog` / `timeout` / `shutdown` / `crash` / `process_exit` / `system` | no | `deadline` | yes |

The reason is exposed as `agent.getAbortReason()` and on the `turn_end` event
(`abortReason`). Before this, every `abort()` call set `abortedByUser = true`,
so a watchdog kill was reported as "stopped by user" and no host could decide
whether to resume.

## Default values (quick reference)

| Knob | Default | Where to override |
|---|---|---|
| `maxTurns` (main chat) | 25 | `config.json` top-level `maxTurns` (1–1000) |
| `subAgents.maxTurns.general` | 8 | `config.json.subAgents.maxTurns.general` |
| `subAgents.maxTurns.tester` / `committer` | 4 | `config.json.subAgents.maxTurns.*` |
| `subAgents.maxTurns.office` / `tdd` / `skill-fixer` | 12 / 10 / 8 | `config.json.subAgents.maxTurns.*` |
| Run turns/cycle (coding / free) | 300 / 200 | `desktop.json` `runContinuity.turnsPerCycle` |
| Run sub-agent turns/cycle | 90 / 60 | `desktop.json` `runContinuity.subAgentTurnsPerCycle` |
| Run wall clock | 6h | `desktop.json` `runContinuity.maxMinutes` (0–1440) |
| Run cycles | 30 | `desktop.json` `runContinuity.maxCycles` |
| Stream idle (coding / token) | 10 min / 5 min | `desktop.json` `runContinuity.streamIdleMs` |
| `session.maxWallClockMs` | 6h (active time) | `correction.json` `session.maxWallClockMs` |
| `session.maxNoProgressSteps` | 40 | `correction.json` `session.maxNoProgressSteps` |
| `session.maxRepeatProbes` | 20 | `correction.json` `session.maxRepeatProbes` |
| `budget.l1PerTurn` / `l2` / `l3` | 2 / 1 / 1 | `correction.json` `budget.*` (spend-scaled) |
| `thresholds.loop.frozenSteps` | 4 | `correction.json` (per task-kind override) |
| `acp.timeouts.turnAbsoluteMs` | 20 min | `config.json` `acp.timeouts.turnAbsoluteMs` |

## Code reference

- `src/shared/run-policy.ts` — tier defaults, autonomy floor, normalizer,
  `resolveRunPolicy()`, `describeRunPolicy()`
- `src/agent/service.ts` — `runTurn(input, origin)` (resolve → apply floors →
  restore → `setRunPolicy`), `resolveRunPolicy()`, `beginCorrectionTurn()`,
  `noteSessionProgress()`, `/billing long`
- `src/agent/desktop-config.ts` — `readRunContinuity()`,
  `readSpendModeOverride()` (legacy floor)
- `src/agent/session-budget.ts` — run-scoped `SessionBudget`, active wall
  clock, probe-window reset
- `src/agent/correction-config.ts` — `CorrectionConfig`, defaults, spend scale
- core `nexus-coder/src/llm/timeout-config.ts` — runtime timeout layer (merge)
- core `nexus-coder/src/agent.ts` — `abort()` attribution,
  `getAbortReason()`, `runLlmTurn()` checkpoint (`checkpointDecision`),
  `setRunPolicy()` / `getRunProgress()`
- core `nexus-coder/src/run-policy.ts` — `RunPolicy`, `DEFAULT_RUN_POLICY`,
  `checkpointDecision()`, `describeRunBudget()`

## How to change a budget (cheat sheet)

- "My chat keeps hitting the turn ceiling" → the tier floor already covers
  `coding`/`free`; for `token` raise `config.json` `maxTurns`, or opt in with
  `runContinuity.turnsPerCycle`.
- "My sub-agent gives up too early" → `config.json`
  `subAgents.maxTurns.<role>`, or `runContinuity.subAgentTurnsPerCycle`.
- "Set it and forget it for one run" → `desktop.json`
  `runContinuity.maxMinutes` (up to 24h; 0 = no wall-clock cap), or in-session
  `/billing long auto 240`.
- "Something stopped my long task and I want the old behaviour" →
  `desktop.json` `runContinuity.mode: "off"`, or `/billing long off`.
- "Stop after 3h instead of 6h" → `runContinuity.maxMinutes: 180` or
  `correction.json` `session.maxWallClockMs`.
- "See what the harness decided" → `/billing status` prints the effective run
  policy (`describeRunPolicy`); `/billing long` prints the raw settings and
  accepts `auto|manual|off`, `minutes <n>`, `cycles <n>`.

## Core checkpoint (Phase 1, landed)

`src/run-policy.ts` in **nexus-coder** and `Agent.setRunPolicy()` make the
per-cycle cap a real checkpoint:

- At `currentTurn > maxTurns` the core calls `checkpointDecision()` instead of
  ending the task. `auto` starts a new cycle (same conversation, tools, plan,
  context) and emits `run_checkpoint { action: 'resume', cycle, maxCycles,
  turnsPerCycle, runTurns, runMs }`; `manual` pauses at the boundary with
  `action: 'pause'` plus the resumable `turns_exhausted` reason; `off` is the
  legacy behaviour.
- The run limits (`maxCycles`, `maxTurnsPerRun`, `maxRunMs`) are checked
  *before* the mode, so `auto` can never out-live them. A run that spends one
  stops with the terminal `run_budget` reason (blocked notice + evidence such
  as `run budget exhausted: cycles 30/30 · turns 9000 · wall clock 361/360
  min`), not with an endless loop and not with a misleading "exhausted" failure.
- Core defaults (standalone CLI/ACP): `auto`, 4 cycles, no wall clock. The
  desktop overrides them per run with the resolved `runContinuity` (coding:
  `auto` / 30 cycles / 6h).
- The desktop renders a system line on every checkpoint (`↻ … segment 2/30`)
  and logs it, so a long unattended run is legible instead of looking like it
  restarted.

## Roadmap (remaining phases)

1. **Recover-first guards** — thinking loop / repetition / correction L4 /
   session budget / idle stream become steer → pause → resume; abort only after
   two cycles without progress.
2. **Crash recovery** — persist run state, resume a `turn_lost` run after a
   worker/app restart (auto for automation/unattended, prompt for interactive).
