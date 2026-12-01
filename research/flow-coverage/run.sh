#!/bin/sh
# Rebuilds derived/ from the pinned config, then checks it against derived/SHA1SUMS.txt.
# fetch.py downloads into raw/ only what is not cached there yet; delete raw/ethereum-mainnet to refetch.
set -e
cd "$(dirname "$0")"
python3 -B fetch.py
python3 -B analyze.py
python3 -B verify.py
