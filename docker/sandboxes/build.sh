#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

TAG_PREFIX="saturn-sandbox"
IMAGE_TAG="latest"
APT_MIRROR=""
PYPI_INDEX_URL=""
PLATFORM=""
NO_CACHE=0
DRY_RUN=0
PUSH=0
EXTRA_BUILD_ARGS=()

usage() {
  cat <<'EOF'
Usage: build.sh [options]
  --tag-prefix PREFIX  Image name prefix (default: saturn-sandbox)
  --tag TAG            Image tag (default: latest)
  --apt-mirror URL     Optional Ubuntu APT mirror URL passed as APT_MIRROR build-arg
  --pypi-index URL     Optional PyPI index URL passed as PYPI_INDEX_URL build-arg
  --build-arg K=V      Additional docker build-arg (repeatable)
  --platform PLAT      Optional target platform (e.g. linux/amd64)
  --no-cache           Pass --no-cache to docker build
  --push               Push the built image after a successful build
  --dry-run            Print docker commands without executing
  -h, --help           Show help
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --tag-prefix)
      TAG_PREFIX="$2"
      shift 2
      ;;
    --tag)
      IMAGE_TAG="$2"
      shift 2
      ;;
    --apt-mirror)
      APT_MIRROR="$2"
      shift 2
      ;;
    --pypi-index)
      PYPI_INDEX_URL="$2"
      shift 2
      ;;
    --build-arg)
      EXTRA_BUILD_ARGS+=("--build-arg" "$2")
      shift 2
      ;;
    --platform)
      PLATFORM="$2"
      shift 2
      ;;
    --no-cache)
      NO_CACHE=1
      shift
      ;;
    --push)
      PUSH=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

IMAGE="${TAG_PREFIX}:${IMAGE_TAG}"
cmd=(docker build -t "${IMAGE}")

if [ -n "${APT_MIRROR}" ]; then
  cmd+=(--build-arg "APT_MIRROR=${APT_MIRROR}")
fi
if [ -n "${PYPI_INDEX_URL}" ]; then
  cmd+=(--build-arg "PYPI_INDEX_URL=${PYPI_INDEX_URL}")
fi
if [ "${#EXTRA_BUILD_ARGS[@]}" -gt 0 ]; then
  cmd+=("${EXTRA_BUILD_ARGS[@]}")
fi
if [ -n "${PLATFORM}" ]; then
  cmd+=(--platform "${PLATFORM}")
fi
if [ "${NO_CACHE}" -eq 1 ]; then
  cmd+=(--no-cache)
fi
cmd+=("${SCRIPT_DIR}")

echo "+ ${cmd[*]}"
if [ "${DRY_RUN}" -eq 0 ]; then
  "${cmd[@]}"
  if [ "${PUSH}" -eq 1 ]; then
    echo "+ docker push ${IMAGE}"
    docker push "${IMAGE}"
  fi
fi
