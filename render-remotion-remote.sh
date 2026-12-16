#!/usr/bin/env bash
# Render a Remotion project on Kyle's laptop GPU via Tailscale worker v2.
# Usage: render-remotion-remote.sh <projectDir> <out.mp4> [comp=Video] [video] [look=lite|full]
# Env: CONCURRENCY (default 2), FRAMES (e.g. 0-99, optional), WORKER (override URL)
# First job for a new package.json runs npm install on the laptop (minutes).
set -euo pipefail
PROJ="$(cd "$1" && pwd)"; OUT="$2"; COMP="${3:-Video}"; VIDEO="${4:-}"; LOOK="${5:-lite}"
WORKER="${WORKER:?set WORKER=http://<laptop-tailnet-ip>:8791}"
PROXY="${HTTPS_PROXY%:*}:3130"
[ -f "$PROJ/package.json" ] || { echo "no package.json in $PROJ"; exit 1; }
STAGE="$(mktemp -d)"; trap 'rm -rf "$STAGE"' EXIT
tar -C "$PROJ" --exclude='./node_modules' --exclude='./out' --exclude='./.git' \
  --exclude='./renders' --exclude='./review' -cf - . | tar -C "$STAGE" -xf -
(cd "$STAGE" && zip -qr job.zip . && unzip -tq job.zip >/dev/null)
echo "job zip: $(du -h "$STAGE/job.zip" | cut -f1)  comp=$COMP video=${VIDEO:-default} look=$LOOK concurrency=${CONCURRENCY:-2} frames=${FRAMES:-all}"
QS="name=$(basename "$PROJ")&comp=$COMP&look=$LOOK&concurrency=${CONCURRENCY:-2}"
[ -n "$VIDEO" ] && QS="$QS&video=$VIDEO"
[ -n "${FRAMES:-}" ] && QS="$QS&frames=$FRAMES"
CURL=(curl -s --fail-with-body)
[ -n "${NO_PROXY_WORKER:-}" ] || CURL+=(--proxy "$PROXY")
RESP="$("${CURL[@]}" -X POST --data-binary @"$STAGE/job.zip" "$WORKER/remotion-jobs?$QS")"
echo "submitted: $RESP"
ID="$(python3 -c "import json,sys;print(json.loads(sys.argv[1])['id'])" "$RESP")"
T0=$(date +%s)
while :; do
  sleep 2
  ST="$("${CURL[@]}" "$WORKER/remotion-jobs/$ID")"
  read -r STATE DESC <<<"$(printf '%s' "$ST" | python3 -c '
import json,sys
j=json.load(sys.stdin)
parts=[j.get("phase") or j["state"]]
if j.get("progressPct") is not None: parts.append(str(j["progressPct"]) + "%")
if j.get("framesDone") is not None: parts.append("frame %s/%s" % (j["framesDone"], j["framesTotal"]))
if j.get("etaSec"): parts.append("eta %ss" % j["etaSec"])
print(j["state"], " ".join(str(x) for x in parts))
')"
  echo "[$(($(date +%s)-T0))s] $STATE $DESC"
  case "$STATE" in
    done|cancelled) break ;;
    failed) echo "$ST" | python3 -c "import json,sys;print(json.load(sys.stdin)['log'][-4000:])"; exit 1 ;;
  esac
done
"${CURL[@]}" "$WORKER/remotion-jobs/$ID/out.mp4" -o "$OUT"
echo "downloaded $OUT ($(du -h "$OUT" | cut -f1)) in $(($(date +%s)-T0))s total"
"${CURL[@]}" "$WORKER/remotion-jobs/$ID" | python3 -c "import json,sys;print(json.load(sys.stdin)['log'][-2000:])"
