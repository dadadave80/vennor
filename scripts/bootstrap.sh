#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

if [ ! -d lib/v4-core/.git ]; then
  mkdir -p lib
  git clone https://github.com/Uniswap/v4-core.git lib/v4-core
fi
git -C lib/v4-core checkout d153b048868a60c2403a3ef5b2301bb247884d46
git -C lib/v4-core submodule update --init --recursive

if [ -x tooling/forge ]; then
  tooling/forge --version
elif command -v forge >/dev/null 2>&1; then
  forge --version
else
  printf '%s\n' 'Install Foundry v1.10.1 from its official release; see DEPENDENCIES.md.'
fi
if [ -x tooling/bun ]; then
  tooling/bun --version
elif command -v bun >/dev/null 2>&1; then
  bun --version
else
  printf '%s\n' 'Install Bun 1.4.5 to run the optional web demo; see DEPENDENCIES.md.'
fi
