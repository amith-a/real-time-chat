#!/usr/bin/env bash
set -euo pipefail

# Usage: ./scripts/deploy/delete.sh <dev|prod> [--all]
#   --all  Also empty and delete shared bootstrap stacks (artifacts bucket + GitHub OIDC)

ENV=${1:?Usage: ./scripts/deploy/delete.sh <dev|prod> [--all]}
DELETE_ALL=${2:-}

if [[ "$ENV" != "dev" && "$ENV" != "prod" ]]; then
  echo "Environment must be dev or prod"
  exit 1
fi

if [[ -n "$DELETE_ALL" && "$DELETE_ALL" != "--all" ]]; then
  echo "Unknown option: $DELETE_ALL (expected --all)"
  exit 1
fi

REGION=${AWS_REGION:-ap-south-1}

ARTIFACT_STACK="realtime-chat-artifacts"
CORE_STACK="realtime-chat-core-${ENV}"
APP_STACK="realtime-chat-${ENV}"
OIDC_STACK="realtime-chat-github-oidc"

stack_exists() {
  aws cloudformation describe-stacks \
    --stack-name "$1" \
    --region "$REGION" >/dev/null 2>&1
}

delete_stack_and_wait() {
  local STACK_NAME="$1"
  if ! stack_exists "$STACK_NAME"; then
    echo "Stack '$STACK_NAME' does not exist; skipping."
    return 0
  fi

  echo "Deleting stack '$STACK_NAME'..."
  aws cloudformation delete-stack \
    --stack-name "$STACK_NAME" \
    --region "$REGION"

  echo "Waiting for '$STACK_NAME' deletion to complete..."
  aws cloudformation wait stack-delete-complete \
    --stack-name "$STACK_NAME" \
    --region "$REGION"
  echo "Deleted '$STACK_NAME'."
}

empty_versioned_bucket() {
  local BUCKET_NAME="$1"
  local TMP_FILE
  TMP_FILE=$(mktemp)
  trap 'rm -f "$TMP_FILE"' RETURN

  echo "Emptying versioned S3 bucket '$BUCKET_NAME'..."
  while : ; do
    aws s3api list-object-versions \
      --bucket "$BUCKET_NAME" \
      --region "$REGION" \
      --max-items 500 \
      --output json \
      --query '{Objects: [Versions, DeleteMarkers][?@!=`null`][].{Key:Key,VersionId:VersionId}}' > "$TMP_FILE"

    if grep -Eq '"Objects": (\[\]|null)' "$TMP_FILE"; then
      break
    fi

    aws s3api delete-objects \
      --bucket "$BUCKET_NAME" \
      --region "$REGION" \
      --delete "file://${TMP_FILE}" >/dev/null
  done
  echo "Bucket '$BUCKET_NAME' is empty."
}

# 1. Delete Application Stack first (imports Core outputs)
delete_stack_and_wait "$APP_STACK"

# 2. Delete Core Stateful Stack (DynamoDB + Cognito)
delete_stack_and_wait "$CORE_STACK"

# 3. Optionally empty & delete shared bootstrap stacks
if [[ "$DELETE_ALL" == "--all" ]]; then
  if stack_exists "$ARTIFACT_STACK"; then
    BUCKET=$(aws cloudformation describe-stacks \
      --stack-name "$ARTIFACT_STACK" \
      --region "$REGION" \
      --query "Stacks[0].Outputs[?OutputKey=='DeploymentBucketName'].OutputValue | [0]" \
      --output text)
    if [[ -n "$BUCKET" && "$BUCKET" != "None" ]]; then
      empty_versioned_bucket "$BUCKET"
    fi
    delete_stack_and_wait "$ARTIFACT_STACK"
  else
    echo "Stack '$ARTIFACT_STACK' does not exist; skipping."
  fi

  delete_stack_and_wait "$OIDC_STACK"
fi

echo "Teardown completed."
