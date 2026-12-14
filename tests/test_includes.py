import json

from library_skills.includes import Package, PackageTree
from library_skills.scanner import ScanResult


def test_equal_length_paths_and_shared_descendants(tmp_path):
    # z and a reach shared at the same depth. a is reached from the later root.
    links = {
        "first": ["z"],
        "second": ["a"],
        "z": ["shared"],
        "a": ["shared"],
        "shared": ["leaf"],
        "leaf": [],
    }
    scan = ScanResult()
    for name, children in links.items():
        path = tmp_path / name
        path.write_text(json.dumps({"include": children}))
        scan.config_paths[name] = {path}
    tree = PackageTree()
    tree.resolve(scan, {"first", "second"}, "python")
    shared = Package("shared", "python")
    assert tree.parents[shared] == Package("a", "python")
    assert tree.label(shared) == "shared (also included by z)"
    assert tree.roots[Package("leaf", "python")] == {"first", "second"}
    assert not tree.missing
    assert list(tree.rows([], show_missing=True)) == []
