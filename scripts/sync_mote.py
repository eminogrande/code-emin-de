"""Refresh the small, unmodified slices we use from a reviewed upstream commit."""
import ast
import pathlib
import re
import subprocess
import sys

dest = pathlib.Path(__file__).resolve().parents[1] / "emin"


def update(checkout, rev):
    if not re.fullmatch("[0-9a-f]{40}", rev):
        raise ValueError("Supply the full reviewed upstream commit SHA")

    def read(path):
        return subprocess.check_output(["git", "-C", checkout, "show", rev + ":" + path], text=True)

    license_text = read("LICENSE")
    if not license_text.startswith("MIT License"):
        raise ValueError("Review upstream license change")
    output = [f'"""Generated from https://github.com/slavingia/mote/tree/{rev} via scripts/sync_mote.py. See LICENSE.mote."""',
              'import re\nfrom datetime import datetime, timedelta']
    for module, names in {"calendar": ["UNITS", "parse", "field", "following"],
                          "recall": ["BEFORE", "parts"], "mcp": ["signature"],
                          "tools": ["_schema"]}.items():
        src = read(f"mote/{module}.py")
        for name in names:
            node = next(n for n in ast.parse(src).body if getattr(n, "name", None) == name
                        or isinstance(n, ast.Assign) and src.splitlines()[n.lineno-1].startswith(name))
            output.append(ast.get_source_segment(src, node))
    (dest / "upstream.py").write_text("\n\n\n".join(output) + "\n")
    (dest / "LICENSE.mote").write_text(license_text)


if __name__ == "__main__":
    update(*sys.argv[1:])
