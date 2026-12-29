#!/usr/bin/env bash
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"
readonly account=711302834138
readonly region=ap-southeast-1
readonly registry="$account.dkr.ecr.$region.amazonaws.com"
readonly sha=$(git rev-parse HEAD)
readonly tag="sha-$sha"

if [[ ${GITHUB_REF:-} != refs/heads/dev || ${GITHUB_SHA:-} != "$sha" ]]; then
  printf 'Publish only the checked-out HEAD of dev.\n' >&2
  exit 2
fi

publish() {
  local repository=$1 context=$2 dockerfile=$3
  local image="$registry/$repository:$tag"
  local digest
  digest=$(aws ecr describe-images --repository-name "$repository" \
    --image-ids "imageTag=$tag" --region "$region" \
    --query 'imageDetails[0].imageDigest' --output text 2>/dev/null || true)
  if [[ -z "$digest" || "$digest" == None ]]; then
    if [[ "$repository" == online-judge-frontend ]]; then
      docker build --platform linux/amd64 -f "$dockerfile" \
        --build-arg VITE_API_BASE_URL=/api \
        --build-arg "VITE_GOOGLE_CLIENT_ID=${VITE_GOOGLE_CLIENT_ID:-}" \
        -t "$image" "$context"
    else
      docker build --platform linux/amd64 -f "$dockerfile" -t "$image" "$context"
    fi
    docker push "$image"
    digest=$(aws ecr describe-images --repository-name "$repository" \
      --image-ids "imageTag=$tag" --region "$region" \
      --query 'imageDetails[0].imageDigest' --output text)
  fi
  [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || {
    printf 'Invalid ECR digest for %s: %s\n' "$repository" "$digest" >&2
    exit 3
  }
  printf '%s@%s\n' "$repository" "$digest"
  if [[ -n ${GITHUB_STEP_SUMMARY:-} ]]; then
    printf '| %s | `%s` |\n' "$repository" "$digest" >> "$GITHUB_STEP_SUMMARY"
  fi
}

if [[ -n ${GITHUB_STEP_SUMMARY:-} ]]; then
  printf '### AWS release `%s`\n\n| Image | Digest |\n| --- | --- |\n' "$sha" >> "$GITHUB_STEP_SUMMARY"
fi
publish online-judge-api backend backend/Dockerfile
publish online-judge-frontend frontend frontend/Dockerfile
publish online-judge-worker sandbox sandbox/worker/Dockerfile
printf 'PUBLISHED_COMMIT=%s\n' "$sha"
