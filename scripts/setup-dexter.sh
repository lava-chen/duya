#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
DEXTER_DIR="${REPO_ROOT}/third_party/dexter"
SERVER_DIR="${DEXTER_DIR}/server"
HOST="127.0.0.1"
PORT="8765"
DEVICE="cuda:0"
SERVE=0
UPDATE=0

usage() {
  cat <<EOF
Usage: $(basename "$0") [--serve] [--update] [--port <port>]

Setup and optionally launch Steelman-Labs/dexter strictly bound to 127.0.0.1.
  --serve         Start the Dexter server on ${HOST}:${PORT} (${DEVICE}) after setup
  --update        Pull latest upstream changes if third_party/dexter already exists
  --port <port>   Loopback port (default: 8765)
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --serve)
      SERVE=1
      shift
      ;;
    --update)
      UPDATE=1
      shift
      ;;
    --port)
      PORT="${2:-}"
      if [[ -z "${PORT}" || ! "${PORT}" =~ ^[0-9]+$ ]]; then
        echo "error: --port requires a numeric port" >&2
        exit 1
      fi
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "error: unknown argument '$1'" >&2
      usage >&2
      exit 1
      ;;
  esac
done

command -v git >/dev/null 2>&1 || { echo "error: git is required" >&2; exit 1; }
command -v uv >/dev/null 2>&1 || { echo "error: uv is required (https://docs.astral.sh/uv/)" >&2; exit 1; }

mkdir -p "${REPO_ROOT}/third_party"

if [[ ! -d "${DEXTER_DIR}/.git" ]]; then
  echo "[setup-dexter] Cloning Steelman-Labs/dexter into ${DEXTER_DIR}..."
  git clone https://github.com/Steelman-Labs/dexter.git "${DEXTER_DIR}"
elif [[ "${UPDATE}" -eq 1 ]]; then
  echo "[setup-dexter] Updating ${DEXTER_DIR}..."
  git -C "${DEXTER_DIR}" pull --ff-only
fi

if [[ ! -d "${SERVER_DIR}" ]]; then
  echo "error: expected Dexter server directory at ${SERVER_DIR}" >&2
  exit 1
fi

echo "[setup-dexter] Syncing Python 3.13 environment with uv..."
uv sync --directory "${SERVER_DIR}" --locked --python 3.13

echo "[setup-dexter] Pre-downloading Dexter model weights..."
uv run --directory "${SERVER_DIR}" python -c "from dexter_server.runner import download_model_dir; download_model_dir()"

if [[ "${SERVE}" -eq 1 ]]; then
  echo "[setup-dexter] Starting Dexter server strictly on http://${HOST}:${PORT} (device=${DEVICE})..."
  exec uv run --directory "${SERVER_DIR}" uvicorn dexter_server.app:app \
    --host "${HOST}" \
    --port "${PORT}" \
    --log-level info
fi

echo "[setup-dexter] Setup complete."
