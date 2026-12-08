#!/bin/sh
# npm "prepare": install lefthook's hooks into THIS repo's hooks dir.
# `lefthook install` writes to core.hooksPath. When that is a global dispatcher dir (e.g.
# ~/.config/git/hooks, which chains to $GIT_COMMON_DIR/hooks), installing there overwrote the
# dispatcher for every repo on the machine. Pin core.hooksPath for this one command instead
# (GIT_CONFIG_* reaches the git calls lefthook makes).
set -e
command -v git >/dev/null 2>&1 || exit 0
dir=$(git rev-parse --git-common-dir 2>/dev/null) || exit 0   # not a git checkout (tarball install)
dir=$(cd "$dir" && pwd -P)/hooks
GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0="$dir" \
  exec lefthook install --force
