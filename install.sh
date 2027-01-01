#!/usr/bin/env bash
set -euo pipefail

REPO_SLUG="${BRIDGE_REPO:-taobinxian/im-agy-codex-bridge}"
TARGET_DIR="${PLUGIN_INSTALL_DIR:-$HOME/.gemini/config/plugins/im-agy-codex-bridge}"
LATEST_TAR_URL="https://github.com/${REPO_SLUG}/releases/latest/download/im-agy-codex-bridge-latest.tar.gz"
MAIN_TAR_URL="https://github.com/${REPO_SLUG}/archive/refs/heads/main.tar.gz"

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js >= 22.13 is required but not found on PATH." >&2
  exit 1
fi

if ! node -e '
  const [major, minor] = process.versions.node.split(".").map(Number);
  process.exit(major > 22 || (major === 22 && minor >= 13) ? 0 : 1);
'; then
  echo "Error: Node.js >= 22.13 is required (found $(node -v))." >&2
  exit 1
fi

resolve_dir() {
  node -e 'const fs=require("fs"),p=require("path"); console.log(fs.existsSync(process.argv[1]) ? fs.realpathSync(process.argv[1]) : p.resolve(process.argv[1]));' "$1"
}

SCRIPT_DIR=""
if [[ -n "${BASH_SOURCE[0]:-}" && -f "${BASH_SOURCE[0]}" ]]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi

TMP_STAGE=""
cleanup() {
  if [[ -n "${TMP_STAGE}" && -d "${TMP_STAGE}" ]]; then
    rm -rf "${TMP_STAGE}"
  fi
}
trap cleanup EXIT

SOURCE_DIR=""
if [[ -n "${SCRIPT_DIR}" && -f "${SCRIPT_DIR}/plugin.json" && -f "${SCRIPT_DIR}/package.json" ]]; then
  SOURCE_DIR="${SCRIPT_DIR}"
  echo "Installing from local package: ${SOURCE_DIR}"
else
  if ! command -v curl >/dev/null 2>&1; then
    echo "Error: curl is required for remote installation." >&2
    exit 1
  fi
  TMP_STAGE="$(mktemp -d)"
  ARCHIVE_PATH="${TMP_STAGE}/bundle.tar.gz"
  EXTRACT_DIR="${TMP_STAGE}/extracted"
  mkdir -p "${EXTRACT_DIR}"

  echo "Downloading prebuilt plugin release from GitHub..."
  if curl -fsSL "${LATEST_TAR_URL}" -o "${ARCHIVE_PATH}" 2>/dev/null; then
    tar -xzf "${ARCHIVE_PATH}" -C "${EXTRACT_DIR}"
  else
    echo "Prebuilt release not found, falling back to main branch source..."
    curl -fsSL "${MAIN_TAR_URL}" -o "${ARCHIVE_PATH}"
    tar -xzf "${ARCHIVE_PATH}" -C "${EXTRACT_DIR}" --strip-components=1
  fi
  SOURCE_DIR="${EXTRACT_DIR}"
fi

RESOLVED_SOURCE="$(resolve_dir "${SOURCE_DIR}")"
RESOLVED_TARGET="$(resolve_dir "${TARGET_DIR}")"

if [[ "${RESOLVED_SOURCE}" == "${RESOLVED_TARGET}" ]]; then
  echo "Source and target directories are identical (${RESOLVED_TARGET}); skipping file copy."
else
  mkdir -p "${TARGET_DIR}"

  # Refresh runtime directories cleanly while preserving .env and data/
  for dir in assets skills scripts dist node_modules; do
    rm -rf "${TARGET_DIR:?}/${dir}"
  done

  for file in plugin.json package.json package-lock.json .env.example LICENSE README.md README.zh-CN.md install.sh; do
    if [[ -f "${SOURCE_DIR}/${file}" ]]; then
      cp "${SOURCE_DIR}/${file}" "${TARGET_DIR}/${file}"
    fi
  done
  chmod +x "${TARGET_DIR}/install.sh" || true

  for dir in assets skills scripts; do
    if [[ -d "${SOURCE_DIR}/${dir}" ]]; then
      cp -R "${SOURCE_DIR}/${dir}" "${TARGET_DIR}/${dir}"
    fi
  done
  chmod +x "${TARGET_DIR}/scripts/"*.sh 2>/dev/null || true

  if [[ -d "${SOURCE_DIR}/dist" ]]; then
    cp -R "${SOURCE_DIR}/dist" "${TARGET_DIR}/dist"
    rm -rf "${TARGET_DIR}/dist/test"
  fi

  if [[ -d "${SOURCE_DIR}/node_modules" ]]; then
    cp -R "${SOURCE_DIR}/node_modules" "${TARGET_DIR}/node_modules"
  fi

  if [[ ! -f "${TARGET_DIR}/dist/index.js" ]]; then
    if [[ -d "${SOURCE_DIR}/src" && -f "${SOURCE_DIR}/tsconfig.json" ]]; then
      cp -R "${SOURCE_DIR}/src" "${TARGET_DIR}/src"
      cp "${SOURCE_DIR}/tsconfig.json" "${TARGET_DIR}/tsconfig.json"
    fi
  fi
fi

cd "${TARGET_DIR}"

if [[ ! -f "${TARGET_DIR}/dist/index.js" ]]; then
  echo "Building from source in ${TARGET_DIR}..."
  npm install --no-audit --no-fund
  npm run build
elif [[ ! -d "${TARGET_DIR}/node_modules" ]]; then
  echo "Installing production dependencies in ${TARGET_DIR}..."
  npm ci --omit=dev --no-audit --no-fund
fi

if command -v agy >/dev/null 2>&1; then
  echo "Validating Antigravity plugin..."
  agy plugin validate "${TARGET_DIR}" --strict || true
  agy plugin enable im-agy-codex-bridge >/dev/null 2>&1 || true
fi

echo ""
echo "===================================================="
echo "Installed im-agy-codex-bridge to:"
echo "  ${TARGET_DIR}"
echo "===================================================="

if [[ ! -f "${TARGET_DIR}/.env" ]]; then
  if [[ -t 0 ]]; then
    printf "No .env found yet. Launch interactive setup wizard now? [Y/n]: "
    read -r REPLY || REPLY=""
    if [[ -z "${REPLY}" || "${REPLY}" =~ ^[Yy]$ ]]; then
      exec node "${TARGET_DIR}/dist/scripts/setup.js"
    fi
  fi
  echo ""
  echo "Next step: run the interactive setup wizard:"
  echo "  cd \"${TARGET_DIR}\" && npm run setup"
else
  echo ""
  echo "Existing .env preserved. You can verify or start the bridge with:"
  echo "  cd \"${TARGET_DIR}\" && npm run check-bots"
  echo "  cd \"${TARGET_DIR}\" && npm start"
fi
