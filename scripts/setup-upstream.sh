#!/bin/sh
# Fetches the upstream WA-AKG gateway source and applies our build-only patch
# (see README §2 and upstream/wa-akg.Dockerfile.patch). No upstream runtime
# code is modified.
set -eu
cd "$(dirname "$0")/.."
if [ ! -d upstream/wa-akg ]; then
  git clone --depth 1 https://github.com/mrifqidaffaaditya/WA-AKG.git upstream/wa-akg
fi
if git -C upstream/wa-akg diff --quiet Dockerfile; then
  git -C upstream/wa-akg apply ../wa-akg.Dockerfile.patch
  echo "patch applied"
else
  echo "Dockerfile already patched (or diverged — review manually)"
fi
