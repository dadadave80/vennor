#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

# Initialize the scaffold pins and the dependency subtrees used by these remappings.
git submodule update --init --depth 1 --jobs 3
git -C lib/uniswap-hooks submodule update --init --depth 1 --jobs 2 -- lib/v4-core lib/v4-periphery
git -C lib/uniswap-hooks/lib/v4-core submodule update --init --depth 1 --recursive --jobs 3
git -C lib/uniswap-hooks/lib/v4-periphery submodule update --init --depth 1 -- lib/permit2

forge_bin=$(bash scripts/resolve-forge.sh)
"$forge_bin" --version
if [ -x tooling/bun ]; then
  tooling/bun --version
elif command -v bun >/dev/null 2>&1; then
  bun --version
else
  printf '%s\n' 'Install Bun 1.4.5 on PATH for the study SDK validators and web demo. See DEPENDENCIES.md.'
fi
