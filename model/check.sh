#!/bin/sh
# Run the model checker (TLC) over the models in this directory.
#
#   model/check.sh claims                    the claims protocol, in the settings it is claimed safe in
#   model/check.sh claims-limits             the same protocol where it is known to fail: prints each failure
#   model/check.sh node                      every event the node model allows, for a small pipeline
#   model/check.sh node-limits               the node model with one rule taken out: prints each failure
#   model/check.sh trace <engagement.yaml> [<ledger file>]
#                                            a recorded ledger, event by event, against the node model;
#                                            with a ledger file, that file under the spec's pipeline
#   model/check.sh fixtures                  the ledgers kept in model/fixtures, each against its expected verdict
#   model/check.sh all                       claims and node
#
# Needs Java 11 or later, and for `trace` and `fixtures` a built percheron (npm run build).
# TLC is downloaded once, to $TLA_HOME (default ~/.cache/percheron-tla), and its
# hash is checked. Set TLA_JAR to use a tla2tools.jar you already have (an
# internal mirror, say); it is then used as it is.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
root=$(dirname "$here")
version=1.7.4
sha256=936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88
url="https://github.com/tlaplus/tlaplus/releases/download/v$version/tla2tools.jar"

command -v java >/dev/null 2>&1 || { echo "check.sh: java is not installed" >&2; exit 78; }
if [ -z "${TLA_JAR:-}" ]; then
  home="${TLA_HOME:-$HOME/.cache/percheron-tla}"
  TLA_JAR="$home/tla2tools-$version.jar"
  if [ ! -f "$TLA_JAR" ]; then
    mkdir -p "$home"
    echo "check.sh: fetching TLC $version" >&2
    curl -fsSL -o "$TLA_JAR.part" "$url" || { echo "check.sh: could not download $url" >&2; exit 78; }
    echo "$sha256  $TLA_JAR.part" | sha256sum -c - >/dev/null 2>&1 || { rm -f "$TLA_JAR.part"; echo "check.sh: the download is not the TLC this script expects (sha256 differs)" >&2; exit 78; }
    mv "$TLA_JAR.part" "$TLA_JAR"
  fi
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp "$here"/*.tla "$here"/*.cfg "$work"/

# tlc <module> <cfg file> : runs in $work, leaves the output in $work/out, returns TLC's status
runs=0
tlc() {
  runs=$((runs + 1))    # TLC names its own directory by the second; two runs in one second would collide
  (cd "$work" && java -XX:+UseParallelGC -cp "$TLA_JAR" tlc2.TLC -workers "${TLC_WORKERS:-auto}" -metadir "$work/states-$runs" -config "$2" "$1" > "$work/out" 2>&1)
}
verdict() {
  if grep -q "No error has been found" "$work/out"; then
    echo "holds ($(grep -o '[0-9,]* distinct states found' "$work/out" | tail -1))"
  elif grep -q "is violated" "$work/out"; then
    echo "FAILS: $(grep -o 'Invariant [A-Za-z]* is violated' "$work/out" | head -1)"
  else
    echo "did not run: $(grep -m1 -iE 'error|exception' "$work/out" || tail -1 "$work/out")"
  fi
}

# claims <controllers> <ttl> <stall> <skew> <fenced> <conditional release> <max time> <invariants...>
claims() {
  ctl=$1 ttl=$2 stall=$3 skew=$4 fenced=$5 cond=$6 max=$7; shift 7
  cat > "$work/Claims.cfg" <<CFG
SPECIFICATION Spec
CONSTANTS
    Controllers = $ctl
    TTL = $ttl
    Stall = $stall
    Skew = $skew
    Fenced = $fenced
    CondRelease = $cond
    MaxTime = $max
INVARIANTS TypeOK $*
SYMMETRY Interchangeable
CFG
  tlc Claims.tla Claims.cfg || true
  printf '  claim life %s, stall %s, clock skew %s, release %s, writes %s: %s\n' "$ttl" "$stall" "$skew" \
    "$([ "$cond" = TRUE ] && echo conditional || echo unconditional)" "$([ "$fenced" = TRUE ] && echo fenced || echo unfenced)" "$(verdict)"
  # Holding is TLC saying so. A run that stopped for any other reason did not hold.
  grep -q "No error has been found" "$work/out"
}
# The last run ended on this invariant being broken, and not on anything else: another
# invariant, a model that does not parse, a TLC that fell over.
violated() { grep -q "Invariant $1 is violated" "$work/out"; }

# without <property> <file> <change> <change to the settings> <what was changed>
# The model with one rule changed, checked for that property alone: it has to be the one broken.
without() {
  sed "$3" "$here/$2" > "$work/$2"
  if cmp -s "$here/$2" "$work/$2"; then
    echo "  $5: the rule this run takes out is no longer in $2 as check.sh knows it"; status=1; return
  fi
  # `Finite` ends the search where the rule taken out let a count grow, so a property that no longer fails is reported and not waited for.
  sed -e "s/^INVARIANTS.*/INVARIANTS $1/" -e "s/^CONSTRAINT Bounded$/CONSTRAINTS Bounded Finite/" ${4:+-e "$4"} "$here/NodeExplore.cfg" > "$work/Limit.cfg"
  tlc NodeExplore.tla Limit.cfg || true
  echo "  $5: $(verdict)"
  violated "$1" || status=1
  cp "$here/$2" "$work/$2"
}

status=0
cli="${PERCHERON:-node $root/dist/cli.js}"
case "${1:-all}" in
  claims|all)
    echo "Claims.tla: two controllers never act on one node at once, while stall + clock skew is at most half a claim's life"
    all="OneWriter NoStaleWrite HolderIsNamed"
    claims "{a, b}" 4 0 0 FALSE TRUE 10 $all || status=1
    claims "{a, b}" 4 2 0 FALSE TRUE 10 $all || status=1
    claims "{a, b}" 4 0 2 FALSE TRUE 10 $all || status=1
    claims "{a, b}" 4 1 1 FALSE TRUE 10 $all || status=1
    claims "{a, b}" 6 2 1 FALSE TRUE 13 $all || status=1
    claims "{a, b, c}" 4 1 0 FALSE TRUE 7 $all || status=1
    ;;
esac
case "${1:-all}" in
  claims-limits)
    echo "Claims.tla: where the protocol fails (each line is expected to say FAILS)"
    all="OneWriter NoStaleWrite HolderIsNamed"
    echo " past half a claim's life:"
    # Each is checked for the one invariant it is known to break, so that one cannot be emptied unseen.
    claims "{a, b}" 4 3 0 FALSE TRUE 10 OneWriter || true; violated OneWriter || status=1
    claims "{a, b}" 4 1 2 FALSE TRUE 10 OneWriter || true; violated OneWriter || status=1
    claims "{a, b}" 4 3 0 FALSE TRUE 10 NoStaleWrite || true; violated NoStaleWrite || status=1
    echo " a release written with no condition, as it was before this model:"
    claims "{a, b}" 4 1 0 FALSE FALSE 10 HolderIsNamed || true; violated HolderIsNamed || status=1
    echo " and what fenced writes would buy (not built): no stale write at any stall"
    claims "{a, b}" 4 4 2 TRUE TRUE 10 NoStaleWrite || status=1
    ;;
esac
case "${1:-all}" in
  node|all)
    echo "Node.tla: one node, sent back up to twice"
    tlc NodeExplore.tla NodeExplore.cfg || true
    echo "  $(verdict)"; grep -q "No error has been found" "$work/out" || status=1
    echo "Node.tla: two nodes, the second waiting on the first"
    tlc NodeExplore.tla NodeExploreTwo.cfg || true
    echo "  $(verdict)"; grep -q "No error has been found" "$work/out" || status=1
    echo "Node.tla: maxConcurrent as the number of live nodes (expected to say FAILS: a node that leaves a gate takes no place)"
    sed 's/^INVARIANTS.*/INVARIANTS ConcurrencyBound/' "$here/NodeExploreTwo.cfg" > "$work/Conc.cfg"
    tlc NodeExplore.tla Conc.cfg || true
    echo "  $(verdict)"; grep -q "ConcurrencyBound is violated" "$work/out" || status=1
    ;;
  node-limits)
    # Each property of the node model rests on a rule in it. Take the rule out and the
    # property has to fail, and fail by name. A property that was emptied holds whatever
    # the model does, passes `node` for the wrong reason, and fails here.
    echo "Node.tla: with one rule taken out, the property that rests on it has to fail (each line is expected to say FAILS)"
    without BoundedRounds Node.tla 's/IF r2.rounds\[<<from, t>>\] > MaxRounds$/IF r2.rounds[<<from, t>>] > MaxRounds + 1/' "" \
      "the pass over maxRounds enters the step instead of escalating"
    without BoundedHops Node.tla 's/IF r.hops + 1 > MaxHops$/IF r.hops + 1 > MaxHops + 1/' "" \
      "the step over maxHops is entered instead of escalating"
    without BoundedWork Node.tla '/^        \/\\ e.s \\notin r.out$/d' 's/MaxHops = 7/MaxHops = 2/' \
      "a step with a task out may be dispatched again"
    without ComesToRest Node.tla '/^        \/\\ e.s \\notin r.out$/d' 's/MaxHops = 7/MaxHops = 2/' \
      "the same, so the controller can keep itself busy"
    without IrreversibleBehindGate NodeExplore.tla 's/s = "validate" -> X_To("review",/s = "validate" -> X_To("publish",/' "" \
      "a pipeline that routes from a check straight to the irreversible step"
    ;;
  trace)
    spec="${2:?usage: check.sh trace <engagement.yaml> [<ledger file>]}"
    if [ -n "${3:-}" ]; then
      $cli trace "$spec" --ledger "$3" --out "$work" || exit 78
    else
      $cli trace "$spec" --out "$work" || exit 78
    fi
    tlc TraceRun.tla TraceRun.cfg || true
    node "$here/explain.mjs" "$work/out" "$work/TraceRun.events.json" || status=1
    ;;
  fixtures)
    # Recorded ledgers kept in model/fixtures, each read under the pipeline in its own
    # directory and held to the verdict `expected` gives for it: its first line has to begin with it.
    # A ledger the model should refuse has to be refused at the event named, and one it
    # should allow has to be read to the end.
    echo "model/fixtures: recorded ledgers against Node.tla, each with the verdict it has to get"
    [ -f "$root/dist/cli.js" ] || [ -n "${PERCHERON:-}" ] || { echo "check.sh: percheron is not built (npm run build)" >&2; exit 78; }
    seen=0
    while IFS='|' read -r ledger want; do
      case "$ledger" in ''|'#'*) continue ;; esac
      seen=$((seen + 1))
      # A ledger is read under the `engagement.yaml` in its own directory.
      if ! $cli trace "$here/fixtures/$(dirname "$ledger")/engagement.yaml" --ledger "$here/fixtures/$ledger" --out "$work" > "$work/trace.out" 2>&1; then
        echo "  $ledger: could not be read: $(head -1 "$work/trace.out")"; status=1; continue
      fi
      tlc TraceRun.tla TraceRun.cfg || true
      got=$(node "$here/explain.mjs" "$work/out" "$work/TraceRun.events.json" | head -1) || true
      case "$got" in
        "$want"*) echo "  $ledger: as expected: $got" ;;
        *) echo "  $ledger: NOT AS EXPECTED"; echo "      wanted: $want"; echo "      got:    $got"; status=1 ;;
      esac
    done < "$here/fixtures/expected"
    # Every ledger there has a line, so one added without a verdict is not passed over.
    for f in "$here"/fixtures/*.json "$here"/fixtures/*/*.json; do
      [ -f "$f" ] || continue
      name=${f#"$here/fixtures/"}
      grep -q "^$name|" "$here/fixtures/expected" || { echo "  $name: has no line in model/fixtures/expected"; status=1; }
    done
    [ "$seen" -gt 0 ] || { echo "  model/fixtures/expected names no ledger"; status=1; }
    ;;
esac
exit $status
