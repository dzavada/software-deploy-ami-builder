#!/usr/bin/env bash
# Start the web UI at http://127.0.0.1:8765 (override with HOST/PORT).
# The server reloads itself when the Python code in app/ changes (keeping this
# terminal's environment, including AWS credentials). Set SWDEPLOY_RELOAD=0 to turn
# that off. A reload interrupts a running deployment, so avoid editing app/ during one.
set -euo pipefail
cd "$(dirname "$0")"
if [ ! -d .venv ]; then
  python3 -m venv .venv
  .venv/bin/pip install -q --upgrade pip
  .venv/bin/pip install -q -r requirements.txt
fi
RELOAD=()
if [ "${SWDEPLOY_RELOAD:-1}" != "0" ]; then
  RELOAD=(--reload --reload-dir app)
fi
exec .venv/bin/uvicorn app.main:app --host "${HOST:-127.0.0.1}" --port "${PORT:-8765}" ${RELOAD[@]+"${RELOAD[@]}"} "$@"
