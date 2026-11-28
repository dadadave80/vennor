#!/usr/bin/env bash
set -euo pipefail

# Run from the project root. An explicit override must resolve or fail.
candidate="${VENNOR_FORGE:-${MANDATE_FORGE:-}}"
if [[ -z "$candidate" ]]; then
  if [[ -x tooling/forge ]]; then candidate=./tooling/forge; else candidate=forge; fi
fi
path=$(command -v -- "$candidate") && [[ -f "$path" && -x "$path" ]] || {
  printf 'Cannot execute Foundry binary: %s\n' "$candidate" >&2
  exit 1
}
if [[ "$path" != /* ]]; then path="$PWD/$path"; fi
printf '%s\n' "$path"
