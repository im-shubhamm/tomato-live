#!/bin/sh
# Run from a clean committed checkout, after scripts/local-db.sh and npm ci.
set -eu
revision=$(git rev-parse HEAD)
out="docs/verification/final/$revision"
mkdir -p "$out"
git diff --quiet HEAD -- || { echo 'Tracked files differ from HEAD'; exit 1; }
export FRESH_DB=true RUN_DIR="$out"
run() {
 name=$1
 shift
 echo "Running $name"
 if "$@" > "$out/$name.txt" 2>&1; then echo "Passed $name"; else tail -40 "$out/$name.txt"; return 1; fi
}
rehearse() { node --env-file=.env scripts/rehearse.cjs "$@"; }
run lint npm run lint
run build npm run build
node --env-file=.env dist/main.js spec | diff - docs/openapi.json
run tests rehearse
run bonuses env ENABLE_SURGE=true ENABLE_BATCHING=true ENABLE_RATE_LIMIT=true node --env-file=.env scripts/rehearse.cjs --test tests/bonus.test.cjs
run recovery env REHEARSAL_MODE=api node --env-file=.env scripts/rehearse.cjs --test tests/recovery.test.cjs
run deadline env DISPATCH_TIMEOUT_SECONDS=2 node --env-file=.env scripts/rehearse.cjs --test tests/deadline.test.cjs
for proxy in direct trusted; do
 cidr=''
 if [ "$proxy" = trusted ]; then cidr=127.0.0.1/32; fi
 run "proxy-$proxy" env TRUSTED_PROXY_CIDRS="$cidr" ENABLE_RATE_LIMIT=true node --env-file=.env scripts/rehearse.cjs --test tests/proxy.test.cjs
done
run mutations node --env-file=.env scripts/mutations.cjs
run ping rehearse scripts/profile-ping.cjs
for scenario in fast default eval saturation bonuses-eval hotspot-surge faults single-burst; do
 setting=$scenario
 case "$scenario" in
 bonuses-eval) set -- ENABLE_BATCHING=true ENABLE_SURGE=true ENABLE_RATE_LIMIT=true; setting=eval;;
 hotspot-surge) set -- ENABLE_SURGE=true; setting=saturation;;
 faults) set -- FAULTS=true; setting=fast;;
 single-burst) set -- ENABLE_RATE_LIMIT=true SINGLE_CUSTOMER=true BURST=true; setting=eval;;
 *) set -- ;;
 esac
 run "load-$scenario" env "$@" RUN_NAME="$scenario" node --env-file=.env scripts/rehearse.cjs scripts/sim.cjs "$setting"
done
echo "Verified $revision"
