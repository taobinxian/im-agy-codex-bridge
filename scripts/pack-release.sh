#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${PROJECT_DIR}"

PKG_VERSION="$(node -p "require('./package.json').version")"
VERSION="${1:-v${PKG_VERSION}}"
OUT_DIR="${PROJECT_DIR}/release"
STAGE_DIR="$(mktemp -d)"

cleanup() {
  rm -rf "${STAGE_DIR}"
}
trap cleanup EXIT

echo "Building TypeScript..."
npm run build

echo "Staging prebuilt plugin bundle (${VERSION})..."
cp "${PROJECT_DIR}/plugin.json" "${STAGE_DIR}/"
cp "${PROJECT_DIR}/package.json" "${STAGE_DIR}/"
cp "${PROJECT_DIR}/package-lock.json" "${STAGE_DIR}/"
cp "${PROJECT_DIR}/.env.example" "${STAGE_DIR}/"
cp "${PROJECT_DIR}/LICENSE" "${STAGE_DIR}/"
cp "${PROJECT_DIR}/README.md" "${STAGE_DIR}/"
cp "${PROJECT_DIR}/README.zh-CN.md" "${STAGE_DIR}/"
cp "${PROJECT_DIR}/install.sh" "${STAGE_DIR}/"
chmod +x "${STAGE_DIR}/install.sh"

cp -R "${PROJECT_DIR}/assets" "${STAGE_DIR}/assets"
cp -R "${PROJECT_DIR}/skills" "${STAGE_DIR}/skills"
cp -R "${PROJECT_DIR}/scripts" "${STAGE_DIR}/scripts"
chmod +x "${STAGE_DIR}/scripts/"*.sh

cp -R "${PROJECT_DIR}/dist" "${STAGE_DIR}/dist"
rm -rf "${STAGE_DIR}/dist/test"

echo "Installing production dependencies into staging bundle..."
(
  cd "${STAGE_DIR}"
  npm ci --omit=dev --no-audit --no-fund >/dev/null
)

# Safety guard: ensure no private/dev artifacts are staged.
for forbidden in ".env" "data" "src" "dist/test" ".git"; do
  if [[ -e "${STAGE_DIR}/${forbidden}" ]]; then
    echo "Error: forbidden path '${forbidden}' found in staging bundle." >&2
    exit 1
  fi
done

mkdir -p "${OUT_DIR}"
ZIP_PATH="${OUT_DIR}/feishu-agy-codex-bridge-${VERSION}.zip"
TAR_PATH="${OUT_DIR}/feishu-agy-codex-bridge-${VERSION}.tar.gz"
rm -f "${ZIP_PATH}" "${TAR_PATH}"

(
  cd "${STAGE_DIR}"
  zip -qr "${ZIP_PATH}" .
  tar -czf "${TAR_PATH}" .
)

(
  cd "${OUT_DIR}"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "feishu-agy-codex-bridge-${VERSION}.zip" "feishu-agy-codex-bridge-${VERSION}.tar.gz" > SHA256SUMS.txt
  else
    shasum -a 256 "feishu-agy-codex-bridge-${VERSION}.zip" "feishu-agy-codex-bridge-${VERSION}.tar.gz" > SHA256SUMS.txt
  fi
)

echo "Packaged release artifacts:"
ls -lh "${ZIP_PATH}" "${TAR_PATH}" "${OUT_DIR}/SHA256SUMS.txt"
