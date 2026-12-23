# claude-tools

Pauses Claude Code just before a plan limit runs out, so it never spills into paid credits, and carries on when the limit
resets. Paused sessions lose nothing: it is the same process, stopped and started again.

It checks your usage once a minute. At 99% of any limit it pauses every Claude Code process on the machine. It needs
Linux and Node 23.6 or newer. There is nothing to build.

```bash
./install-monitor.sh                      # run it every minute from a systemd user timer
node ./claude-usage-monitor.ts --status   # is it working, and what has it paused?
```

In a container without systemd, run `node claude-usage-monitor.ts` once a minute yourself. While it has Claude paused, run
`node claude-usage-monitor.ts --hold=55` between those runs, so that a new session is stopped
within a fraction of a second instead of up to a minute.

| Setting | Effect |
|---|---|
| `CLAUDE_USAGE_MONITOR_PAUSE_PERCENT=98` | Pause at 98% instead of 99% (above 90, at most 100) |
| `CLAUDE_USAGE_MONITOR_PAUSE_WHEN_BLIND=1` | Also pause when usage cannot be read for 10 minutes (2 when it was last at 90% or more), or when no subscription is signed in |

Three more tools share the code: `claude-usage.ts` prints usage and limits as JSON, `claude-transcript.ts` copies a past
session to the clipboard, and `wsl-memory-watchdog.ts` shows a Windows notification before WSL runs out of memory (run it
every few minutes from a timer).

It reads usage from the endpoint behind Claude Code's own `/usage` screen. That is not a published API and may change.
How it works, and why, is in [CLAUDE.md](CLAUDE.md). This is not an Anthropic product.
