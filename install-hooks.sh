#!/usr/bin/env bash
# Install a pre-commit hook that runs the check gate.
#
# Uninstall: rm "$(git rev-parse --git-dir)/hooks/pre-commit"
# Bypass once: git commit --no-verify
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOOK_DIR="$(git -C "$DIR" rev-parse --absolute-git-dir)/hooks"
HOOK="$HOOK_DIR/pre-commit"
MARKER="# claude-tools-check"

if [[ -e "$HOOK" ]] && ! grep -q "$MARKER" "$HOOK"; then
  echo "refusing to overwrite an existing pre-commit hook that isn't ours: $HOOK" >&2
  echo "merge it by hand, or remove it first." >&2
  exit 1
fi

mkdir -p "$HOOK_DIR"
cat > "$HOOK" <<EOF
#!/usr/bin/env bash
$MARKER
set -euo pipefail
echo "running the check gate (typecheck + lint + tests)..."
cd "$DIR"
npm run check
EOF
chmod +x "$HOOK"

echo "installed: $HOOK"
