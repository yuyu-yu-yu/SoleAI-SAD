#!/usr/bin/env bash
# Use a new local directory, a disposable SQLite database and a private Redis instance.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
out="${1:-$root/artifacts/sad-$(date +%Y%m%d-%H%M%S)}"
if [ -e "$out" ]; then echo "Choose a new output directory" >&2; exit 2; fi
mkdir -p "$out"
out="$(cd "$out" && pwd)"
cd "$root"
for bin in docker node npm flutter sqlite3 python3; do command -v "$bin" >/dev/null; done
if [ -e .env ] || [ -e services/api-server/.env ]; then
  echo "Use a clean copy without configured service credentials" >&2
  exit 2
fi
export CHECKPOINT_DISABLE=1 PRODUCT_POOL_RESUME_IMPORT_ON_START=false
unset A3_SELLER_QUOTE_URL A3_REDIS_URL
scratch="$(mktemp -d)"
export DATABASE_URL="file:$scratch/isolated.db"
cid=""; pid=""
finish() {
  if [ -n "$pid" ]; then kill -TERM "$pid" 2>/dev/null || :; wait "$pid" || :; fi
  if [ -n "$cid" ]; then docker stop "$cid" >/dev/null || :; fi
  rm -rf -- "$scratch"
}
trap finish EXIT
trap 'exit 130' INT TERM
npm --workspace services/api-server run prisma:generate > "$out/prisma.log" 2>&1
npm run api:build > "$out/build.log" 2>&1
npm --workspace services/api-server run test:unit -- --runInBand > "$out/unit.log" 2>&1
npm --workspace services/api-server run test:a3-fang > "$out/http.log" 2>&1
cd "$root/apps/mobile-flutter"
flutter analyze --no-pub >"$out/analyze.log" 2>&1
flutter test --no-pub -r expanded > "$out/flutter.log" 2>&1
cd "$root/services/api-server"
ts="$root/node_modules/.bin/ts-node"
"$ts" scripts/a3-check/loopback.ts --publication > "$out/publication.log" 2>&1
mkdir -p "$out/dialogue"
"$ts" scripts/a3-check/old-new.ts > "$out/dialogue/C3-merged.jsonl"
"$ts" scripts/a3-zang/run-all-zang-experiments.ts --out-dir "$out/C" > "$out/C.log" 2>&1
cid="$(docker run --rm -d -p 127.0.0.1::6379 redis:7.4.11-alpine redis-server --bind 0.0.0.0 --maxmemory 128mb --maxmemory-policy allkeys-lru --save "" --appendonly no)"
export A3_REDIS_URL="redis://$(docker port "$cid" 6379/tcp | head -1)"
"$ts" scripts/a3-fang/run-all-fang-experiments.ts --out-dir "$out/AB" --reps 10 > "$out/AB.log" 2>&1
docker stop "$cid" >/dev/null; cid=""
cid="$(docker run --rm -d -p 127.0.0.1::6379 redis:7.4.11-alpine redis-server --bind 0.0.0.0 --maxmemory 128mb --maxmemory-policy allkeys-lru --save "" --appendonly no)"
export A3_REDIS_URL="redis://$(docker port "$cid" 6379/tcp | head -1)"
"$ts" scripts/a3-check/loopback.ts > "$out/server.log" 2>&1 & pid=$!
for (( i=0; i<150; i++ )); do
  if grep -q '^CHECK_DB=' "$out/server.log"; then break; fi
  kill -0 "$pid" || exit 1
  sleep 0.2
done
url="$(sed -n 's/^CHECK_URL=//p' "$out/server.log")"
database="$(sed -n 's/^CHECK_DB=//p' "$out/server.log")"
[[ "$url" == http://127.0.0.1:* && -f "$database" ]]
"$ts" scripts/a3-zang/merged-loopback-verify.ts --base-url "$url" --session-id s-node > "$out/node-loop.json"
cd "$root/apps/mobile-flutter"
flutter test --no-pub -r expanded --dart-define=LOCAL_A3_API="$url" tool/check_local.dart > "$out/client.log" 2>&1
sqlite3 -readonly -json "$database" "select productId,count(*) as events from OfferObservation group by productId" > "$out/observations.json"
sqlite3 -readonly -json "$database" "select s.sessionId,s.turnIndex,json_extract(s.appliedFilterJson,'$.priceMin') as priceMin,json_extract(s.appliedFilterJson,'$.priceMax') as priceMax,json_extract(s.appliedFilterJson,'$.platformsExclude') as excluded,group_concat(i.title) as offers from CandidateSnapshot s left join CandidateItem i on i.snapshotId=s.id where s.sessionId in ('s-dart','s-race') group by s.id order by s.sessionId,s.turnIndex" > "$out/database.json"
python3 "$root/scripts/verify-sad.py" "$out"
python3 "$root/scripts/test-verifier.py" "$out" > "$out/verifier-negative.log"
