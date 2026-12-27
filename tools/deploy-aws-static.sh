#!/usr/bin/env bash
# Isolated AWS S3 + CloudFront deployer for sol27 static web bundles
# (capped at 1024px, zero private files, private S3 bucket with CloudFront OAC).
#
# Dry-run by default! Pass --apply to actually create/sync AWS resources.
#
# Usage:
#   AWS_PROFILE=default ./tools/deploy-aws-static.sh [--apply] [--bucket my-sol27-museum] [--region us-east-1]
set -euo pipefail

APPLY=0
ALLOW_GESTATION_PREVIEW="${SOL27_ALLOW_GESTATION_PREVIEW:-0}"
PROFILE="${AWS_PROFILE:-default}"
REGION="${AWS_REGION:-us-east-1}"
BUCKET="${SOLWORLD_S3_BUCKET:-sol27-public-museum}"
BUNDLE="${SOLWORLD_STATIC_BUNDLE:-./dist/static-bundle}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --apply) APPLY=1; shift ;;
    --allow-gestation-preview) ALLOW_GESTATION_PREVIEW=1; shift ;;
    --profile) PROFILE="$2"; shift 2 ;;
    --region) REGION="$2"; shift 2 ;;
    --bucket) BUCKET="$2"; shift 2 ;;
    --bundle) BUNDLE="$2"; shift 2 ;;
    -h|--help)
      echo "Usage: $0 [--apply] [--allow-gestation-preview] [--profile default] [--region us-east-1] [--bucket my-sol27-museum] [--bundle ./dist/static-bundle]"
      exit 0 ;;
    *) echo "Unknown arg: $1" >&2; exit 1 ;;
  esac
done

if [[ ! -f "$BUNDLE/index.html" || ! -f "$BUNDLE/DEPLOY-MANIFEST.json" ]]; then
  echo "Bundle not found at $BUNDLE. Export it first:" >&2
  echo "  npm run export:static -- --clean --max-width 1024" >&2
  exit 1
fi

# A bundle exported from a sheltered (still-gestating) record is a steward preview, not a public release.
# Refuse before any AWS call unless the steward opts in explicitly.
if node -e 'process.exit(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).gestationPreview === true ? 0 : 1)' "$BUNDLE/DEPLOY-MANIFEST.json"; then
  if [[ "$ALLOW_GESTATION_PREVIEW" != "1" ]]; then
    echo "Refusing to deploy: $BUNDLE is a gestation preview (DEPLOY-MANIFEST.json gestationPreview: true)." >&2
    echo "The record is still sheltered; this bundle is a steward preview, not a public release." >&2
    echo "Pass --allow-gestation-preview (or set SOL27_ALLOW_GESTATION_PREVIEW=1) to deploy it anyway." >&2
    exit 1
  fi
  echo "WARNING: deploying a gestation preview bundle (steward preview, noindex) because it was explicitly allowed." >&2
fi

echo "== SolWorld AWS Static Deploy =="
echo "  Mode:    $( [[ $APPLY -eq 1 ]] && echo 'APPLY (LIVE AWS CHANGES)' || echo 'DRY-RUN (pass --apply to execute)' )"
echo "  Profile: $PROFILE"
echo "  Region:  $REGION"
echo "  Bucket:  $BUCKET"
echo "  Bundle:  $BUNDLE"

if [[ $APPLY -eq 0 ]]; then
  echo ""
  echo "Dry-run verified bundle exists. Re-run with --apply after refreshing AWS credentials (e.g. aws login / aws sso login --profile $PROFILE)."
  exit 0
fi

ACCOUNT_ID="$(aws sts get-caller-identity --profile "$PROFILE" --query Account --output text)"
echo "  Account: $ACCOUNT_ID"

# 1. Create private S3 bucket (Block Public Access ON)
if ! aws s3api head-bucket --bucket "$BUCKET" --profile "$PROFILE" 2>/dev/null; then
  aws s3api create-bucket --bucket "$BUCKET" --region "$REGION" \
    --create-bucket-configuration "LocationConstraint=$REGION" --profile "$PROFILE"
  aws s3api put-public-access-block --bucket "$BUCKET" --profile "$PROFILE" \
    --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
  echo "Created private S3 bucket: $BUCKET"
fi

# 2. Sync static-web/ with exact per-file Content-Type (never force image/jpeg onto PNG/WebP!) and Cache-Control headers
MIME_STAGE_DIR="$(mktemp -d)"
trap 'rm -rf "$MIME_STAGE_DIR"' EXIT

node -e '
const fs = require("fs");
const path = require("path");
const bundle = process.argv[1];
const stageRoot = process.argv[2];
const mf = JSON.parse(fs.readFileSync(path.join(bundle, "media/sha256/manifest.json"), "utf8"));
for (const entry of mf.entries || []) {
  const mime = entry.mime || "image/jpeg";
  const slug = Buffer.from(mime).toString("hex");
  const src = path.join(bundle, entry.path);
  if (!fs.existsSync(src)) continue;
  const dir = path.join(stageRoot, slug);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, ".mime"), mime);
  fs.linkSync(src, path.join(dir, entry.sha256));
}
' "$BUNDLE" "$MIME_STAGE_DIR"

for group_dir in "$MIME_STAGE_DIR"/*; do
  [[ -d "$group_dir" ]] || continue
  GROUP_MIME="$(cat "$group_dir/.mime")"
  aws s3 sync "$group_dir" "s3://$BUCKET/static-web/media/sha256" \
    --profile "$PROFILE" --region "$REGION" --exclude ".mime" \
    --content-type "$GROUP_MIME" --cache-control "public, max-age=31536000, immutable" --only-show-errors
done

# Pre-baked w*/* thumbnails carry .webp / .png / .jpg extensions so AWS CLI sets exact image/* MIME automatically
aws s3 sync "$BUNDLE/media/sha256" "s3://$BUCKET/static-web/media/sha256" \
  --profile "$PROFILE" --region "$REGION" --exclude "*" --include "w*/*" \
  --cache-control "public, max-age=31536000, immutable" --only-show-errors

aws s3 cp "$BUNDLE/media/sha256/manifest.json" "s3://$BUCKET/static-web/media/sha256/manifest.json" \
  --profile "$PROFILE" --region "$REGION" --content-type "application/json; charset=utf-8" --cache-control "public, max-age=300" --only-show-errors
aws s3 sync "$BUNDLE/api" "s3://$BUCKET/static-web/api" \
  --profile "$PROFILE" --region "$REGION" --content-type "application/json; charset=utf-8" --cache-control "public, max-age=300, s-maxage=600" --delete --only-show-errors
aws s3 sync "$BUNDLE/record" "s3://$BUCKET/static-web/record" \
  --profile "$PROFILE" --region "$REGION" --content-type "application/json; charset=utf-8" --cache-control "public, max-age=300, s-maxage=600" --delete --only-show-errors
aws s3 cp "$BUNDLE/records.json" "s3://$BUCKET/static-web/records.json" \
  --profile "$PROFILE" --region "$REGION" --content-type "application/json; charset=utf-8" --cache-control "public, max-age=300" --only-show-errors
aws s3 sync "$BUNDLE/src" "s3://$BUCKET/static-web/src" \
  --profile "$PROFILE" --region "$REGION" --cache-control "public, max-age=300, s-maxage=3600" --delete --only-show-errors
aws s3 sync "$BUNDLE/three" "s3://$BUCKET/static-web/three" \
  --profile "$PROFILE" --region "$REGION" --cache-control "public, max-age=31536000, immutable" --delete --only-show-errors
aws s3 sync "$BUNDLE/spark" "s3://$BUCKET/static-web/spark" \
  --profile "$PROFILE" --region "$REGION" --cache-control "public, max-age=31536000, immutable" --delete --only-show-errors
if [[ -f "$BUNDLE/og-preview.jpg" ]]; then
  aws s3 cp "$BUNDLE/og-preview.jpg" "s3://$BUCKET/static-web/og-preview.jpg" \
    --profile "$PROFILE" --region "$REGION" --content-type "image/jpeg" --cache-control "public, max-age=86400" --only-show-errors
fi
if [[ -d "$BUNDLE/audio-guide" ]]; then
  aws s3 sync "$BUNDLE/audio-guide" "s3://$BUCKET/static-web/audio-guide" \
    --profile "$PROFILE" --region "$REGION" --content-type "audio/mpeg" --cache-control "public, max-age=86400" --delete --only-show-errors
fi
aws s3 cp "$BUNDLE/index.html" "s3://$BUCKET/static-web/index.html" \
  --profile "$PROFILE" --region "$REGION" --content-type "text/html; charset=utf-8" --cache-control "no-cache" --only-show-errors

# llms.txt guides other agents; DEPLOY-MANIFEST.json goes last, because a World reads it to know the rest has arrived
if [[ -f "$BUNDLE/llms.txt" ]]; then
  aws s3 cp "$BUNDLE/llms.txt" "s3://$BUCKET/static-web/llms.txt" \
    --profile "$PROFILE" --region "$REGION" --content-type "text/plain; charset=utf-8" --cache-control "public, max-age=300" --only-show-errors
fi
aws s3 cp "$BUNDLE/DEPLOY-MANIFEST.json" "s3://$BUCKET/static-web/DEPLOY-MANIFEST.json" \
  --profile "$PROFILE" --region "$REGION" --content-type "application/json; charset=utf-8" --cache-control "no-cache" --only-show-errors

# 3. Create or reuse CloudFront Origin Access Control (OAC)
OAC_ID="$(aws cloudfront list-origin-access-controls --profile "$PROFILE" \
  --query "OriginAccessControlList.Items[?Name=='solworld-public-oac'].Id | [0]" --output text)"
if [[ -z "$OAC_ID" || "$OAC_ID" == "None" ]]; then
  OAC_ID="$(aws cloudfront create-origin-access-control --profile "$PROFILE" --origin-access-control-config '{
    "Name": "solworld-public-oac",
    "Description": "SolWorld private S3 static-web OAC",
    "SigningProtocol": "sigv4",
    "SigningBehavior": "always",
    "OriginAccessControlOriginType": "s3"
  }' --query 'OriginAccessControl.Id' --output text)"
fi

# 4. Create or reuse CloudFront Response Headers Policy (HSTS + nosniff + SAMEORIGIN + Referrer-Policy)
RHP_ID="$(aws cloudfront list-response-headers-policies --type custom --profile "$PROFILE" \
  --query "ResponseHeadersPolicyList.Items[?ResponseHeadersPolicy.ResponseHeadersPolicyConfig.Name=='solworld-security-headers'].ResponseHeadersPolicy.Id | [0]" --output text)"
if [[ -z "$RHP_ID" || "$RHP_ID" == "None" ]]; then
  RHP_ID="$(aws cloudfront create-response-headers-policy --profile "$PROFILE" --response-headers-policy-config '{
    "Name": "solworld-security-headers",
    "Comment": "SolWorld public security headers",
    "SecurityHeadersConfig": {
      "StrictTransportSecurity": { "Override": true, "AccessControlMaxAgeSec": 31536000, "IncludeSubdomains": false },
      "ContentTypeOptions": { "Override": true },
      "FrameOptions": { "Override": true, "FrameOption": "SAMEORIGIN" },
      "ReferrerPolicy": { "Override": true, "ReferrerPolicy": "strict-origin-when-cross-origin" }
    }
  }' --query 'ResponseHeadersPolicy.Id' --output text)"
fi

# 5. Create or reuse CloudFront Distribution (OriginPath: /static-web, default HTTPS URL)
DIST_ID="$(aws cloudfront list-distributions --profile "$PROFILE" \
  --query "DistributionList.Items[?Comment=='solworld-public-preview'].Id | [0]" --output text)"
if [[ -z "$DIST_ID" || "$DIST_ID" == "None" ]]; then
  CALLER_REF="solworld-$(date +%s)"
  DIST_JSON="$(aws cloudfront create-distribution --profile "$PROFILE" --distribution-config "{
    \"CallerReference\": \"$CALLER_REF\",
    \"Comment\": \"solworld-public-preview\",
    \"Enabled\": true,
    \"DefaultRootObject\": \"index.html\",
    \"PriceClass\": \"PriceClass_100\",
    \"Origins\": {
      \"Quantity\": 1,
      \"Items\": [{
        \"Id\": \"solworld-s3-static\",
        \"DomainName\": \"$BUCKET.s3.$REGION.amazonaws.com\",
        \"OriginPath\": \"/static-web\",
        \"OriginAccessControlId\": \"$OAC_ID\",
        \"S3OriginConfig\": { \"OriginAccessIdentity\": \"\" }
      }]
    },
    \"DefaultCacheBehavior\": {
      \"TargetOriginId\": \"solworld-s3-static\",
      \"ViewerProtocolPolicy\": \"redirect-to-https\",
      \"Compress\": true,
      \"AllowedMethods\": { \"Quantity\": 2, \"Items\": [\"GET\", \"HEAD\"] },
      \"CachePolicyId\": \"658327ea-f89d-4fab-a63d-7e88639e58f6\",
      \"ResponseHeadersPolicyId\": \"$RHP_ID\"
    }
  }")"
  DIST_ID="$(echo "$DIST_JSON" | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.Distribution.Id)')"
  DIST_DOMAIN="$(echo "$DIST_JSON" | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.Distribution.DomainName)')"
else
  DIST_DOMAIN="$(aws cloudfront get-distribution --id "$DIST_ID" --profile "$PROFILE" --query 'Distribution.DomainName' --output text)"
  aws cloudfront create-invalidation --distribution-id "$DIST_ID" --paths "/index.html" "/llms.txt" "/DEPLOY-MANIFEST.json" "/og-preview.jpg" "/audio-guide/*" "/record/*" "/api/*" "/src/*" --profile "$PROFILE" >/dev/null
fi

# 6. Narrow S3 bucket policy granting read ONLY to this CloudFront distribution ARN
aws s3api put-bucket-policy --bucket "$BUCKET" --profile "$PROFILE" --policy "{
  \"Version\": \"2012-10-17\",
  \"Statement\": [{
    \"Sid\": \"AllowSolWorldCloudFrontOAC\",
    \"Effect\": \"Allow\",
    \"Principal\": { \"Service\": \"cloudfront.amazonaws.com\" },
    \"Action\": \"s3:GetObject\",
    \"Resource\": \"arn:aws:s3:::$BUCKET/static-web/*\",
    \"Condition\": { \"StringEquals\": { \"AWS:SourceArn\": \"arn:aws:cloudfront::$ACCOUNT_ID:distribution/$DIST_ID\" } }
  }]
}"

echo ""
echo "LIVE CLOUDFRONT PREVIEW READY:"
echo "  Museum URL:     https://$DIST_DOMAIN/"
echo "  Guided Intro:   https://$DIST_DOMAIN/?walk=intro"
echo "  Distribution:   $DIST_ID"
