# Claude Code tooling

Tools sharing `src/`. Plain TypeScript run directly by Node (>= 23.6) — **no build step**,
no bundler; `.ts` files are executed as-is and imports carry the `.ts` extension.

| Tool | What it is |
|---|---|
| `claude-usage-monitor.ts` | The usage tripwire + agent restore loop. Runs every minute from a systemd user timer. |
| `claude-usage.ts` | Token/cost usage plus live plan limits, as JSON on stdout. |
| `claude-transcript.ts` | fzf-pick any past session, export the whole transcript to the clipboard. |
| `wsl-memory-watchdog.ts` | Windows toast before the WSL VM runs out of memory. Runs every 5 minutes from its own timer. |
| `src/` | Shared: plan limits, kill, notify, logging, agents, session index/render. |

Four things every file should reach for rather than rewrite. Each of these previously had
four to six copies, and in every case at least one copy was subtly wrong:

| Module | Use it for | Don't |
|---|---|---|
| `src/process.ts` | `runCommand()` — any subprocess whose output you collect | Hand-roll `spawn` + `chunk.toString()` |
| `src/fs.ts` | `writeJsonAtomic()`, `readJsonFile()` / `readJsonOrReason()` | Repeat the mkdir → tmp → rename dance |
| `src/log.ts` | `createLogger()` — every message, every decision | `console.log` / `console.error` |
| `src/reset-timer.ts` | `earliestReset()` — ordering reset timestamps | Sort ISO strings |

The interactive fzf picker in `src/fzf.ts` deliberately does **not** use `runCommand`: it
inherits a TTY, streams items into stdin and treats an empty selection as cancellation, none
of which a collect-the-output helper should model.

## Keep this folder DRY and unified — this is a standing rule, not a preference

**Before writing any helper, search `src/` for one that already does it, and extend that
instead.** Duplication here is not a tidiness concern — it is how bugs hide. Every one of the
utilities above previously existed in four to six near-identical copies, and in each case at
least one copy was subtly wrong while the others were fine, so nothing looked broken:

- four subprocess wrappers, and only one decoded UTF-8 correctly (the other three corrupted
  multi-byte characters that straddled a chunk boundary);
- two reset-time comparisons, one ordering ISO strings as text;
- four atomic-write implementations, drifting in whether they created the directory;
- six read-JSON-and-guard blocks, disagreeing on missing versus corrupt.

The working rule:

1. **Reuse first.** Reach for `src/process.ts`, `src/fs.ts`, `src/log.ts`, `src/format.ts`,
   `src/jsonl.ts`, `src/json-values.ts` before writing anything new.
2. **The third copy is a refactor, not a copy.** Two similar things can wait; the moment a
   third appears, extract it into `src/` and migrate all three in the same change.
3. **One concept, one home.** Formatting lives in `format.ts`, process spawning in
   `process.ts`, disk JSON in `fs.ts`, logging in `log.ts`. If a new helper does not obviously
   belong to one of them, that is a signal the concept needs naming, not a new file per caller.
4. **Divergence must be deliberate and documented**, like the fzf picker above. An
   undocumented special case reads as an oversight and will be "unified" by the next person.
5. **When you unify, pin the behaviour with a test**, so the copy that was wrong cannot come
   back. `shared.test.ts` exists for exactly this.

Known remaining duplication, left alone on purpose: `compactCount` (`session-render.ts`) and
`humanCount` (`render-pretty.ts`) format token counts to different precision, and there are
three duration formatters tuned to different column widths. These differ in *output*, not
logic, so merging them behind a style flag would trade real duplication for a parameter nobody
reads. Revisit if a fourth appears.

## Commands

```bash
npm run check                  # THE GATE: typecheck + lint + tests. Run before every commit.
npm test                       # unit + integration (offline, safe, ~3s)
npm run lint                   # type-aware eslint, zero tolerance
npm run lint:fix               # auto-fixable subset
npm run typecheck              # tsc --noEmit
npm run e2e                    # E2E: real agent, real API, real kill (~1 min)
./install-hooks.sh             # opt-in pre-commit gate
./install-monitor.sh           # (re)install the systemd timer
node ./claude-usage-monitor.ts --status   # is the loop working, and if idle, why
```

## Shift-left: everything is an error, nothing is a warning

These tools run unattended on a five-minute timer, kill processes and resume agents. A defect
that reaches production here is expensive and invisible, so the cost of catching it at author
time is always worth paying. There is deliberately **no warning tier** anywhere:

- **`tsc` at maximum.** On top of `strict`: `noUncheckedIndexedAccess`,
  `exactOptionalPropertyTypes`, `noPropertyAccessFromIndexSignature`, `noImplicitReturns`,
  `noUnusedLocals`/`Parameters`, `noUncheckedSideEffectImports`, `allowUnreachableCode: false`,
  plus `erasableSyntaxOnly` (no enums, no parameter properties).
- **ESLint type-aware**, `strictTypeChecked` + `stylisticTypeChecked`, run with
  `--max-warnings 0 --report-unused-disable-directives`. Every rule is `error`; a stale
  disable comment is itself a failure.
- **Node warnings are fatal in tests**: `--throw-deprecation --pending-deprecation`, so a
  deprecation becomes a red test rather than a line nobody reads.
- **`engine-strict=true`** in `.npmrc` — the Node floor is enforced, not suggested.

Three rules carry deliberate, documented exceptions. Do not "clean them up":

- `no-console` is **off in the CLI entry points and `src/cli.ts`** (their console output is
  the product) and **on everywhere else in `src/`**, so library code cannot print behind a
  caller's back or corrupt a JSON stdout.
- `no-floating-promises` is **off in test files only** — `node:test`'s `test()` returns a
  promise the runner owns. Production code is at zero and must stay there.
- Two inline `eslint-disable`s mark **false positives that would become real bugs if
  "fixed"**, and each says so at the site: `session-render.ts` (`out.full` is a *getter* that
  flips mid-loop, but TS narrows it from the enclosing check and never widens) and
  `claude-transcript.ts` (`@types/node` types `stream.columns` as `number`, but it is
  `undefined` whenever the stream is not a TTY — i.e. every piped or systemd run).

## Rules that are easy to get wrong here

- **Never log to stdout.** `claude-usage.ts` emits JSON there and a stray line corrupts it for
  consumers. `src/log.ts` writes the human line to **stderr** and JSONL to
  `~/.cache/claude-usage/tools-log.jsonl`. Use it rather than `console.*` — the linter enforces
  this inside `src/`.
- **`paths.ts` resolves the cache root at import time.** Tests must set `XDG_CACHE_HOME`
  *before* importing anything that pulls it in — hence the `await import()` block at the top of
  `restore.test.ts`.
- **The systemd unit runs the file in place**, so edits take effect on the next tick with no
  reinstall. Re-run `install-monitor.sh` only after moving the repo or upgrading node.
- **Decode subprocess output with `setEncoding`, never `chunk.toString()`.** A multi-byte
  character split across a chunk boundary is silently corrupted — measured at 10 replacement
  characters in a 260KB payload. `runCommand` does this for you; `shared.test.ts` pins it.

## The tripwire: it pauses Claude, it does not kill it

At 99% of any watched limit the tripwire stops **every** Claude process, so no limit reaches
100% and spills into paid credits. It stops them by pausing.

```
99% ──► arm one-shot at resets_at ──► SIGSTOP every Claude process
                                              │
        all limits recover ──► SIGCONT ──► carries on, nothing lost
```

**Every breach pauses, unconditionally.** A paused session loses *nothing*: same process, same
context, same session id, same model — and crucially the session-only state that no CLI flag
can restore, **ultracode included**. There is no condition under which the tripwire decides for
itself to kill instead: not a distant reset, not a long freeze, not memory pressure. Two
earlier versions did decide — first from `resets_at`, then from measured pressure — and both
threw sessions away in cases where pausing would have been fine. Deciding badly is worse than
not deciding.

**Pausing is the cgroup v2 freezer, NOT `SIGSTOP`.** This is the single most important thing to
know before touching `src/freeze.ts`. `SIGSTOP` is fine for a background agent, which has no
controlling terminal, and is a trap on an interactive one: stopping a foreground job makes its
shell reclaim the terminal, so on `SIGCONT` the process reads the tty as a background job, is
hit with **`SIGTTIN`, and stops again immediately**. Nothing outside that terminal can break the
loop — only `fg` can. Measured: a session sat wedged through **15 consecutive ticks**, each
faithfully sending `SIGCONT` to no effect. Freezing a cgroup involves no signal and no job
control, so `tpgid` never changes and the process resumes exactly where it was, including
consuming input typed while it was paused. It also catches the **whole process tree**, fixing a
second defect: `SIGSTOP` orphaned an agent's spawned shell, which kept running after the agent
stopped.

Two consequences worth knowing:

- **Cgroups the monitor descends from are never frozen.** Freezing stops everything in a
  cgroup, so excluding pids is not enough. A background agent inherits the cgroup of whatever
  spawned it, so freezing an agent started from your session would freeze that session too — and
  a hand-run tick would deadlock itself. Production runs from a systemd unit with no Claude
  ancestors, so nothing is excluded there.
- **Granularity is per-scope, not per-session.** Before freezing, the monitor inspects the
  scope and its child cgroups, and skips a scope only if it holds another agent CLI
  (`FOREIGN_AGENTS` in `src/freeze.ts`: codex, gemini, opencode, aider) that is not the
  session's own child. Everything else in the scope freezes with the session, including
  dev servers, browsers and daemons it started, because those are routinely reparented away
  from the session and an allowlist of descendants skipped 5 of 22 sessions on 2026-11-13
  while credits were being spent. A process that exits mid-scan is ignored, not fatal.
  Administrative commands such as `claude plugin` are not session targets. A skipped session
  keeps consuming usage, so `freeze.shared-skipped` is a warning that needs attention; it logs
  `reason` and the `blockers` that caused it.

Where no usable freezer exists the code falls back to `SIGSTOP` and **logs that it did**, with
the caveat that an interactive session may then need `fg`.

**In a container that fallback is the normal path.** Every process there, the monitor included,
reports the root cgroup `/`, which cannot be frozen without freezing the monitor. Until 2026-12-22
the self-skip rule therefore skipped every session and logged it only at debug level, so nothing
was ever paused. Sessions in `/` are now paused one by one with `SIGSTOP`. Two settings exist for
an unattended box; unset, nothing changes:

| Variable | Effect |
|---|---|
| `CLAUDE_USAGE_MONITOR_PAUSE_PERCENT` | Pause at this instead of 99. Must be above 90 and at most 100; anything else keeps 99. `tick.start` logs the value in use. |
| `CLAUDE_USAGE_MONITOR_PAUSE_WHEN_BLIND=1` | Pause when usage has been unreadable for 10 minutes, or 2 minutes when the last reading was 90% or more, not just report it (`src/blind.ts`). Also pause when there is no subscription login at all: a Claude that runs then is on an API key, which is paid. `claude auth login` is never paused, so sign in with that; `/login` inside a session is paused. An expired token releases instead, once the breached window has reset, because only a running Claude renews the token that usage is read with. |

`--hold=SECONDS` pauses any Claude that starts during that time, looking five times a second, without reading usage. Run it
only between ticks, and only after a tick that paused: it pauses every session whatever the usage, and one that overlaps a
tick pauses again what the tick released. Without it a new session runs until the next tick. It narrows the gap and does
not close it: a request sent before the pause is still answered and still counts.

Thawing is **unconditional and idempotent** on every non-breaching tick, so there is no
frozen-pid list to lose and a crashed monitor cannot leave a session frozen beyond one tick.

**Kill-and-restore still exists, but only by request.** Create
`~/.cache/claude-usage/prefer-kill` and the tripwire captures the background agents, kills
everything, and rebuilds them when usage recovers (with their model, effort and permission mode
restored — but not ultracode, which no flag can carry). Delete the file to go back to freezing.
It goes through `killAllClaudeProcesses`, which **`SIGCONT`s before it `SIGTERM`s** — a stopped
process never handles the signal, so it would be `SIGKILL`ed without saving its session.

Accepted consequence: a frozen process keeps every page it had, so long freezes hold their
memory. If that ever exhausts the VM the kernel's OOM killer picks what dies instead of this
code. `--status` shows available memory so the situation is visible before it gets there.

Measured, not assumed (2026-08-08): a background agent frozen **mid-request** for 150s came
back `R (running)`, finished the 892-word reply it was streaming, and logged **zero** API
errors. A live interactive session survived the same for 120s.

Why not block the network instead — the obvious alternative? Four blockers on this machine:
`sudo` needs a password an unattended user timer does not have; the monitor polls the *same*
host it would be blocking, so it would blind itself; cgroup v2 here has no `net_cls`, so the
block cannot be scoped to Claude alone; and `api.anthropic.com` resolves IPv6, which is easy to
half-block and leak. `SIGSTOP` needs no root, is perfectly targeted, and reverses instantly.

Facts the design depends on, each established by experiment (2026-08-08) and cheap to
re-verify with `claude agents --json`:

- **`claude agents --json` is the authoritative source** — `kind`, `sessionId`, `cwd`, `pid`,
  and the originating prompt as `name`. No TTY needed, so it works from a systemd oneshot.
  Do not reconstruct any of this from `/proc`.
- **Capture must happen BEFORE the SIGTERM.** A killed background agent stops being listed
  once its daemon dies, so afterwards there is nothing left to rebuild the manifest from.
  `monitor.test.ts` asserts the log ordering for exactly this reason.
- **A listed background agent with no `pid` is a record, not a process.** Sessions that ended
  weeks ago keep appearing with `state: "blocked"` and no pid. Queueing those resurrects work
  nobody stopped — the first E2E run restored four from the previous month before the filter
  existed.
- **Resume forks.** `claude --bg --resume <sessionId> <prompt>` mints a *new* session id that
  carries the original context; it does not reuse the old one. Lineage is recorded in the
  manifest history, and the E2E follows it rather than guessing which new session is its own.
- **Restoring is gated at 90%, not 99%.** Coming back at 98% would just be killed on the next
  tick.
- **A resume starts from YOUR DEFAULTS, not the session's settings** — so they are read back out
  of the dying session's transcript and passed explicitly (`--model`, `--effort`,
  `--permission-mode`). Measured before the fix: an agent spawned
  `--model haiku --dangerously-skip-permissions` came back as `claude-opus-5` with
  `permissionMode: "auto"` — able to **block on a permission prompt with nobody watching**, and
  silently upgraded to the priciest model on the very path that runs *because* usage ran out.
  The model is only recoverable once a session has produced an assistant message, so an agent
  killed before its first reply has none; that case logs `manifest.settings.no-model` rather
  than changing model silently.
- **Ultracode cannot be restored.** There is no `--ultracode` CLI flag, and it is recorded
  nowhere — not in the transcript, not in `settings.json`, not in `~/.claude.json`. A session
  running ultracode that the tripwire kills **comes back with it off**, and no amount of flag
  passing changes that. Same for anything else that is session-state-only rather than a
  documented flag. If that matters for a long unattended run, re-assert it in the prompt.
- **Tool subprocesses survive the kill.** A shell an agent spawned is orphaned, not killed, so
  a file it was writing keeps growing after the agent is dead — never use a side effect as a
  liveness probe. Assert on the session JSONL.
- **Interactive sessions are killed but never restored.** You can see one die; a background
  agent dies unwatched, which is the point. (On the freeze path this distinction disappears:
  interactive sessions are paused and released just like background ones, losing nothing.)

Brakes: a per-window restore cap (`RESTORE_CAP`), a `MAX_ATTEMPTS` drop for poisoned entries,
and a kill-switch file at `~/.cache/claude-usage/restore-disabled` that stops restores without
uninstalling anything.

## Knowing it worked, after the fact

The tripwire fires rarely and unattended, so the moment it matters is one nobody watched. Three
layers exist purely so the answer is evidence rather than assumption:

- **Verification, not assertion.** Writing `1` to `cgroup.freeze` and logging success proves
  only that a write returned. Every write is followed by reading the value back AND sampling
  CPU time across 400ms, because a paused cgroup must burn **no CPU at all** — the one
  observation a silently-ineffective write cannot fake. Confirmed pauses log
  `freeze.verified`; unconfirmed ones log **`freeze.NOT-VERIFIED` at error level** with both
  CPU samples. On release the same check runs, where CPU *movement* is the confirmation.
  (Note the asymmetry: while paused, stillness is proof; once released, stillness only means
  idle and proves nothing — the log says so rather than claiming a pass.)
- **Named sessions, not pids.** `freeze.session` / `thaw.session` record each affected
  session's id, kind, name and cwd. A pid is meaningless a week later; a session id is not.
- **An append-only episode file** at `~/.cache/claude-usage/pause-episodes.jsonl`, which never
  rotates (the rolling log does, and the interesting event will be old by the time anyone
  asks). One record per pause and per release: which limits breached, which sessions, the
  verification evidence, and how long it was held.

`--status` prints the verdict per episode:

```
Pause episodes - did the tripwire actually work?
  ep-2026-08-08T11-08-20-510Z  2026-08-08T11:08:21  1 session(s)  VERIFIED paused  released, held 3s
      interactive thing-ed  /home/user/code/thing
      ok   freeze=1, no CPU used over 400ms
```

## Why the monitor ticks every minute, and no faster

The tick moved from 5 minutes to 1 on 2026-09-28, alongside the kill line moving from 95% to
99%. With 1% of headroom, five minutes of heavy use between ticks could carry a limit past 100%;
a one-minute tick shrinks that window to a minute.

The cost is bounded by the shared cache rather than by the timer. The usage endpoint 429s because
three pollers share one OAuth budget (the statusline, a `watch claude-usage.ts`, and the monitor),
and `plan-limits.ts` serves any reading under 60s old without a network call, so a one-minute
tick adds at most one request a minute and often none. A 429 once disabled the tripwire entirely;
it no longer can, because a tick works from the last good reading while it is younger than
`blindAfterMs()` allows. A reading dated in the future is never trusted. Going below a minute would buy nothing, since the cache would answer anyway. The
`resets_at` one-shot still arms an extra tick at the reset boundary. Do not add another poller.

## Testing pyramid

- **Unit** (`restore.test.ts`, `shared.test.ts`) — the decisions in isolation, plus the shared
  utilities. Mostly about when the loop *declines* to act, which is where its correctness
  lives. `shared.test.ts` also pins the bugs the old duplication was hiding: unicode chunk
  decoding, atomic writes, missing-vs-corrupt JSON, reset ordering, fzf field quoting.
- **Integration** (`monitor.test.ts`) — whole ticks as subprocesses inside a PID namespace
  (`unshare --pid --mount-proc`) against a fixture `HOME`, with `/mnt/c` bind-mounted empty so a
  test kill cannot pop a real desktop toast. `CLAUDE_CLI_BIN` substitutes a stub `claude` that
  answers `agents --json` with fixtures. The tests refuse to judge if they can see host
  processes.
- **E2E** (`e2e-restore-loop.ts`) — three phases against the real CLI. **Phase 0** starts a real
  *interactive* session in tmux, pauses it, and proves `tpgid` is unchanged, it was not
  `SIGSTOP`ped, and it answers a new prompt afterwards with **no `fg` needed** — the case that
  used to wedge. **Phase 1** pauses and releases a background agent (same session id, nothing
  lost). **Phase 2** kills and restores it. Agents are spawned via `systemd-run --user --scope`
  so they do not inherit this session's cgroup, and ticks run in their own scope exactly as the
  timer does — without that the freezer correctly refuses to act and the E2E would prove the
  opposite of what it means to.
  It opts into the kill path the same way a human would — by creating the file — so both are
  exercised on every run. It refuses to start when a second interactive session is alive, uses
  a scratch `XDG_CACHE_HOME` so live state is untouched, and forces the percentages via
  `CLAUDE_USAGE_MONITOR_FORCE_PERCENT` instead of waiting to really be at 99%.
  `--force` overrides that refusal — it prints each doomed session's `claude --resume` command
  first, because phase 2 really does kill them. Never make it the default.
