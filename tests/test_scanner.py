import json
from pathlib import Path

import pytest

import library_skills.scanner as scanner
from library_skills.scanner import (
    _read_editable_source_root,
    _scan_editable_skills,
    _split_conan_ref,
    scan_conan_exports,
    scan_node_packages,
    scan_python_distributions,
)


def write_skill(root: Path, name: str, description: str = "Demo skill.") -> Path:
    skill_dir = root / ".agents" / "skills" / name
    skill_dir.mkdir(parents=True)
    skill_md = skill_dir / "SKILL.md"
    skill_md.write_text(
        f"---\nname: {name}\ndescription: {description}\n---\n",
        encoding="utf-8",
    )
    return skill_md


def write_dist_info(
    site_packages: Path,
    dist_name: str,
    *,
    version: str = "1.0.0",
    record_paths: list[str] | None = None,
) -> Path:
    dist_info = site_packages / f"{dist_name.replace('-', '_')}-{version}.dist-info"
    dist_info.mkdir(parents=True)
    dist_info.joinpath("METADATA").write_text(
        f"Metadata-Version: 2.4\nName: {dist_name}\nVersion: {version}\n",
        encoding="utf-8",
    )
    if record_paths is not None:
        dist_info.joinpath("RECORD").write_text(
            "".join(f"{path},,\n" for path in record_paths),
            encoding="utf-8",
        )
    return dist_info


def write_node_package(
    node_modules: Path,
    package_name: str,
    *,
    version: str = "1.0.0",
    skill_name: str = "node-skill",
) -> Path:
    package_root = node_modules / package_name
    skill_md = write_skill(package_root, skill_name)
    package_root.joinpath("package.json").write_text(
        json.dumps({"name": package_name, "version": version}),
        encoding="utf-8",
    )
    return skill_md


def test_scan_python_distributions_discovers_record_based_skills(tmp_path):
    site_packages = tmp_path / "site-packages"
    package_root = site_packages / "demo_pkg"
    skill_md = write_skill(package_root, "demo-skill")
    write_dist_info(
        site_packages,
        "demo-pkg",
        version="1.2.3",
        record_paths=[skill_md.relative_to(site_packages).as_posix()],
    )

    result = scan_python_distributions(site_packages)

    assert result.warnings == []
    assert len(result.skills) == 1
    skill = result.skills[0]
    assert skill.name == "demo-skill"
    assert skill.description == "Demo skill."
    assert skill.package_name == "demo-pkg"
    assert skill.package_version == "1.2.3"
    assert skill.path == skill_md.resolve()
    assert skill.skill_dir == skill_md.parent


def test_scan_python_distributions_parses_folded_skill_description(tmp_path):
    site_packages = tmp_path / "site-packages"
    package_root = site_packages / "demo_pkg"
    skill_md = write_skill(package_root, "demo-skill")
    skill_md.write_text(
        "---\n"
        "name: demo-skill\n"
        "description: >\n"
        "  This is a very long\n"
        "  sentence that should be\n"
        "  parsed as a single line.\n"
        "---\n",
        encoding="utf-8",
    )
    write_dist_info(
        site_packages,
        "demo-pkg",
        record_paths=[skill_md.relative_to(site_packages).as_posix()],
    )

    result = scan_python_distributions(site_packages)

    assert result.warnings == []
    assert len(result.skills) == 1
    assert (
        result.skills[0].description
        == "This is a very long sentence that should be parsed as a single line."
    )


def test_scan_node_packages_discovers_package_skills(tmp_path):
    node_modules = tmp_path / "node_modules"
    skill_md = write_node_package(
        node_modules,
        "@scope/demo-pkg",
        version="2.0.0",
        skill_name="node-skill",
    )

    result = scan_node_packages(node_modules)

    assert result.warnings == []
    assert len(result.skills) == 1
    skill = result.skills[0]
    assert skill.name == "node-skill"
    assert skill.description == "Demo skill."
    assert skill.package_name == "@scope/demo-pkg"
    assert skill.package_version == "2.0.0"
    assert skill.path == skill_md.resolve()
    assert skill.skill_dir == skill_md.parent.resolve()


def test_scan_node_packages_deduplicates_resolved_skill_dirs(tmp_path, monkeypatch):
    node_modules = tmp_path / "node_modules"
    skill_md = write_node_package(
        node_modules,
        "demo-pkg",
        skill_name="node-skill",
    )
    package_root = skill_md.parents[3]
    monkeypatch.setattr(
        scanner,
        "_iter_node_package_roots",
        lambda _node_modules: [package_root, package_root],
    )

    result = scan_node_packages(node_modules)

    assert result.warnings == []
    assert [skill.name for skill in result.skills] == ["node-skill"]


def test_scan_node_packages_warns_for_missing_or_invalid_metadata(tmp_path):
    missing = scan_node_packages(tmp_path / "missing")
    assert missing.skills == []
    assert missing.warnings == [
        f"node_modules directory not found: {tmp_path / 'missing'}"
    ]

    node_modules = tmp_path / "node_modules"
    node_modules.mkdir()
    (node_modules / "README.md").write_text("not a package", encoding="utf-8")
    (node_modules / ".bin").mkdir()
    (node_modules / ".vite-temp").mkdir()
    package_root = node_modules / "bad-pkg"
    write_skill(package_root, "bad-skill")
    array_package = node_modules / "array-pkg"
    array_package.mkdir()
    array_package.joinpath("package.json").write_text("[]", encoding="utf-8")
    nameless_package = node_modules / "nameless-pkg"
    nameless_package.mkdir()
    nameless_package.joinpath("package.json").write_text("{}", encoding="utf-8")

    result = scan_node_packages(node_modules)

    assert result.skills == []
    assert result.warnings == [
        f"Skipping invalid package metadata: {array_package}",
        f"Skipping invalid package metadata: {package_root}",
        f"Skipping invalid package metadata: {nameless_package}",
    ]


def test_scan_node_packages_warns_for_invalid_skill_metadata(tmp_path):
    node_modules = tmp_path / "node_modules"
    skill_md = write_node_package(node_modules, "demo-pkg", skill_name="actual-name")
    skill_md.write_text(
        "---\nname: different-name\ndescription: Demo skill.\n---\n",
        encoding="utf-8",
    )

    result = scan_node_packages(node_modules)

    assert result.skills == []
    assert len(result.warnings) == 1
    assert "must match parent directory name" in result.warnings[0]


def test_scan_python_distributions_warns_for_invalid_skill_metadata(tmp_path):
    site_packages = tmp_path / "site-packages"
    skill_md = write_skill(site_packages / "demo_pkg", "actual-name")
    skill_md.write_text(
        "---\nname: different-name\ndescription: Demo skill.\n---\n",
        encoding="utf-8",
    )
    write_dist_info(
        site_packages,
        "demo-pkg",
        record_paths=[skill_md.relative_to(site_packages).as_posix()],
    )

    result = scan_python_distributions(site_packages)

    assert result.skills == []
    assert len(result.warnings) == 1
    assert "must match parent directory name" in result.warnings[0]


def test_scan_python_distributions_uses_editable_direct_url_fallback(tmp_path):
    site_packages = tmp_path / "site-packages"
    source_root = tmp_path / "source"
    skill_md = write_skill(source_root / "demo_pkg", "editable-skill")
    dist_info = write_dist_info(site_packages, "editable-pkg")
    dist_info.joinpath("direct_url.json").write_text(
        json.dumps(
            {
                "url": source_root.as_uri(),
                "dir_info": {"editable": True},
            }
        ),
        encoding="utf-8",
    )

    result = scan_python_distributions(site_packages)

    assert result.warnings == []
    assert [skill.name for skill in result.skills] == ["editable-skill"]
    assert result.skills[0].path == skill_md.resolve()


def test_scan_python_distributions_does_not_claim_nested_site_packages_skills(
    tmp_path,
):
    source_root = tmp_path / "source"
    site_packages = source_root / ".venv" / "lib" / "python3.12" / "site-packages"
    dependency_skill = write_skill(site_packages / "fastapi", "fastapi")
    # An editable source can point back into its own venv via a symlink.
    agents = source_root / "app" / ".agents"
    (agents / "skills").mkdir(parents=True)
    (agents / "skills" / "fastapi").symlink_to(
        dependency_skill.parent, target_is_directory=True
    )
    editable_dist_info = write_dist_info(site_packages, "aaa-editable-pkg")
    editable_dist_info.joinpath("direct_url.json").write_text(
        json.dumps({"url": source_root.as_uri(), "dir_info": {"editable": True}}),
        encoding="utf-8",
    )
    write_dist_info(
        site_packages,
        "fastapi",
        record_paths=[dependency_skill.relative_to(site_packages).as_posix()],
    )

    result = scan_python_distributions(site_packages)

    assert result.warnings == []
    assert [skill.name for skill in result.skills] == ["fastapi"]
    assert result.skills[0].package_name == "fastapi"


@pytest.mark.parametrize("record_skill", [True, False])
def test_editable_package_includes(tmp_path, record_skill):
    source = tmp_path / "wrapper"
    site = source / ".venv" / "site-packages"
    skill = write_skill(site / "wrapper", "wrapper")
    records = [skill.relative_to(site).as_posix()] if record_skill else []
    dist = write_dist_info(site, "wrapper", record_paths=records)
    (dist / "direct_url.json").write_text(
        json.dumps({"url": source.as_uri(), "dir_info": {"editable": True}})
    )
    member = source / "packages" / "other"
    owned = source / "src" / "wrapper"
    for package in [owned, member, site / "other"]:
        config = package / ".agents" / "library-skills.json"
        config.parent.mkdir(parents=True)
        config.write_text(json.dumps({"include": [package.name]}))
    # A config linked from the checkout can belong to an installed dependency.
    (source / ".agents").mkdir()
    (source / ".agents" / "library-skills.json").symlink_to(
        site / "other" / ".agents" / "library-skills.json"
    )
    (member / "pyproject.toml").touch()
    write_skill(member, "member-skill")

    result = scan_python_distributions(site)

    assert "member-skill" not in [skill.name for skill in result.skills]
    assert result.warnings == []
    assert result.config_paths["wrapper"] == {owned / ".agents" / "library-skills.json"}


@pytest.mark.parametrize(
    ("content", "expected", "message"),
    [
        ("{}", set(), None),
        ('{"include":[]}', set(), None),
        ('{"future-key":1}', set(), None),
        ('{"include":[" demo ", "demo"], "future-key":1}', {"demo"}, None),
        ("{", set(), "could not read config"),
        ("[]", set(), "expected a JSON object"),
        ('{"include":"demo"}', set(), "list of package names"),
        ('{"include":["demo", 1]}', set(), "list of package names"),
        ('{"include":[" "]}', set(), "list of package names"),
    ],
)
def test_package_config_validation(tmp_path, content, expected, message):
    config = tmp_path / "library-skills.json"
    config.write_text(content)
    warnings = []

    assert scanner._read_package_includes(config, warnings) == expected
    if message:
        (warning,) = warnings
        assert str(config) in warning
        assert message in warning
    else:
        assert warnings == []


def test_scan_python_distributions_warns_when_site_packages_is_missing(tmp_path):
    result = scan_python_distributions(tmp_path / "missing")

    assert result.skills == []
    assert result.warnings == [
        f"Site-packages directory not found: {tmp_path / 'missing'}"
    ]


def test_scan_python_distributions_warns_for_invalid_distribution_metadata(tmp_path):
    site_packages = tmp_path / "site-packages"
    (site_packages / "invalid-1.0.0.dist-info").mkdir(parents=True)

    result = scan_python_distributions(site_packages)

    assert result.skills == []
    assert len(result.warnings) == 1
    assert "Skipping invalid distribution metadata" in result.warnings[0]


def test_scan_python_distributions_skips_dist_info_files(tmp_path):
    site_packages = tmp_path / "site-packages"
    site_packages.mkdir()
    (site_packages / "not-a-directory.dist-info").write_text("", encoding="utf-8")

    result = scan_python_distributions(site_packages)

    assert result.skills == []
    assert result.warnings == []


def test_scan_python_distributions_warns_for_metadata_without_name(tmp_path):
    site_packages = tmp_path / "site-packages"
    dist_info = site_packages / "demo-1.0.0.dist-info"
    dist_info.mkdir(parents=True)
    dist_info.joinpath("METADATA").write_text(
        "Metadata-Version: 2.4\nVersion: 1.0.0\n",
        encoding="utf-8",
    )

    result = scan_python_distributions(site_packages)

    assert result.skills == []
    assert len(result.warnings) == 1
    assert "Skipping invalid distribution metadata" in result.warnings[0]


def test_scan_python_distributions_ignores_empty_non_skill_and_duplicate_records(
    tmp_path,
):
    site_packages = tmp_path / "site-packages"
    skill_md = write_skill(site_packages / "demo_pkg", "demo-skill")
    dist_info = write_dist_info(site_packages, "demo-pkg")
    record_path = skill_md.relative_to(site_packages).as_posix()
    dist_info.joinpath("RECORD").write_text(
        f"\nnot/a/skill.txt,,\n{record_path},,\n{record_path},,\n",
        encoding="utf-8",
    )

    result = scan_python_distributions(site_packages)

    assert result.warnings == []
    assert [skill.name for skill in result.skills] == ["demo-skill"]


@pytest.mark.parametrize(
    ("skill_text", "expected_warning"),
    [
        ("name: no-frontmatter\n", "missing YAML frontmatter"),
        ("---\nname: unterminated\n", "unterminated YAML frontmatter"),
        ("---\ndescription: Missing name.\n---\n", "missing required 'name' field"),
        (
            "---\nname: Invalid_Name\ndescription: Invalid name.\n---\n",
            "invalid 'name' field",
        ),
        ("---\nname: demo-skill\n---\n", "missing required 'description' field"),
        (
            "---\nthis line has no separator\n"
            "name: demo-skill\ndescription: Demo skill.\n---\n",
            "invalid YAML frontmatter",
        ),
        ("---\n---\n", "missing required 'name' field"),
        ("---\n[]\n---\n", "YAML frontmatter must be a mapping"),
        (
            f"---\nname: demo-skill\ndescription: {'x' * 1025}\n---\n",
            "'description' field must be at most 1024 characters",
        ),
    ],
)
def test_scan_python_distributions_warns_for_invalid_skill_files(
    tmp_path,
    skill_text,
    expected_warning,
):
    site_packages = tmp_path / "site-packages"
    skill_md = write_skill(site_packages / "demo_pkg", "demo-skill")
    skill_md.write_text(skill_text, encoding="utf-8")
    write_dist_info(
        site_packages,
        "demo-pkg",
        record_paths=[skill_md.relative_to(site_packages).as_posix()],
    )

    result = scan_python_distributions(site_packages)

    assert result.skills == []
    assert len(result.warnings) == 1
    assert expected_warning in result.warnings[0]


def test_scan_python_distributions_warns_when_skill_file_is_not_utf8(tmp_path):
    site_packages = tmp_path / "site-packages"
    skill_md = write_skill(site_packages / "demo_pkg", "demo-skill")
    skill_md.write_bytes(b"\xff")
    write_dist_info(
        site_packages,
        "demo-pkg",
        record_paths=[skill_md.relative_to(site_packages).as_posix()],
    )

    result = scan_python_distributions(site_packages)

    assert result.skills == []
    assert len(result.warnings) == 1
    assert "could not read SKILL.md" in result.warnings[0]


@pytest.mark.parametrize(
    "payload",
    [
        [],
        {"dir_info": {"editable": False}, "url": "file:///tmp/demo"},
        {"dir_info": {"editable": True}, "url": 1},
        {"dir_info": {"editable": True}, "url": "https://example.com/demo"},
        {"dir_info": {"editable": True}, "url": "file:///path/that/does/not/exist"},
    ],
)
def test_read_editable_source_root_rejects_invalid_direct_url_payloads(
    tmp_path,
    payload,
):
    dist_info = tmp_path / "demo-1.0.0.dist-info"
    dist_info.mkdir()
    dist_info.joinpath("direct_url.json").write_text(
        json.dumps(payload),
        encoding="utf-8",
    )

    assert _read_editable_source_root(dist_info) is None


def test_scan_editable_direct_url_skips_symlinked_skills_outside_source_root(
    tmp_path,
):
    site_packages = tmp_path / "site-packages"
    source_root = tmp_path / "source"
    outside_root = tmp_path / "outside"
    skill_link_dir = source_root / "demo_pkg" / ".agents" / "skills" / "linked-skill"
    skill_link_dir.mkdir(parents=True)
    outside_skill_md = write_skill(outside_root / "demo_pkg", "linked-skill")
    (skill_link_dir / "SKILL.md").symlink_to(outside_skill_md)
    dist_info = write_dist_info(site_packages, "editable-pkg")
    dist_info.joinpath("direct_url.json").write_text(
        json.dumps({"url": source_root.as_uri(), "dir_info": {"editable": True}}),
        encoding="utf-8",
    )

    result = scan_python_distributions(site_packages)

    assert result.skills == []
    assert result.warnings == []


def test_scan_editable_skills_skips_seen_skill_dirs(tmp_path):
    source_root = tmp_path / "source"
    skill_md = write_skill(source_root / "demo_pkg", "editable-skill")

    result = _scan_editable_skills(
        source_root=source_root,
        agents_dirs=[skill_md.parents[2]],
        site_packages=tmp_path / "site-packages",
        package_name="editable-pkg",
        package_version="1.0.0",
        seen_skill_dirs={skill_md.parent},
    )

    assert result.skills == []
    assert result.warnings == []


def test_scan_editable_direct_url_reports_invalid_skill_warning(tmp_path):
    site_packages = tmp_path / "site-packages"
    source_root = tmp_path / "source"
    skill_md = write_skill(source_root / "demo_pkg", "editable-skill")
    skill_md.write_text(
        "---\nname: different-name\ndescription: Demo skill.\n---\n",
        encoding="utf-8",
    )
    dist_info = write_dist_info(site_packages, "editable-pkg")
    dist_info.joinpath("direct_url.json").write_text(
        json.dumps({"url": source_root.as_uri(), "dir_info": {"editable": True}}),
        encoding="utf-8",
    )

    result = scan_python_distributions(site_packages)

    assert result.skills == []
    assert len(result.warnings) == 1
    assert "must match parent directory name" in result.warnings[0]


def test_split_conan_ref_strips_revision_and_user_channel() -> None:
    assert _split_conan_ref("demo/1.0#abc") == ("demo", "1.0")
    assert _split_conan_ref("demo/1.0@user/channel") == ("demo", "1.0")
    assert _split_conan_ref("demo/1.0@user/channel#abc") == ("demo", "1.0")


def test_scan_conan_exports_skips_dirs_without_skills(tmp_path: Path) -> None:
    export = tmp_path / "no_skills"
    export.mkdir()
    result = scan_conan_exports([("demo/1.0", export)])
    assert result.skills == []
    assert result.warnings == []


def test_scan_conan_exports_warns_on_invalid_skill(tmp_path: Path) -> None:
    export = tmp_path / "export"
    skill_dir = export / ".agents" / "skills" / "broken"
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text("no frontmatter here\n", encoding="utf-8")

    result = scan_conan_exports([("demo/1.0", export)])

    assert result.skills == []
    assert len(result.warnings) == 1
    assert "SKILL.md" in result.warnings[0]
