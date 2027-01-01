"""Read a PIT mutations.xml and say what survived in the files a node changed.

    python3 mutants.py <mutations.xml> <file listing the changed source paths>

PIT mutates whole packages; only mutants in the changed files are counted, so a node
answers for its own code and not for its neighbours'. Prints the survivors, then the
numbers as MEASURE lines for percheron. Exit 1 when PIT_MIN_STRENGTH is set and the
test strength is below it, 0 otherwise.

Four outcomes are kept apart, because they mean different things:
  killed      a test failed with the mutant in place
  survived    tests ran the mutated line and none failed: a test that does not check what it runs
  uncovered   no test among those run reaches the line
  timed out   the tests did not finish: PIT calls it detected; here it is only counted
"""

import os
import sys
import xml.etree.ElementTree as ET


def main() -> int:
    report, changed_list = sys.argv[1], sys.argv[2]
    changed = [line.strip() for line in open(changed_list).read().split("\n") if line.strip()]
    counts = {"killed": 0, "survived": 0, "uncovered": 0, "timed-out": 0}
    survivors, uncovered_lines = [], {}

    for m in ET.parse(report).getroot().iter("mutation"):
        package = (m.findtext("mutatedClass") or "").rsplit(".", 1)[0].replace(".", "/")
        source = f"{package}/{m.findtext('sourceFile') or ''}"
        path = next((c for c in changed if c.endswith(source)), None)
        if path is None:
            continue
        status = m.get("status")
        where = f"{path}:{m.findtext('lineNumber')}"
        if status == "KILLED":
            counts["killed"] += 1
        elif status == "SURVIVED":
            counts["survived"] += 1
            survivors.append(f"SURVIVED {where} in {m.findtext('mutatedMethod')}: {m.findtext('description')}")
        elif status == "NO_COVERAGE":
            counts["uncovered"] += 1
            uncovered_lines.setdefault(path, set()).add(int(m.findtext("lineNumber") or 0))
        elif status == "TIMED_OUT":
            counts["timed-out"] += 1
        # NON_VIABLE, MEMORY_ERROR and RUN_ERROR say nothing about the tests.

    total = sum(counts.values())
    judged = counts["killed"] + counts["survived"]
    for line in survivors:
        print(line)
    for path in sorted(uncovered_lines):
        lines = ", ".join(str(n) for n in sorted(uncovered_lines[path]))
        print(f"UNCOVERED {path}: no test that was run reaches line(s) {lines}")
    if total == 0:
        print("no mutants in the changed files")
        return 0

    print(f"MEASURE mutants {total}")
    for name, value in counts.items():
        print(f"MEASURE {name} {value}")
    strength = None
    if judged:
        # Of the mutants a test ran, the share a test caught. Uncovered code is a different fault, counted above.
        strength = round(100 * counts["killed"] / judged, 1)
        print(f"MEASURE strength {strength}")

    floor = os.environ.get("PIT_MIN_STRENGTH")
    if floor and strength is not None and strength < float(floor):
        print(f"FAILED test strength {strength}% is below {floor}%: {counts['survived']} mutant(s) survived (the SURVIVED lines above)")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
