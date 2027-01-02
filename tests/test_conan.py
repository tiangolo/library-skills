import json
import subprocess
from pathlib import Path

import pytest

from library_skills import conan


@pytest.fixture
def recipe(tmp_path: Path) -> Path:
    path = tmp_path / "conanfile.py"
    path.write_text('class Root:\n    python_requires = "helper/1.0"\n')
    return path


@pytest.fixture
def graph() -> dict:
    return {
        "graph": {
            "root": {"0": "app/1.0"},
            "nodes": {
                "0": {
                    "name": "app",
                    "version": "1.0",
                    "python_requires": {"helper/1.0#aa": {}, "nested/1.0#bb": {}},
                    "dependencies": {
                        "1": {"direct": True},
                        "2": {"direct": True},
                        "3": {"direct": False},
                    },
                },
                "1": {"ref": "lib/1.0#cc", "python_requires": {"extra/2#dd": {}}},
                "2": {"ref": "lib/1.0#cc"},
                "3": {"ref": "transitive/1.0#ee"},
            },
        }
    }


def test_recipe_revisions_and_depth(recipe, graph, monkeypatch):
    calls = []

    def run(cmd, *, cwd, **kwargs):
        assert cwd == recipe.parent
        if cmd == ["conan", "--version"]:
            output = "Conan version 2.35.0"
        elif cmd[1] == "graph":
            assert cmd[2:] == [
                "info",
                ".",
                "--no-remote",
                "--format=json",
                "--profile:host=myprofile",
            ]
            output = json.dumps(graph)
        else:
            assert cmd[:3] == ["conan", "cache", "path"]
            calls.append(cmd[3])
            output = str(recipe.parent)
        return subprocess.CompletedProcess(cmd, 0, output)

    monkeypatch.setattr(subprocess, "run", run)
    for include_all in (False, True):
        calls.clear()
        exports = conan.discover(
            recipe.parent,
            root_ref="app/1.0@user/stable#ff",
            args=["--profile:host=myprofile"],
            include_all=include_all,
        )
        expected = {"app/1.0@user/stable#ff", "helper/1.0#aa", "lib/1.0#cc"}
        if include_all:
            expected.update({"nested/1.0#bb", "transitive/1.0#ee", "extra/2#dd"})
        assert calls == sorted(expected)
        assert exports == [(ref, recipe.parent) for ref in sorted(expected)]


@pytest.mark.parametrize(
    ("ref", "error"),
    [
        ("app/1.0", "revision"),
        ("wrong/1.0#ff", "project name"),
        ("app/2#ff", "version"),
    ],
)
def test_invalid_root_ref(recipe, graph, monkeypatch, ref, error):
    monkeypatch.setattr(
        conan,
        "_run",
        lambda _, *args: (
            "Conan version 2.1" if args[0] == "--version" else json.dumps(graph)
        ),
    )
    with pytest.raises(ValueError, match=error):
        conan.discover(recipe.parent, root_ref=ref, args=[], include_all=False)


def test_missing_manifest_or_conan(tmp_path, monkeypatch):
    def discover():
        conan.discover(tmp_path, root_ref=None, args=[], include_all=False)

    with pytest.raises(ValueError, match="conanfile"):
        discover()
    (tmp_path / "conanfile.txt").touch()

    def missing(*args, **kwargs):
        raise FileNotFoundError("conan")

    monkeypatch.setattr(subprocess, "run", missing)
    with pytest.raises(ValueError, match="Cannot run Conan 2"):
        discover()
    monkeypatch.setattr(
        subprocess,
        "run",
        lambda *a, **kw: subprocess.CompletedProcess(a, 1, "", "bad profile"),
    )
    with pytest.raises(ValueError, match="bad profile"):
        discover()
    monkeypatch.setattr(conan, "_run", lambda *a: "Conan version 1.60")
    with pytest.raises(ValueError, match="Conan 2 is required"):
        discover()


def test_unresolved_graph_or_export(recipe, graph, monkeypatch):
    def discover():
        conan.discover(recipe.parent, root_ref=None, args=[], include_all=False)

    def run(_, command, *args):
        if command == "--version":
            return "Conan version 2.35"
        if command == "graph":
            return json.dumps(graph)
        return str(recipe.parent / "not-cached")

    monkeypatch.setattr(conan, "_run", run)
    with pytest.raises(ValueError, match="Missing Conan export"):
        discover()
    root = graph["graph"]["nodes"]["0"]
    root["python_requires"] = None
    graph["graph"]["nodes"]["1"]["ref"] = "lib/1.0"
    with pytest.raises(ValueError, match="revision"):
        discover()
    graph["graph"]["error"] = "version conflict"
    with pytest.raises(ValueError, match="version conflict"):
        discover()
    graph.clear()
    with pytest.raises(ValueError, match="Invalid Conan graph"):
        discover()


def test_ambiguous_helper_depth_fails_closed(recipe):
    recipe.write_text(
        "import os\nclass Root:\n    name = 'app'\n    python_requires = get_refs()\n"
    )
    with pytest.raises(ValueError, match="--all"):
        conan._direct_helpers(recipe, ["foo/1#aa", "bar/2#bb"])
