#!/bin/bash
set -e
set -o pipefail

# Usage:
# ./script.sh [--platform linux/amd64,linux/arm64] /path/to/context image_name tag1,tag2,tag3 [...]

# Default platform
PLATFORM="linux/amd64,linux/arm64"

FTP_BASE_DIR="/releases"
FTP_TARGET_DIRS=()
FTP_UPLOAD_ENABLED=false

# Where the digests of the pushed images go, for the sign-images job
DIGEST_DIR="${CI_PROJECT_DIR:-$PWD}/digests"

sanitize_segment() {
  echo "$1" | tr '[:upper:]' '[:lower:]' | sed 's/[^a-z0-9._-]/_/g'
}

arch_alias_from_platform() {
  local platform="$1"
  local arch="${platform##*/}"
  case "$arch" in
    amd64) echo "amd64" ;;
    arm64) echo "arm64" ;;
    *) echo "$arch" ;;
  esac
}

map_release_dirs() {
  local type_upper
  type_upper=$(echo "$1" | tr '[:lower:]' '[:upper:]')
  case "$type_upper" in
    GA)
      printf '%s\n' "ga"
      ;;
    BETA)
      printf '%s\n' "beta"
      ;;
    ALPHA)
      printf '%s\n' "alpha" "internal"
      ;;
    INTERNAL_TEST)
      printf '%s\n' "internal"
      ;;
    *) return 1 ;;
  esac
}

if [ -n "${RELEASE_TYPE:-}" ]; then
  if map_release_dirs "$RELEASE_TYPE" >/tmp/ftp_dirs.$$; then
    while IFS= read -r dir; do
      FTP_TARGET_DIRS+=("$FTP_BASE_DIR/$dir/")
    done </tmp/ftp_dirs.$$
    rm -f /tmp/ftp_dirs.$$ >/dev/null 2>&1 || true
  else
    echo "[WARN] Unrecognized RELEASE_TYPE: $RELEASE_TYPE. FTP upload disabled."
  fi
else
  echo "[WARN] RELEASE_TYPE not set. FTP upload disabled."
fi

if [ ${#FTP_TARGET_DIRS[@]} -gt 0 ]; then
  if [ -n "${FTP_SITE:-}" ] && [ -n "${FTP_USER:-}" ] && [ -n "${FTP_PASSWORD:-}" ]; then
    FTP_UPLOAD_ENABLED=true
  else
    echo "[WARN] FTP credentials missing. FTP upload disabled."
  fi
fi

upload_docker_tar() {
  local full_image="$1"
  local image_name="$2"
  local tag="$3"

  if [ "$FTP_UPLOAD_ENABLED" != true ]; then
    return 0
  fi

  if [ ${#FTP_TARGET_DIRS[@]} -eq 0 ]; then
    echo "[WARN] No FTP target directories resolved; skipping upload"
    return 0
  fi

  local safe_image
  safe_image=$(sanitize_segment "$image_name")
  local safe_tag
  safe_tag=$(sanitize_segment "$tag")

  if [[ "${safe_tag}" == "latest" ]]; then
    echo "[INFO] Skipping FTP upload for tag '$tag'"
    return 0
  fi

  if [ -z "${RELEASE_TYPE:-}" ]; then
    echo "[WARN] RELEASE_TYPE not set; skipping FTP upload for tag '$tag'"
    return 0
  fi

  local safe_release_type
  safe_release_type=$(sanitize_segment "$RELEASE_TYPE")

  local linux_platforms=()
  for platform in "${PLATFORM_LIST[@]}"; do
    if [[ "$platform" == linux/* ]]; then
      linux_platforms+=("$platform")
    fi
  done

  if [ ${#linux_platforms[@]} -eq 0 ]; then
    echo "[WARN] No linux platforms defined for tar export; skipping FTP upload"
    return 0
  fi

  for platform in "${linux_platforms[@]}"; do
    local arch_label="${platform##*/}"
    local arch_alias
    arch_alias=$(arch_alias_from_platform "$platform")
    local safe_arch
    safe_arch=$(sanitize_segment "$arch_alias")

    local tmp_base
    tmp_base=$(mktemp "/tmp/${safe_image}-${safe_tag}-${safe_arch}.XXXXXX")
    local tar_path="${tmp_base}.tar"
    local gz_path="${tar_path}.gz"
    rm -f "$tmp_base"
    local remote_basename="${safe_image}-${safe_release_type}-${safe_arch}.tar.gz"

    echo "Pulling $full_image for platform $platform"
    if ! docker pull --platform "$platform" "$full_image"; then
      echo "[ERROR] Failed to pull $full_image for $platform"
      rm -f "$tar_path" "$gz_path"
      return 1
    fi

    echo "Saving $full_image ($platform) to $tar_path"
    if ! docker save "$full_image" -o "$tar_path"; then
      echo "[ERROR] Failed to save $full_image"
      rm -f "$tar_path" "$gz_path"
      docker image rm "$full_image" >/dev/null 2>&1 || true
      return 1
    fi

    docker image rm "$full_image" >/dev/null 2>&1 || true

    echo "Compressing tar to $gz_path"
    if ! gzip -c "$tar_path" > "$gz_path"; then
      rm -f "$tar_path" "$gz_path"
      echo "[ERROR] Failed to gzip $tar_path"
      return 1
    fi
    rm -f "$tar_path"

    for target_dir in "${FTP_TARGET_DIRS[@]}"; do
      local ftp_url="ftp://$FTP_SITE${target_dir}/linux/$remote_basename"
      echo "Uploading $(basename "$gz_path") to $ftp_url"
      curl --ftp-create-dirs -T "$gz_path" --user "$FTP_USER:$FTP_PASSWORD" "$ftp_url"
    done

    rm -f "$gz_path"
  done
}

# Check if first parameter is --platform
if [[ "$1" == "--platform" ]]; then
  PLATFORM="$2"
  shift 2
fi

IFS=',' read -ra PLATFORM_LIST <<< "${PLATFORM// /}"

if [ "$#" -lt 3 ]; then
  echo "Usage: $0 [--platform linux/amd64,linux/arm64] /path/to/context image_name tag1,tag2,tag3 [/another/path image_name tagX,tagY ...]"
  exit 1
fi

pids=()
errors=()

while [ "$#" -gt 0 ]; do
  CONTEXT="$1"
  IMAGE_NAME="$2"
  TAGS_RAW="$3"
  shift 3

  # Split comma-separated tags into array
  IFS=',' read -ra TAGS <<< "$TAGS_RAW"

  (
    cd "$CONTEXT" || { echo "Failed to enter $CONTEXT"; exit 1; }
    echo "Building image $IMAGE_NAME from context: $CONTEXT"
    echo "Platform: $PLATFORM"
    echo "Tags: ${TAGS[*]}"

    # Build docker buildx command with multiple tags
    METADATA_FILE=$(mktemp)
    DOCKER_CMD="docker buildx build --platform $PLATFORM --progress=plain --no-cache --metadata-file $METADATA_FILE"
    # A bare --build-arg takes its value from this environment, so no quoting is needed
    if [ -n "${CONDUCTOR_VERSION:-}" ]; then
      DOCKER_CMD="$DOCKER_CMD --build-arg CONDUCTOR_VERSION"
      echo " -> CONDUCTOR_VERSION=$CONDUCTOR_VERSION"
    fi
    if [ -n "${ALPINE_MIRROR:-}" ]; then
      DOCKER_CMD="$DOCKER_CMD --build-arg ALPINE_MIRROR"
      echo " -> ALPINE_MIRROR=$ALPINE_MIRROR"
    fi
    for TAG in "${TAGS[@]}"; do
      FULL_IMAGE="$CI_REGISTRY_IMAGE/$IMAGE_NAME:$TAG"
      DOCKER_CMD="$DOCKER_CMD -t $FULL_IMAGE"
      echo " -> Tagging as $FULL_IMAGE"
    done

    # Retry up to 3 times in case of error
    attempt=0
    until [ $attempt -ge 3 ]; do
      if eval "$DOCKER_CMD --push ."; then
        build_success=true
        break
      fi

      build_success=false
      attempt=$((attempt+1))
      echo "Retry $attempt for $IMAGE_NAME with tags ${TAGS[*]}..."
      sleep 10
    done

    if [ "$build_success" != true ]; then
      echo "Build failed for $IMAGE_NAME with tags ${TAGS[*]} after 3 attempts"
      exit 1
    fi

    # The digest of what this build pushed, for sign-images: a tag could move before that job runs. All the
    # tags share it. Develop and alpha images are not signed, but write it too, so that they test this step.
    DIGEST=$(sed -nE 's/.*"containerimage\.digest": *"(sha256:[0-9a-f]{64})".*/\1/p' "$METADATA_FILE")
    rm -f "$METADATA_FILE"
    if [ -z "$DIGEST" ]; then
      echo "[ERROR] No digest for $IMAGE_NAME:${TAGS[0]} in the build metadata"
      exit 1
    fi
    mkdir -p "$DIGEST_DIR"
    echo "$CI_REGISTRY_IMAGE/$IMAGE_NAME@$DIGEST" > "$DIGEST_DIR/linux-$IMAGE_NAME.txt"

    for TAG in "${TAGS[@]}"; do
      FULL_IMAGE="$CI_REGISTRY_IMAGE/$IMAGE_NAME:$TAG"
      upload_docker_tar "$FULL_IMAGE" "$IMAGE_NAME" "$TAG"
    done
  ) &

  pids+=($!)
done

# Wait for all parallel jobs
for pid in "${pids[@]}"; do
  wait $pid || errors+=($pid)
done

if [ "${#errors[@]}" -ne 0 ]; then
  echo "Some builds failed: ${errors[*]}"
  exit 1
fi

echo "All builds finished successfully."
