#!/bin/sh
# Mutation probe for one node: do the node's tests notice when its code is changed?
# Run from the workspace root, as a check step:
#   sh probe.sh {node.base}
#
# It mutates the production code this node changed since <base> (PIT, through a Gradle
# init script, so the project's build is untouched), runs the tests in the same packages,
# and reports what survived. The numbers go to percheron as MEASURE lines.
#
# It is advisory by default: exit 0 whatever survived. Set PIT_MIN_STRENGTH (a percentage)
# to fail the step below it. A survivor is not always a fault: some mutants change nothing
# a test could see, and no test can kill those.
#
#   exit 0   ran (or nothing to mutate)
#   exit 1   test strength is below PIT_MIN_STRENGTH: the work's to fix
#   exit 78  the probe could not run: not the work's. Put `escalateOn: [78]` on the step.
#
#   PIT_SRC             production source roots, space-separated (default: src/main/kotlin src/main/java)
#   PIT_EXCLUDED_TESTS  test classes to leave out, comma-separated globs. Leave out tests
#                       that start a container or a whole application: they run once per
#                       mutant, and a mutant they cover is reported as timed out, not killed.
#   PIT_GRADLE          the Gradle command (default: ./gradlew)
# and whatever pit.init.gradle reads.
here=$(cd "$(dirname "$0")" && pwd)
base="${1:?usage: probe.sh <base revision>}"
roots="${PIT_SRC:-src/main/kotlin src/main/java}"
gradle="${PIT_GRADLE:-./gradlew}"

stop() { echo "PROBE COULD NOT RUN: $1"; exit 78; }

command -v python3 >/dev/null 2>&1 || stop "python3 is not installed"
git rev-parse --quiet --verify "$base^{commit}" >/dev/null 2>&1 || stop "git does not know the base revision $base"

changed=$(mktemp) || stop "no temporary file"
trap 'rm -f "$changed"' EXIT
# shellcheck disable=SC2086
git diff --name-only --diff-filter=AMR "$base"...HEAD -- $roots > "$changed" || stop "git diff against $base failed"
if [ ! -s "$changed" ]; then
  echo "no production code changed since $base under: $roots"
  exit 0
fi

# The packages the changed files are in, as PIT globs: com/shed/loan/Loan.kt -> com.shed.loan.*
globs=$(python3 -I - "$changed" $roots <<'PY'
import os, sys
roots = [r.rstrip("/") + "/" for r in sys.argv[2:]]
packages = set()
for path in open(sys.argv[1]).read().split("\n"):
    for root in roots:
        if path.startswith(root):
            directory = os.path.dirname(path[len(root):])
            if directory:
                packages.add(directory.replace("/", ".") + ".*")
print(",".join(sorted(packages)))
PY
) || stop "could not work out the changed packages"
[ -n "$globs" ] || { echo "the changed files are in no package under: $roots"; exit 0; }

[ -x "$gradle" ] || command -v "$gradle" >/dev/null 2>&1 || stop "$gradle is not here"
echo "mutating $globs"
log=$(mktemp) || stop "no temporary file"
trap 'rm -f "$changed" "$log"' EXIT
if ! PIT_CLASSES="$globs" PIT_TESTS="${PIT_TESTS:-$globs}" "$gradle" -q --init-script "$here/pit.init.gradle" pitest > "$log" 2>&1; then
  grep -E "did not pass without mutation|PitHelpError|What went wrong|^\* |Could not|error:" "$log" | head -12
  tail -5 "$log"
  stop "PIT did not finish. A test that fails before any mutation is either a red suite or a test that needs something PIT's JVMs were not given (PIT_JVM_ARGS, PIT_EXCLUDED_TESTS)"
fi

report="${PIT_REPORT:-build/reports/pitest/mutations.xml}"
[ -f "$report" ] || stop "PIT wrote no report at $report"
python3 -I "$here/mutants.py" "$report" "$changed"
