#!/usr/bin/env bash
# Render a faceless-shorts project on Kyle's laptop GPU via Tailscale worker.
# Usage: render-remote.sh <projectDir> <out.mp4> [fps=24] [workers=2] [qs]
# qs empty = full quality (res 1, AA 4, shadow 2048). Example qs: '&res=0.85'
set -euo pipefail
PROJ="$(cd "$1" && pwd)"; OUT="$2"; FPS="${3:-24}"; WORKERS="${4:-2}"; QS="${5:-}"
WORKER="${WORKER:?set WORKER=http://<laptop-tailnet-ip>:8791}"
PROXY="${HTTPS_PROXY%:*}:3130"
STAGE="$(mktemp -d)"; trap 'rm -rf "$STAGE"' EXIT
mkdir -p "$STAGE/project"
# copy project without caches/renders/review (regenerable, keeps zip small)
tar -C "$PROJ" --exclude='./.framecache' --exclude='./renders' --exclude='./review' -cf - . \
  | tar -C "$STAGE/project" -xf -
cp "$HOME/workspace/custom-skills/faceless-shorts/scripts/render-fast.mjs" "$STAGE/"
(cd "$STAGE" && zip -qr job.zip project render-fast.mjs && unzip -tq job.zip >/dev/null)
echo "job zip: $(du -h "$STAGE/job.zip" | cut -f1)  fps=$FPS workers=$WORKERS qs=${QS:-full}"
QS_ENC="$(python3 -c "import urllib.parse,sys;print(urllib.parse.quote(sys.argv[1],safe=''))" "$QS")"
RESP="$(curl -s --fail-with-body --proxy "$PROXY" -X POST --data-binary @"$STAGE/job.zip" \
  "$WORKER/jobs?name=$(basename "$PROJ")&fps=$FPS&workers=$WORKERS&qs=$QS_ENC")"
echo "submitted: $RESP"
ID="$(python3 -c "import json,sys;print(json.loads(sys.argv[1])['id'])" "$RESP")"
T0=$(date +%s)
while :; do
  sleep 1
  ST="$(curl -s --fail-with-body --proxy "$PROXY" "$WORKER/jobs/$ID")"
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
    failed) echo "$ST" | python3 -c "import json,sys;print(json.load(sys.stdin)['log'][-3000:])"; exit 1 ;;
  esac
done
curl -s --fail-with-body --proxy "$PROXY" "$WORKER/jobs/$ID/out.mp4" -o "$OUT"
echo "downloaded $OUT ($(du -h "$OUT" | cut -f1)) in $(($(date +%s)-T0))s total"
curl -s --proxy "$PROXY" "$WORKER/jobs/$ID" | python3 -c "import json,sys;print(json.load(sys.stdin)['log'][-1500:])"
