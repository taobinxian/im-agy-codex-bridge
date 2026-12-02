#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LABEL="${LAUNCHD_LABEL:-com.feishu-agy-codex-bridge}"
PLIST_PATH="$HOME/Library/LaunchAgents/${LABEL}.plist"
LOG_DIR="${PROJECT_DIR}/data/logs"

if [[ "${1:-}" == "--uninstall" ]]; then
  launchctl unload "${PLIST_PATH}" >/dev/null 2>&1 || true
  rm -f "${PLIST_PATH}"
  echo "Removed launchd service: ${LABEL}"
  exit 0
fi

NODE_BIN="$(command -v node || true)"
if [[ -z "${NODE_BIN}" ]]; then
  echo "Error: node binary not found on PATH." >&2
  exit 1
fi

if [[ ! -f "${PROJECT_DIR}/.env" ]]; then
  echo "Error: ${PROJECT_DIR}/.env not found. Copy .env.example to .env and fill credentials first." >&2
  exit 1
fi

NODE_DIR="$(dirname "${NODE_BIN}")"
SERVICE_PATH="${NODE_DIR}:/opt/homebrew/opt/node/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

mkdir -p "${LOG_DIR}" "$HOME/Library/LaunchAgents"
cd "${PROJECT_DIR}"
if [[ -f "${PROJECT_DIR}/tsconfig.json" && -d "${PROJECT_DIR}/src" && -x "${PROJECT_DIR}/node_modules/.bin/tsc" ]]; then
  npm run build
elif [[ ! -f "${PROJECT_DIR}/dist/index.js" ]]; then
  echo "Error: ${PROJECT_DIR}/dist/index.js not found. Run 'npm install && npm run build' or download a prebuilt release package." >&2
  exit 1
fi

cat > "${PLIST_PATH}" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${NODE_BIN}</string>
    <string>${PROJECT_DIR}/dist/index.js</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${PROJECT_DIR}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${SERVICE_PATH}</string>
    <key>HOME</key>
    <string>${HOME}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${LOG_DIR}/bridge.out.log</string>
  <key>StandardErrorPath</key>
  <string>${LOG_DIR}/bridge.err.log</string>
</dict>
</plist>
EOF

launchctl unload "${PLIST_PATH}" >/dev/null 2>&1 || true
launchctl load "${PLIST_PATH}"
echo "Installed and started launchd service: ${LABEL}"
echo "Logs: ${LOG_DIR}/bridge.out.log and ${LOG_DIR}/bridge.err.log"
echo "To uninstall: bash scripts/install-launchd.sh --uninstall"
