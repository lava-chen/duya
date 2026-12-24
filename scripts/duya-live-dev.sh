#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

MODE="mock"
PREFLIGHT_ONLY=0
DATA_DIR="${XDG_RUNTIME_DIR:-/tmp}/duya-live-dev-$$"

usage() {
  cat <<EOF
Usage: $(basename "$0") [--mock | --live] [--preflight-only]

Launch or preflight-check Duya Live (Kernel + duya-live-desktopd + @duya/agent-live).
  --mock            Run with MockBackend (headless/CI safe, default)
  --live            Run with GNOME 51 Wayland backend (Portal + PipeWire + libei + Overlay)
  --preflight-only  Only check Fedora 45 GNOME 51 dependencies and exit
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --mock) MODE="mock"; shift ;;
    --live) MODE="live"; shift ;;
    --preflight-only) PREFLIGHT_ONLY=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "error: unknown option '$1'" >&2; usage >&2; exit 1 ;;
  esac
done

preflight_check() {
  echo "[duya-live] Checking Fedora 45 / GNOME 51 preflight..."
  if command -v pw-record >/dev/null 2>&1; then
    echo "  [OK] pw-record found: $(command -v pw-record)"
  else
    echo "  [WARN] pw-record missing (continuous PipeWire audio capture unavailable)"
  fi

  if command -v gst-launch-1.0 >/dev/null 2>&1 && gst-inspect-1.0 pipewiresrc >/dev/null 2>&1; then
    echo "  [OK] GStreamer pipewiresrc available"
  else
    echo "  [WARN] gst-launch-1.0 / pipewiresrc missing (Wayland screen capture unavailable)"
  fi

  local readable=0 path
  for path in /dev/input/event*; do
    if [[ -c "$path" && -r "$path" ]]; then
      readable=$((readable + 1))
    fi
  done
  if [[ "$readable" -gt 0 ]]; then
    echo "  [INFO] $readable readable input device(s); Provider must still verify physical monitoring."
  else
    echo "  [WARN] No readable physical input devices. Automated desktop input is disabled."
  fi
  echo "         Physical stop latency is not verified by this preflight."

  if command -v gnome-extensions >/dev/null 2>&1; then
    if gnome-extensions info "duya-live-overlay@duya.dev" >/dev/null 2>&1; then
      echo "  [OK] GNOME overlay extension duya-live-overlay@duya.dev installed"
    else
      echo "  [WARN] GNOME overlay extension not installed. Install with:"
      echo "         mkdir -p ~/.local/share/gnome-shell/extensions"
      echo "         ln -sfn \"${REPO_ROOT}/agents/live/extensions/gnome-duya-overlay\" ~/.local/share/gnome-shell/extensions/duya-live-overlay@duya.dev"
      echo "         (Log out and log back in once on Wayland, then: gnome-extensions enable duya-live-overlay@duya.dev)"
    fi
  fi

  if [[ -n "${GEMINI_API_KEY:-}" ]]; then
    echo "  [INFO] A Gemini Developer API key is present; model access is not tested by preflight."
  else
    echo "  [INFO] GEMINI_API_KEY is not set; real Gemini Live is not ready for this dev launcher."
  fi
}

preflight_check
if [[ "${PREFLIGHT_ONLY}" -eq 1 ]]; then
  exit 0
fi

KERNELD_BIN="${DUYA_KERNELD_BIN:-${REPO_ROOT}/kernel/target/debug/duya-kerneld}"
DESKTOPD_BIN="${DUYA_DESKTOP_PROVIDER_BIN:-${REPO_ROOT}/agents/live/native/desktop-provider/target/debug/duya-live-desktopd}"

if [[ ! -x "${KERNELD_BIN}" ]]; then
  echo "[duya-live] Building duya-kerneld..."
  cargo build --manifest-path "${REPO_ROOT}/kernel/Cargo.toml" -p kerneld --bin duya-kerneld
fi

if [[ ! -x "${DESKTOPD_BIN}" ]]; then
  echo "[duya-live] Building duya-live-desktopd..."
  cargo build --manifest-path "${REPO_ROOT}/agents/live/native/desktop-provider/Cargo.toml" -p duya-desktop-provider --bin duya-live-desktopd
fi

mkdir -p "${DATA_DIR}"
KERNEL_SOCK="${DATA_DIR}/kernel.sock"
PROVIDER_SOCK="${DATA_DIR}/desktop-provider.sock"
PERCEPTION_SOCK="${DATA_DIR}/desktop-perception.sock"

KERNELD_PID=""
DESKTOPD_PID=""
cleanup() {
  echo ""
  echo "[duya-live] Shutting down..."
  [[ -n "${DESKTOPD_PID}" ]] && kill -TERM "${DESKTOPD_PID}" 2>/dev/null || true
  [[ -n "${KERNELD_PID}" ]] && kill -TERM "${KERNELD_PID}" 2>/dev/null || true
  wait 2>/dev/null || true
  rm -rf "${DATA_DIR}"
}
trap cleanup EXIT INT TERM

"${KERNELD_BIN}" serve \
  --data-dir "${DATA_DIR}" \
  --socket "${KERNEL_SOCK}" \
  --sandbox disabled \
  --durability normal \
  --log-level warn &
KERNELD_PID=$!

BACKEND_FLAG="mock"
[[ "${MODE}" == "live" ]] && BACKEND_FLAG="auto"

"${DESKTOPD_BIN}" \
  --socket "${PROVIDER_SOCK}" \
  --perception-socket "${PERCEPTION_SOCK}" \
  --backend "${BACKEND_FLAG}" &
DESKTOPD_PID=$!

for _ in $(seq 1 50); do
  if [[ -S "${KERNEL_SOCK}" && -S "${PROVIDER_SOCK}" && -S "${PERCEPTION_SOCK}" ]]; then
    break
  fi
  sleep 0.1
done

echo "[duya-live] Ready (${MODE} mode):"
echo "  KERNEL_SOCK=${KERNEL_SOCK}"
echo "  PROVIDER_SOCK=${PROVIDER_SOCK}"
echo "  PERCEPTION_SOCK=${PERCEPTION_SOCK}"
echo "[duya-live] Press Ctrl+C to stop."
wait "${DESKTOPD_PID}"
