"""Lists the imports between a repository's Python files, using CPython's own parser.

Written apart from the scanner, so that the two can be compared. It reads the code and never runs it.
"""
import ast
import json
import os
import subprocess
import sys

root = sys.argv[1]
listed = subprocess.run(["git", "-C", root, "ls-files", "*.py"], capture_output=True, text=True, check=True).stdout
files = [path for path in listed.split("\n") if path]
known = set(files)


def module_file(path):
    for candidate in (path + ".py", os.path.join(path, "__init__.py")):
        if candidate in known:
            return candidate
    return None


def search_paths(path):
    """The folder that holds the file's top package, then every folder above it."""
    folder = os.path.dirname(path)
    while folder and os.path.join(folder, "__init__.py") in known:
        folder = os.path.dirname(folder)
    found = [folder]
    while folder:
        folder = os.path.dirname(folder)
        found.append(folder)
    return [*found, "src"]


edges = set()
unreadable = []
for path in files:
    try:
        with open(os.path.join(root, path), encoding="utf-8") as source:
            tree = ast.parse(source.read())
    except SyntaxError:
        unreadable.append(path)  # Newer syntax than this Python knows.
        continue
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            imports = [(0, name.name, None) for name in node.names]
        elif isinstance(node, ast.ImportFrom):
            imports = [(node.level, node.module or "", name.name) for name in node.names]
        else:
            continue
        for level, module, name in imports:
            if level:
                folder = os.path.dirname(path)
                for _ in range(level - 1):
                    folder = os.path.dirname(folder)
                places = [folder]
            elif module.split(".")[0] in sys.stdlib_module_names:
                continue
            else:
                places = search_paths(path)
            for place in places:
                base = os.path.join(place, *module.split(".")) if module else place
                target = module_file(base)
                nested = None
                if name and name != "*" and (target is None or target.endswith("__init__.py")):
                    nested = module_file(os.path.join(base, name))
                if target or nested:
                    edges.update((path, hit) for hit in (target, nested) if hit and hit != path)
                    break
print(json.dumps({"edges": sorted(edges), "unreadable": unreadable}))
