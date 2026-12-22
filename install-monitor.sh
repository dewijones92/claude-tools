#!/usr/bin/env bash
# Install the claude-usage-monitor systemd user timer (WSL).
# Generates the units with absolute paths (node is nvm-managed, so the unit
# cannot rely on PATH), reloads, and enables the timer. Re-run after moving
# the repo or upgrading node. Uninstall:
#   systemctl --user disable --now claude-usage-monitor.timer
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NODE="$(command -v node)"
# Use the config dir the systemd *daemon* reads - the shell's XDG_CONFIG_HOME
# can differ (it does on this machine) and units placed there are invisible
# to systemctl.
MANAGER_XDG="$(systemctl --user show-environment 2>/dev/null | sed -n 's/^XDG_CONFIG_HOME=//p')"
UNIT_DIR="${MANAGER_XDG:-$HOME/.config}/systemd/user"
mkdir -p "$UNIT_DIR"

cat > "$UNIT_DIR/claude-usage-monitor.service" <<EOF
[Unit]
Description=Claude usage monitor - toast each 5%% increment, kill Claude at 99%%

[Service]
Type=oneshot
ExecStart=$NODE $DIR/claude-usage-monitor.ts
EOF

cat > "$UNIT_DIR/claude-usage-monitor.timer" <<EOF
[Unit]
Description=Run claude-usage-monitor every minute

[Timer]
OnBootSec=2min
OnUnitActiveSec=1min
AccuracySec=5s

[Install]
WantedBy=timers.target
EOF

systemctl --user daemon-reload
systemctl --user enable --now claude-usage-monitor.timer
echo "installed. next runs:"
systemctl --user list-timers claude-usage-monitor.timer --no-pager
