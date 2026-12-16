#!/usr/bin/env bash
# Thin wrapper: staging is pure Node (stage-resources.mjs) because
# GitHub's Windows runner Git Bash lacks unzip/du/python3 (exit 127).
# The release workflow calls this script; keep the name stable.
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
exec node "$HERE/scripts/stage-resources.mjs"
