#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
SERVER_DIR="${PLUGIN_ROOT}/server"
VENV_DIR="${SERVER_DIR}/.venv"
REQ_FILE="${SERVER_DIR}/requirements.txt"
ENV_FILE="${SERVER_DIR}/.env"
ENV_EXAMPLE="${SERVER_DIR}/.env.example"

echo "[PAL Council] Setting up Python environment in ${VENV_DIR} ..."

if command -v uv >/dev/null 2>&1; then
  uv venv "${VENV_DIR}" --python 3.12
  uv pip install --python "${VENV_DIR}/bin/python" -r "${REQ_FILE}"
else
  PYTHON_BIN="${PYTHON_BIN:-python3}"
  "${PYTHON_BIN}" -m venv "${VENV_DIR}"
  "${VENV_DIR}/bin/python" -m pip install --upgrade pip
  "${VENV_DIR}/bin/python" -m pip install -r "${REQ_FILE}"
fi

if [ ! -f "${ENV_FILE}" ] && [ -f "${ENV_EXAMPLE}" ]; then
  cp "${ENV_EXAMPLE}" "${ENV_FILE}"
  echo "[PAL Council] Created initial server/.env from .env.example"
fi

echo "[PAL Council] Setup complete! Open Antigravity -> Plugins -> PAL Council to configure your API key and models."
