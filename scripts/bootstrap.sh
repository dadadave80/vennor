#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

if [ ! -d lib/v4-core/.git ]; then
  mkdir -p lib
  git clone https://github.com/Uniswap/v4-core.git lib/v4-core
fi
git -C lib/v4-core checkout d153b048868a60c2403a3ef5b2301bb247884d46
git -C lib/v4-core submodule update --init --recursive

forge_bin=$(bash scripts/resolve-forge.sh)
"$forge_bin" --version
if [ -x tooling/bun ]; then
  tooling/bun --version
elif command -v bun >/dev/null 2>&1; then
  bun --version
else
  printf '%s\n' 'Install Bun 1.4.5 on PATH for the study SDK validators and web demo. See DEPENDENCIES.md.'
fi
