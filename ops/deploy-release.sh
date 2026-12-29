#!/usr/bin/env bash
# Promote a published Git commit to the currently running Stage D EKS cluster.
set -euo pipefail

mode=${1:-}
sha=${2:-}
if [[ "$mode" != check && "$mode" != apply ]] || [[ ! "$sha" =~ ^[0-9a-f]{40}$ ]]; then
  printf 'Usage: %s check|apply <40-character Git commit SHA>\n' "$0" >&2
  exit 2
fi

readonly account=711302834138
readonly region=ap-southeast-1
readonly profile=online-judge-new
readonly cluster=online-judge-eks-stage-d
readonly context="stage-d-$account"
readonly namespace=online-judge
readonly registry="$account.dkr.ecr.$region.amazonaws.com"
readonly tag="sha-$sha"

for tool in aws kubectl curl; do
  command -v "$tool" >/dev/null || { printf 'Missing tool: %s\n' "$tool" >&2; exit 2; }
done
actual_account=$(aws sts get-caller-identity --profile "$profile" --region "$region" \
  --query Account --output text)
[[ "$actual_account" == "$account" ]] || {
  printf 'Wrong AWS account: %s\n' "$actual_account" >&2; exit 2;
}
cluster_status=$(aws eks describe-cluster --name "$cluster" --profile "$profile" \
  --region "$region" --query cluster.status --output text)
[[ "$cluster_status" == ACTIVE ]] || { printf 'EKS is not ACTIVE.\n' >&2; exit 2; }

digest_for() {
  local repository=$1 digest
  digest=$(aws ecr describe-images --repository-name "$repository" \
    --image-ids "imageTag=$tag" --profile "$profile" --region "$region" \
    --query 'imageDetails[0].imageDigest' --output text)
  [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || {
    printf 'Image missing or invalid: %s:%s\n' "$repository" "$tag" >&2; exit 2;
  }
  printf '%s' "$digest"
}

backend_image="$registry/online-judge-api@$(digest_for online-judge-api)"
frontend_image="$registry/online-judge-frontend@$(digest_for online-judge-frontend)"
worker_image="$registry/online-judge-worker@$(digest_for online-judge-worker)"
old_backend=$(kubectl --context "$context" -n "$namespace" get deployment backend \
  -o jsonpath='{.spec.template.spec.containers[0].image}')
old_frontend=$(kubectl --context "$context" -n "$namespace" get deployment frontend \
  -o jsonpath='{.spec.template.spec.containers[0].image}')

printf 'Account=%s Cluster=%s Commit=%s\n' "$account" "$cluster" "$sha"
printf 'Backend:  %s -> %s\n' "$old_backend" "$backend_image"
printf 'Frontend: %s -> %s\n' "$old_frontend" "$frontend_image"
printf 'Worker image available: %s\n' "$worker_image"

if [[ "$mode" == check ]]; then
  printf 'CHECK_ONLY: no deployment changed.\n'
  exit 0
fi

[[ ${APPLY_RELEASE:-} == YES ]] || {
  printf 'Set APPLY_RELEASE=YES after reviewing the image digests.\n' >&2; exit 2;
}
[[ ${ACK_DB_COMPATIBLE:-} == YES ]] || {
  printf 'Confirm the DB schema is compatible: set ACK_DB_COMPATIBLE=YES. This script does not run migrations.\n' >&2
  exit 2
}

rollback() {
  local status=$?
  trap - ERR
  printf 'DEPLOY_FAILED: restoring previous backend/frontend images.\n' >&2
  kubectl --context "$context" -n "$namespace" set image deployment/backend "backend=$old_backend" || true
  kubectl --context "$context" -n "$namespace" set image deployment/frontend "frontend=$old_frontend" || true
  kubectl --context "$context" -n "$namespace" rollout status deployment/backend --timeout=300s || true
  kubectl --context "$context" -n "$namespace" rollout status deployment/frontend --timeout=300s || true
  exit "$status"
}
trap rollback ERR

wait_https() {
  local path=$1 attempt
  for attempt in {1..30}; do
    if curl --fail --silent --show-error --max-time 20 \
      --connect-to "judge.best:443:$alb:443" "https://judge.best$path" >/dev/null 2>&1; then
      printf 'HTTPS_OK path=%s attempt=%s\n' "$path" "$attempt"
      return 0
    fi
    if [[ "$attempt" != 30 ]]; then sleep 10; fi
  done
  printf 'HTTPS_NOT_READY path=%s after 30 attempts.\n' "$path" >&2
  return 1
}

kubectl --context "$context" -n "$namespace" rollout status deployment/backend --timeout=300s
kubectl --context "$context" -n "$namespace" rollout status deployment/frontend --timeout=300s
kubectl --context "$context" -n "$namespace" set image deployment/backend "backend=$backend_image"
kubectl --context "$context" -n "$namespace" rollout status deployment/backend --timeout=300s
kubectl --context "$context" -n "$namespace" set image deployment/frontend "frontend=$frontend_image"
kubectl --context "$context" -n "$namespace" rollout status deployment/frontend --timeout=300s

alb=$(kubectl --context "$context" -n "$namespace" get ingress online-judge \
  -o jsonpath='{.status.loadBalancer.ingress[0].hostname}')
[[ "$alb" == *.elb.amazonaws.com ]] || { printf 'ALB DNS not ready.\n' >&2; false; }
wait_https /health
wait_https /

kubectl --context "$context" -n "$namespace" annotate deployment/backend \
  "online-judge/release-commit=$sha" --overwrite
kubectl --context "$context" -n "$namespace" annotate deployment/frontend \
  "online-judge/release-commit=$sha" --overwrite
trap - ERR
printf 'RELEASE_OK commit=%s backend=Ready frontend=Ready HTTPS=200\n' "$sha"
printf 'Worker image was published but worker ASG was not changed.\n'
