import json
import re
import subprocess
import sys
from pathlib import Path


def _run(project: Path, *args: str) -> str:
    try:
        result = subprocess.run(
            ["conan", *args], cwd=project, capture_output=True, encoding="utf-8"
        )
    except OSError as exc:
        raise ValueError(f"Cannot run Conan 2: {exc}") from exc
    if result.returncode:
        raise ValueError(
            f"Conan failed: {result.stderr.strip() or result.stdout.strip()}"
        )
    return result.stdout.strip()


def _direct_helpers(recipe: Path, refs: list[str]) -> list[str]:
    # Conan flattens nested python_requires without recording direct edges.
    if len(refs) < 2:
        return refs
    import ast

    tree = ast.parse(recipe.read_bytes())
    for cls in tree.body:
        if not isinstance(cls, ast.ClassDef):
            continue
        for stmt in cls.body:
            if not isinstance(stmt, ast.Assign) or not any(
                isinstance(t, ast.Name) and t.id == "python_requires"
                for t in stmt.targets
            ):
                continue
            try:
                value = ast.literal_eval(stmt.value)
            except ValueError:
                break
            names = {
                r.split("/")[0] for r in ([value] if isinstance(value, str) else value)
            }
            direct = [r for r in refs if r.split("/")[0] in names]
            if len(direct) == len(names):
                return direct
    raise ValueError("Cannot determine direct python_requires; use --all")


def discover(
    project: Path, *, root_ref: str | None, args: list[str], include_all: bool
) -> list[tuple[str, Path]]:
    recipe = project / "conanfile.py"
    if not recipe.is_file() and not (project / "conanfile.txt").is_file():
        raise ValueError(f"No conanfile.py or conanfile.txt in {project}")
    if not _run(project, "--version").startswith("Conan version 2."):
        raise ValueError("Conan 2 is required")
    output = _run(project, "graph", "info", ".", "--no-remote", "--format=json", *args)
    try:
        graph = json.loads(output)["graph"]
        if graph.get("error"):
            raise ValueError(f"Conan graph error: {graph['error']}")
        nodes = graph["nodes"]
        (root_id,) = graph["root"]
        root = nodes[root_id]
        refs: set[str] = set()
        if root_ref is not None:
            match = re.fullmatch(
                r"([^/@#:]+)/([^/@#:]+)(?:@([^/@#:]+)/([^/@#:]+))?#[a-fA-F0-9]+",
                root_ref,
            )
            if not recipe.is_file() or not match:
                raise ValueError(
                    "Expected a conanfile.py and name/version[@user/channel]#revision for --conan-root-ref"
                )
            for key, value in zip(
                ("name", "version", "user", "channel"), match.groups(), strict=True
            ):
                if root.get(key) and root[key] != value:
                    raise ValueError(f"--conan-root-ref does not match project {key}")
            refs.add(root_ref)
        elif recipe.is_file():
            print(
                "Skipping Conan root export; specify --conan-root-ref to include it.",
                file=sys.stderr,
            )
        helpers = list(root.get("python_requires") or {})
        refs.update(helpers if include_all else _direct_helpers(recipe, helpers))
        selected = (
            nodes
            if include_all
            else {key for key, edge in root["dependencies"].items() if edge["direct"]}
        )
        for key in selected:
            if key == root_id:
                continue
            node = nodes[key]
            refs.add(node["ref"])
            if include_all:
                refs.update(node.get("python_requires") or {})
    except (KeyError, TypeError, AttributeError, json.JSONDecodeError) as exc:
        raise ValueError(f"Invalid Conan graph JSON: {exc}") from exc

    exports = []
    for ref in sorted(refs):
        if not re.search(r"#[a-fA-F0-9]+$", ref):
            raise ValueError(f"Missing Conan recipe revision for {ref}")
        path = Path(_run(project, "cache", "path", ref))
        if not path.is_absolute() or not path.is_dir():
            raise ValueError(f"Missing Conan export for {ref}: {path}")
        exports.append((ref, path))
    return exports
