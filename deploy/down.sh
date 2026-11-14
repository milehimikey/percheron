#!/bin/sh
# Stop the control plane. Data and secrets stay where they are.
#   sh deploy/down.sh
set -eu
docker rm -f percheron-ledger percheron-axon >/dev/null 2>&1 || true
echo "[down] stopped the ledger service and Axon Server; their data is kept"
