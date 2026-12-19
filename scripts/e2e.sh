#!/bin/bash
set -eau
cd "$(dirname "$0")/.."
if [ -z "${DEMO_PASSWORD:-}" ]; then source .local/trial.env; fi
npm run e2e
