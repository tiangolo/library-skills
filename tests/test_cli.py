import importlib
import json
import os
import re
import shutil
import sys
import types
from pathlib import Path
from unittest.mock import patch

from rich.console import Console
from rich.text import Text
from rich_toolkit.menu import Menu
from typer.testing import CliRunner

import library_skills.cli as cli
import library_skills.ui as ui
from library_skills.cli import app
from library_skills.includes import PackageTree
from library_skills.installer import (
    TOOL_SKILL_MARKER,
    TOOL_SKILL_NAME,
    get_tool_skill_template,
)

runner = CliRunner()


class FakeToolkit:
    def __init__(self, value):
        self.value = value

    def ask(self, *args, **kwargs):
        return self.value


def write_project(tmp_path: Path, dependencies: list[str]) -> Path:
    project = tmp_path / "project"
    site_packages = project / ".venv" / "lib" / "python3.12" / "site-packages"
    site_packages.mkdir(parents=True)
    (project / ".venv" / "pyvenv.cfg").write_text(
        "home = /usr/bin\n",
        encoding="utf-8",
    )
    quoted_deps = ", ".join(f'"{dependency}"' for dependency in dependencies)
    (project / "pyproject.toml").write_text(
        f"""
[project]
name = "demo"
version = "0.1.0"
dependencies = [{quoted_deps}]
""",
        encoding="utf-8",
    )
    return project


def write_workspace(tmp_path: Path) -> Path:
    project = tmp_path / "workspace"
    site_packages = project / ".venv" / "lib" / "python3.12" / "site-packages"
    site_packages.mkdir(parents=True)
    (project / ".venv" / "pyvenv.cfg").write_text(
        "home = /usr/bin\n",
        encoding="utf-8",
    )
    (project / "pyproject.toml").write_text(
        """
[project]
name = "workspace-root"
version = "0.1.0"
dependencies = ["root-pkg>=1"]

[tool.uv.workspace]
members = ["packages/*"]
""",
        encoding="utf-8",
    )
    api = project / "packages" / "api"
    worker = project / "packages" / "worker"
    api.mkdir(parents=True)
    worker.mkdir(parents=True)
    (api / "pyproject.toml").write_text(
        """
[project]
name = "api"
version = "0.1.0"
dependencies = ["api-pkg>=1", "workspace-lib"]

[tool.uv.sources]
workspace-lib = { workspace = true }
""",
        encoding="utf-8",
    )
    (worker / "pyproject.toml").write_text(
        """
[project]
name = "worker"
version = "0.1.0"
dependencies = ["worker-pkg>=1"]
""",
        encoding="utf-8",
    )
    return project


def write_node_workspace(tmp_path: Path) -> Path:
    project = tmp_path / "node-workspace"
    (project / "node_modules").mkdir(parents=True)
    (project / "package.json").write_text(
        json.dumps(
            {
                "name": "workspace-root",
                "workspaces": ["packages/*"],
                "dependencies": {"root-pkg": "^1.0.0"},
            }
        ),
        encoding="utf-8",
    )
    api = project / "packages" / "api"
    worker = project / "packages" / "worker"
    api.mkdir(parents=True)
    worker.mkdir(parents=True)
    (api / "package.json").write_text(
        json.dumps(
            {
                "name": "api",
                "dependencies": {"api-pkg": "^1.0.0"},
                "devDependencies": {"workspace-lib": "workspace:*"},
            }
        ),
        encoding="utf-8",
    )
    (worker / "package.json").write_text(
        json.dumps(
            {
                "name": "worker",
                "optionalDependencies": {"worker-pkg": "^1.0.0"},
            }
        ),
        encoding="utf-8",
    )
    return project


def add_node_workspace_files(project: Path) -> None:
    (project / "node_modules").mkdir(parents=True, exist_ok=True)
    (project / "package.json").write_text(
        json.dumps(
            {
                "name": "workspace-root",
                "workspaces": ["packages/*"],
                "dependencies": {"root-node-pkg": "^1.0.0"},
            }
        ),
        encoding="utf-8",
    )
    api = project / "packages" / "api"
    worker = project / "packages" / "worker"
    (api / "package.json").write_text(
        json.dumps(
            {
                "name": "api",
                "dependencies": {"api-node-pkg": "^1.0.0"},
            }
        ),
        encoding="utf-8",
    )
    (worker / "package.json").write_text(
        json.dumps(
            {
                "name": "worker",
                "dependencies": {"worker-node-pkg": "^1.0.0"},
            }
        ),
        encoding="utf-8",
    )


def write_distribution(
    site_packages: Path,
    dist_name: str,
    *,
    skill_names: list[str],
    include: list[str] | None = None,
    package_dir: str | None = None,
) -> list[Path]:
    package_dir = package_dir or dist_name.replace("-", "_")
    agents = site_packages / package_dir / ".agents"
    skill_dirs = []
    files = []
    for name in skill_names:
        skill_dir = agents / "skills" / name
        skill_dir.mkdir(parents=True)
        skill_md = skill_dir / "SKILL.md"
        skill_md.write_text(
            f"---\nname: {name}\ndescription: Demo skill.\n---\n", encoding="utf-8"
        )
        skill_dirs.append(skill_dir)
        files.append(skill_md)
    if include is not None:
        agents.mkdir(parents=True, exist_ok=True)
        config = agents / "library-skills.json"
        config.write_text(json.dumps({"include": include}), encoding="utf-8")
        files.append(config)

    dist_info = site_packages / f"{package_dir}-1.0.0.dist-info"
    dist_info.mkdir(parents=True, exist_ok=True)
    (dist_info / "METADATA").write_text(
        f"Metadata-Version: 2.4\nName: {dist_name}\nVersion: 1.0.0\n",
        encoding="utf-8",
    )
    (dist_info / "RECORD").write_text(
        "".join(f"{path.relative_to(site_packages).as_posix()},,\n" for path in files),
        encoding="utf-8",
    )
    return skill_dirs


def write_distribution_skill(
    site_packages: Path,
    *,
    dist_name: str,
    package_dir: str,
    skill_name: str,
) -> Path:
    (skill_dir,) = write_distribution(
        site_packages, dist_name, package_dir=package_dir, skill_names=[skill_name]
    )
    return skill_dir


def write_node_package_skill(
    project: Path,
    *,
    package_name: str,
    skill_name: str,
) -> Path:
    package_root = project / "node_modules" / package_name
    return write_node_package_skill_at(
        package_root,
        package_name=package_name,
        skill_name=skill_name,
    )


def write_node_package_skill_at(
    package_root: Path,
    *,
    package_name: str,
    skill_name: str,
    version: str = "2.0.0",
) -> Path:
    skill_dir = package_root / ".agents" / "skills" / skill_name
    skill_dir.mkdir(parents=True)
    skill_dir.joinpath("SKILL.md").write_text(
        f"---\nname: {skill_name}\ndescription: Node skill.\n---\n",
        encoding="utf-8",
    )
    package_root.joinpath("package.json").write_text(
        json.dumps({"name": package_name, "version": version}),
        encoding="utf-8",
    )
    return skill_dir


def make_cli_skill(tmp_path: Path, name: str = "demo-skill") -> cli.Skill:
    skill_dir = tmp_path / "source" / ".agents" / "skills" / name
    skill_dir.mkdir(parents=True)
    skill_md = skill_dir / "SKILL.md"
    skill_md.write_text(
        f"---\nname: {name}\ndescription: Demo skill.\n---\n",
        encoding="utf-8",
    )
    return cli.Skill(
        name=name,
        description="Demo skill.",
        path=skill_md,
        package_name="demo-pkg",
        package_version="1.0.0",
        skill_dir=skill_dir,
    )


def test_scan_filters_to_top_level_dependencies_by_default(tmp_path, monkeypatch):
    project = write_project(tmp_path, dependencies=["top-pkg>=1"])
    site_packages = project / ".venv" / "lib" / "python3.12" / "site-packages"
    write_distribution_skill(
        site_packages,
        dist_name="top-pkg",
        package_dir="top_pkg",
        skill_name="top-skill",
    )
    write_distribution_skill(
        site_packages,
        dist_name="transitive-pkg",
        package_dir="transitive_pkg",
        skill_name="transitive-skill",
    )
    monkeypatch.chdir(project)

    result = runner.invoke(app, ["scan"])
    all_result = runner.invoke(app, ["scan", "--all"])

    assert result.exit_code == 0
    assert "Target Python environment" in result.output
    assert ".venv" in result.output
    assert "Site-packages" in result.output
    assert "top-skill" in result.output
    assert "transitive-skill" not in result.output
    assert all_result.exit_code == 0
    assert "top-skill" in all_result.output
    assert "transitive-skill" in all_result.output


def test_recursive_package_includes(tmp_path, monkeypatch):
    project = write_project(tmp_path, dependencies=["pydantic-ai", "team-tools"])
    site = project / ".venv" / "lib" / "python3.12" / "site-packages"
    write_distribution(
        site,
        "pydantic-ai",
        skill_names=[],
        include=["Pydantic.AI_Slim", "pydantic-ai-slim"],
    )
    skill_dirs = write_distribution(
        site,
        "pydantic-ai-slim",
        skill_names=["build-agent", "test-agent"],
        include=["evals", "trace"],
    )
    write_distribution(
        site, "evals", skill_names=["evals-skill"], include=["pydantic-ai", "optional"]
    )
    write_distribution(
        site, "team-tools", skill_names=[], include=["trace", "optional"]
    )
    write_distribution(site, "trace", skill_names=["trace-skill"])
    write_distribution(site, "unrelated", skill_names=["unrelated-skill"])

    write_node_package_skill(project, package_name="trace", skill_name="node-skill")
    monkeypatch.chdir(project)
    for command in ["scan", "list"]:
        result = runner.invoke(app, [command, "--json"])
        assert result.exit_code == 0
        payload = json.loads(result.output)
        assert payload["warnings"] == []
        assert payload["missing_includes"] == [
            {
                "package": "optional",
                "ecosystem": "python",
                "included_by": ["evals", "team-tools"],
            }
        ]
        assert [(s["name"], s["roots"]) for s in payload["skills"]] == [
            ("evals-skill", ["pydantic-ai"]),
            ("build-agent", ["pydantic-ai"]),
            ("test-agent", ["pydantic-ai"]),
            ("trace-skill", ["pydantic-ai", "team-tools"]),
        ]
        for item in payload["skills"]:
            assert (Path(item["path"]) / "SKILL.md").is_file()
        text_result = runner.invoke(app, [command])
        assert text_result.exit_code == 0
        assert "    evals" in text_result.output
        assert "  trace (also included by pydantic-ai-slim)" in text_result.output
        assert (
            "  optional (not installed) (also included by evals)" in text_result.output
        )

    all_items = json.loads(runner.invoke(app, ["scan", "--all", "--json"]).output)[
        "skills"
    ]
    assert {s["name"] for s in all_items if not s["roots"]} == {
        "unrelated-skill",
        "node-skill",
    }

    def choose(menu):
        # Exercise the actual menu renderer and keyboard handlers without a terminal.
        def render():
            return menu.style._build_menu_options(menu, Text("\n")).plain

        menu._max_visible = 50
        lines = render().splitlines()
        assert lines[0] == "pydantic-ai (included by evals)"
        assert lines[1] == "  pydantic-ai-slim"
        assert "    evals" in lines
        assert any(
            line.startswith("      ") and line.endswith("evals-skill") for line in lines
        )
        assert "optional" not in render()
        menu.handle_key(" ")
        menu.handle_key(menu.DOWN_KEY)
        menu.handle_key(" ")
        assert len(menu.checked) == 2
        for char in "trace":
            menu.handle_key(char)
        assert "team-tools" in render()
        assert "build-agent" not in render()
        menu.handle_key("z")
        assert "No results found" in render()
        return [menu._options[i]["value"] for i in sorted(menu.checked)]

    monkeypatch.setattr(Menu, "ask", choose)
    monkeypatch.setattr(
        cli,
        "_select_targets_interactive",
        lambda project_root, default_targets: default_targets,
    )
    result = runner.invoke(app, ["--no-tool-skill"])
    assert result.exit_code == 0, result.exception
    installed = project / ".agents" / "skills"
    assert sorted(p.resolve() for p in installed.iterdir()) == sorted(skill_dirs)
    names = [s["name"] for s in payload["skills"] if "team-tools" in s["roots"]]
    result = runner.invoke(
        app, ["install", "--yes", *[arg for name in names for arg in ("--skill", name)]]
    )
    assert result.exit_code == 0
    assert (installed / "trace-skill").is_symlink()


def test_invalid_include_config_keeps_own_skill_discoverable(tmp_path, monkeypatch):
    project = write_project(tmp_path, dependencies=["wrapper"])
    site = project / ".venv" / "lib" / "python3.12" / "site-packages"
    write_distribution(site, "wrapper", skill_names=["own-skill"], include=[])
    config = site / "wrapper" / ".agents" / "library-skills.json"
    config.write_text("{", encoding="utf-8")
    monkeypatch.chdir(project)

    result = runner.invoke(app, ["scan", "--json"])

    assert result.exit_code == 0
    payload = json.loads(result.output)
    assert [skill["name"] for skill in payload["skills"]] == ["own-skill"]
    (warning,) = payload["warnings"]
    assert warning.startswith(f"{config}: could not read config")


def test_node_package_includes_in_python_cli(tmp_path, monkeypatch):
    project = write_project(tmp_path, dependencies=[])
    project.joinpath("package.json").write_text(
        json.dumps({"dependencies": {"@demo/wrapper": "1"}})
    )
    wrapper = project / "node_modules" / "@demo" / "wrapper"
    (wrapper / ".agents").mkdir(parents=True)
    (wrapper / "package.json").write_text(
        json.dumps({"name": "@demo/wrapper", "dependencies": {"@demo/slim.pkg": "1"}})
    )
    (wrapper / ".agents" / "library-skills.json").write_text(
        json.dumps({"include": ["@demo/slim.pkg"]})
    )
    write_node_package_skill_at(
        wrapper / "node_modules" / "@demo" / "slim.pkg",
        package_name="@demo/slim.pkg",
        skill_name="private",
        version="1.0.0",
    )
    write_node_package_skill(project, package_name="@demo/slim-pkg", skill_name="other")
    monkeypatch.chdir(project)

    result = runner.invoke(app, ["scan", "--json"])
    assert result.exit_code == 0
    payload = json.loads(result.output)
    assert payload["skills"] == []
    assert payload["missing_includes"] == [
        {
            "ecosystem": "npm",
            "package": "@demo/slim.pkg",
            "included_by": ["@demo/wrapper"],
        }
    ]

    public_skill = write_node_package_skill(
        project, package_name="@demo/slim.pkg", skill_name="included"
    )
    result = runner.invoke(app, ["scan", "--json"])
    assert result.exit_code == 0
    payload = json.loads(result.output)
    assert payload["missing_includes"] == []
    (skill,) = payload["skills"]
    assert skill["name"] == "included"
    assert skill["version"] == "2.0.0"
    assert Path(skill["path"]) == public_skill


def test_npm_aliases_use_the_top_level_install_name(tmp_path, monkeypatch):
    modules = tmp_path / "node_modules"
    alias = "@old/yaml"
    (tmp_path / "package.json").write_text(
        json.dumps({"dependencies": {"wrapper": "*", alias: "npm:yaml@1"}})
    )
    wrapper = modules / "wrapper"
    (wrapper / ".agents").mkdir(parents=True)
    (wrapper / "package.json").write_text('{"name": "wrapper"}')
    (wrapper / ".agents/library-skills.json").write_text(
        json.dumps({"include": [alias, "yaml"]})
    )
    write_node_package_skill_at(
        modules / alias, package_name="yaml", version="1", skill_name="yaml-v1"
    )
    monkeypatch.chdir(tmp_path)

    def scan():
        result = runner.invoke(app, ["scan", "--json"])
        assert result.exit_code == 0
        data = json.loads(result.output)
        return {
            s["name"]: (s["package"], s["version"], s["roots"]) for s in data["skills"]
        }, data["missing_includes"]

    old = {"yaml-v1": (alias, "1", [alias, "wrapper"])}
    assert scan() == (
        old,
        [{"ecosystem": "npm", "package": "yaml", "included_by": ["wrapper"]}],
    )

    write_node_package_skill_at(
        modules / "yaml", package_name="yaml", version="2", skill_name="yaml-v2"
    )
    assert scan() == ({**old, "yaml-v2": ("yaml", "2", ["wrapper"])}, [])


def test_linked_npm_names_share_one_skill(tmp_path, monkeypatch):
    modules = tmp_path / "node_modules"
    (tmp_path / "package.json").write_text(
        '{"dependencies":{"yaml":"*", "wrapper":"*"}}'
    )
    write_node_package_skill_at(
        modules / "yaml", package_name="yaml", skill_name="shared"
    )
    (modules / "legacy-yaml").symlink_to(modules / "yaml", target_is_directory=True)
    wrapper = modules / "wrapper"
    (wrapper / ".agents").mkdir(parents=True)
    (wrapper / "package.json").write_text('{"name":"wrapper"}')
    (wrapper / ".agents/library-skills.json").write_text('{"include":["legacy-yaml"]}')
    monkeypatch.chdir(tmp_path)

    result = runner.invoke(app, ["scan", "--json"])
    assert result.exit_code == 0
    (skill,) = json.loads(result.output)["skills"]
    assert skill["package"] == "yaml"
    assert skill["roots"] == ["wrapper", "yaml"]


def test_workspace_member_scan_uses_workspace_venv_and_member_deps(
    tmp_path,
    monkeypatch,
):
    project = write_workspace(tmp_path)
    api = project / "packages" / "api"
    member_venv = api / ".venv"
    member_venv.mkdir()
    site_packages = project / ".venv" / "lib" / "python3.12" / "site-packages"
    api_skill = write_distribution_skill(
        site_packages,
        dist_name="api-pkg",
        package_dir="api_pkg",
        skill_name="api-skill",
    )
    write_distribution_skill(
        site_packages,
        dist_name="workspace-lib",
        package_dir="workspace_lib",
        skill_name="workspace-lib-skill",
    )
    write_distribution_skill(
        site_packages,
        dist_name="root-pkg",
        package_dir="root_pkg",
        skill_name="root-skill",
    )
    write_distribution_skill(
        site_packages,
        dist_name="worker-pkg",
        package_dir="worker_pkg",
        skill_name="worker-skill",
    )
    write_distribution_skill(
        site_packages,
        dist_name="transitive-pkg",
        package_dir="transitive_pkg",
        skill_name="transitive-skill",
    )
    (api / "src").mkdir()
    monkeypatch.chdir(api / "src")

    result = runner.invoke(app, ["scan", "--json"])
    install_result = runner.invoke(
        app, ["install", "--skill", "api-skill", "--yes", "--claude"]
    )

    payload = json.loads(result.output)
    assert result.exit_code == 0
    assert payload["project_root"] == str(project)
    assert payload["workspace_root"] == str(project)
    assert payload["workspace_member"] == str(api.resolve())
    assert payload["dependency_files"] == [str(api.resolve() / "pyproject.toml")]
    assert payload["target_environment"] == str(project / ".venv")
    assert "Ignoring member-local .venv" in "\n".join(payload["warnings"])
    assert [skill["name"] for skill in payload["skills"]] == [
        "api-skill",
        "workspace-lib-skill",
    ]
    assert install_result.exit_code == 0
    installed = project / ".agents" / "skills" / "api-skill"
    claude_installed = project / ".claude" / "skills" / "api-skill"
    assert installed.is_symlink()
    assert installed.resolve() == api_skill.resolve()
    assert claude_installed.is_symlink()
    assert claude_installed.resolve() == api_skill.resolve()
    assert not (api / ".agents" / "skills" / "api-skill").exists()


def test_combined_uv_and_node_workspace_member_scan_uses_both_member_deps(
    tmp_path,
    monkeypatch,
):
    project = write_workspace(tmp_path)
    add_node_workspace_files(project)
    api = project / "packages" / "api"
    site_packages = project / ".venv" / "lib" / "python3.12" / "site-packages"
    write_distribution_skill(
        site_packages,
        dist_name="api-pkg",
        package_dir="api_pkg",
        skill_name="api-skill",
    )
    write_distribution_skill(
        site_packages,
        dist_name="root-pkg",
        package_dir="root_pkg",
        skill_name="root-skill",
    )
    write_node_package_skill(
        project,
        package_name="api-node-pkg",
        skill_name="api-node-skill",
    )
    write_node_package_skill(
        project,
        package_name="root-node-pkg",
        skill_name="root-node-skill",
    )
    (api / "src").mkdir()
    monkeypatch.chdir(api / "src")

    result = runner.invoke(app, ["scan", "--json"])

    payload = json.loads(result.output)
    assert result.exit_code == 0
    assert payload["workspace_root"] == str(project)
    assert payload["workspace_member"] == str(api.resolve())
    assert payload["dependency_files"] == [
        str(api.resolve() / "pyproject.toml"),
        str(api.resolve() / "package.json"),
    ]
    assert [skill["name"] for skill in payload["skills"]] == [
        "api-skill",
        "api-node-skill",
    ]


def test_workspace_root_scan_uses_root_and_all_member_deps(tmp_path, monkeypatch):
    project = write_workspace(tmp_path)
    site_packages = project / ".venv" / "lib" / "python3.12" / "site-packages"
    for dist_name, package_dir, skill_name in [
        ("api-pkg", "api_pkg", "api-skill"),
        ("workspace-lib", "workspace_lib", "workspace-lib-skill"),
        ("root-pkg", "root_pkg", "root-skill"),
        ("worker-pkg", "worker_pkg", "worker-skill"),
        ("transitive-pkg", "transitive_pkg", "transitive-skill"),
    ]:
        write_distribution_skill(
            site_packages,
            dist_name=dist_name,
            package_dir=package_dir,
            skill_name=skill_name,
        )
    monkeypatch.chdir(project)

    result = runner.invoke(app, ["scan", "--json"])
    all_result = runner.invoke(app, ["scan", "--json", "--all"])

    payload = json.loads(result.output)
    all_payload = json.loads(all_result.output)
    assert result.exit_code == 0
    assert payload["workspace_member"] == ""
    assert payload["dependency_files"] == [
        str(project / "pyproject.toml"),
        str((project / "packages" / "api").resolve() / "pyproject.toml"),
        str((project / "packages" / "worker").resolve() / "pyproject.toml"),
    ]
    assert [skill["name"] for skill in payload["skills"]] == [
        "api-skill",
        "root-skill",
        "worker-skill",
        "workspace-lib-skill",
    ]
    assert "transitive-skill" not in [skill["name"] for skill in payload["skills"]]
    assert "transitive-skill" in [skill["name"] for skill in all_payload["skills"]]


def test_combined_uv_and_node_workspace_root_scan_uses_all_deps(
    tmp_path,
    monkeypatch,
):
    project = write_workspace(tmp_path)
    add_node_workspace_files(project)
    site_packages = project / ".venv" / "lib" / "python3.12" / "site-packages"
    write_distribution_skill(
        site_packages,
        dist_name="api-pkg",
        package_dir="api_pkg",
        skill_name="api-skill",
    )
    write_distribution_skill(
        site_packages,
        dist_name="root-pkg",
        package_dir="root_pkg",
        skill_name="root-skill",
    )
    write_distribution_skill(
        site_packages,
        dist_name="worker-pkg",
        package_dir="worker_pkg",
        skill_name="worker-skill",
    )
    for package_name, skill_name in [
        ("api-node-pkg", "api-node-skill"),
        ("root-node-pkg", "root-node-skill"),
        ("worker-node-pkg", "worker-node-skill"),
    ]:
        write_node_package_skill(
            project, package_name=package_name, skill_name=skill_name
        )
    monkeypatch.chdir(project)

    result = runner.invoke(app, ["scan", "--json"])

    payload = json.loads(result.output)
    assert result.exit_code == 0
    assert payload["workspace_member"] == ""
    assert payload["dependency_files"] == [
        str(project / "pyproject.toml"),
        str((project / "packages" / "api").resolve() / "pyproject.toml"),
        str((project / "packages" / "worker").resolve() / "pyproject.toml"),
        str(project / "package.json"),
        str((project / "packages" / "api").resolve() / "package.json"),
        str((project / "packages" / "worker").resolve() / "package.json"),
    ]
    assert [skill["name"] for skill in payload["skills"]] == [
        "api-skill",
        "root-skill",
        "worker-skill",
        "api-node-skill",
        "root-node-skill",
        "worker-node-skill",
    ]


def test_workspace_non_member_subdir_uses_root_and_all_member_deps(
    tmp_path,
    monkeypatch,
):
    project = write_workspace(tmp_path)
    docs = project / "docs"
    docs.mkdir()
    site_packages = project / ".venv" / "lib" / "python3.12" / "site-packages"
    for dist_name, package_dir, skill_name in [
        ("api-pkg", "api_pkg", "api-skill"),
        ("root-pkg", "root_pkg", "root-skill"),
        ("worker-pkg", "worker_pkg", "worker-skill"),
    ]:
        write_distribution_skill(
            site_packages,
            dist_name=dist_name,
            package_dir=package_dir,
            skill_name=skill_name,
        )
    monkeypatch.chdir(docs)

    result = runner.invoke(app, ["scan", "--json"])

    payload = json.loads(result.output)
    assert result.exit_code == 0
    assert payload["workspace_member"] == ""
    assert [skill["name"] for skill in payload["skills"]] == [
        "api-skill",
        "root-skill",
        "worker-skill",
    ]


def test_workspace_scan_prints_workspace_context(tmp_path, monkeypatch):
    project = write_workspace(tmp_path)
    api = project / "packages" / "api"
    site_packages = project / ".venv" / "lib" / "python3.12" / "site-packages"
    write_distribution_skill(
        site_packages,
        dist_name="api-pkg",
        package_dir="api_pkg",
        skill_name="api-skill",
    )
    monkeypatch.chdir(api)

    with patch.object(cli, "console", Console(width=1000)):
        result = runner.invoke(app, ["scan"])

    assert result.exit_code == 0
    assert "Workspace root" in result.output
    assert str(project) in result.output
    assert "Workspace member" in result.output
    assert str(api.resolve()) in result.output


def test_node_workspace_scan_prints_workspace_context(tmp_path, monkeypatch):
    project = write_node_workspace(tmp_path)
    api = project / "packages" / "api"
    write_node_package_skill(project, package_name="api-pkg", skill_name="api-skill")
    monkeypatch.chdir(api)

    with patch.object(cli, "console", Console(width=1000)):
        result = runner.invoke(app, ["scan"])

    assert result.exit_code == 0
    assert "Workspace root" in result.output
    assert str(project) in result.output
    assert "Workspace member" in result.output
    assert str(api.resolve()) in result.output


def test_node_workspace_member_scan_uses_member_deps_and_root_node_modules(
    tmp_path,
    monkeypatch,
):
    project = write_node_workspace(tmp_path)
    api = project / "packages" / "api"
    for package_name, skill_name in [
        ("api-pkg", "api-skill"),
        ("workspace-lib", "workspace-lib-skill"),
        ("root-pkg", "root-skill"),
        ("worker-pkg", "worker-skill"),
        ("transitive-node-pkg", "transitive-node-skill"),
    ]:
        write_node_package_skill(
            project, package_name=package_name, skill_name=skill_name
        )
    (api / "src").mkdir()
    monkeypatch.chdir(api / "src")

    result = runner.invoke(app, ["scan", "--json"])

    payload = json.loads(result.output)
    assert result.exit_code == 0
    assert payload["project_root"] == str(project)
    assert payload["workspace_root"] == str(project)
    assert payload["workspace_member"] == str(api.resolve())
    assert payload["dependency_files"] == [str(api.resolve() / "package.json")]
    assert payload["node_modules"] == str(project / "node_modules")
    assert [skill["name"] for skill in payload["skills"]] == [
        "api-skill",
        "workspace-lib-skill",
    ]


def test_node_workspace_root_scan_uses_root_and_all_member_deps(tmp_path, monkeypatch):
    project = write_node_workspace(tmp_path)
    for package_name, skill_name in [
        ("api-pkg", "api-skill"),
        ("workspace-lib", "workspace-lib-skill"),
        ("root-pkg", "root-skill"),
        ("worker-pkg", "worker-skill"),
        ("transitive-node-pkg", "transitive-node-skill"),
    ]:
        write_node_package_skill(
            project, package_name=package_name, skill_name=skill_name
        )
    monkeypatch.chdir(project)

    result = runner.invoke(app, ["scan", "--json"])
    all_result = runner.invoke(app, ["scan", "--json", "--all"])

    payload = json.loads(result.output)
    all_payload = json.loads(all_result.output)
    assert result.exit_code == 0
    assert payload["workspace_member"] == ""
    assert payload["dependency_files"] == [
        str(project / "package.json"),
        str((project / "packages" / "api").resolve() / "package.json"),
        str((project / "packages" / "worker").resolve() / "package.json"),
    ]
    assert [skill["name"] for skill in payload["skills"]] == [
        "api-skill",
        "root-skill",
        "worker-skill",
        "workspace-lib-skill",
    ]
    assert "transitive-node-skill" not in [skill["name"] for skill in payload["skills"]]
    assert "transitive-node-skill" in [skill["name"] for skill in all_payload["skills"]]


def test_node_workspace_non_member_subdir_uses_root_and_all_member_deps(
    tmp_path,
    monkeypatch,
):
    project = write_node_workspace(tmp_path)
    docs = project / "docs"
    docs.mkdir()
    for package_name, skill_name in [
        ("api-pkg", "api-skill"),
        ("root-pkg", "root-skill"),
        ("worker-pkg", "worker-skill"),
    ]:
        write_node_package_skill(
            project, package_name=package_name, skill_name=skill_name
        )
    monkeypatch.chdir(docs)

    result = runner.invoke(app, ["scan", "--json"])

    payload = json.loads(result.output)
    assert result.exit_code == 0
    assert payload["workspace_member"] == ""
    assert [skill["name"] for skill in payload["skills"]] == [
        "api-skill",
        "root-skill",
        "worker-skill",
    ]


def test_node_workspace_member_local_node_modules_is_not_ignored(tmp_path, monkeypatch):
    project = write_node_workspace(tmp_path)
    api = project / "packages" / "api"
    write_node_package_skill(
        project, package_name="api-pkg", skill_name="root-api-skill"
    )
    write_node_package_skill_at(
        api / "node_modules" / "api-pkg",
        package_name="api-pkg",
        skill_name="member-api-skill",
    )
    monkeypatch.chdir(api)

    result = runner.invoke(app, ["scan", "--json"])

    payload = json.loads(result.output)
    assert result.exit_code == 0
    assert payload["node_modules"] == str(api / "node_modules")
    assert [skill["name"] for skill in payload["skills"]] == ["member-api-skill"]


def test_scan_includes_python_and_node_package_skills(tmp_path, monkeypatch):
    project = write_project(tmp_path, dependencies=["top-pkg>=1"])
    site_packages = project / ".venv" / "lib" / "python3.12" / "site-packages"
    write_distribution_skill(
        site_packages,
        dist_name="top-pkg",
        package_dir="top_pkg",
        skill_name="python-skill",
    )
    write_distribution_skill(
        site_packages,
        dist_name="transitive-pkg",
        package_dir="transitive_pkg",
        skill_name="transitive-skill",
    )
    write_node_package_skill(
        project,
        package_name="@scope/node-pkg",
        skill_name="node-skill",
    )
    write_node_package_skill(
        project,
        package_name="transitive-node-pkg",
        skill_name="transitive-node-skill",
    )
    project.joinpath("package.json").write_text(
        json.dumps({"devDependencies": {"@scope/node-pkg": "^2.0.0"}}),
        encoding="utf-8",
    )
    monkeypatch.chdir(project)

    result = runner.invoke(app, ["scan"])
    all_result = runner.invoke(app, ["scan", "--all"])
    json_result = runner.invoke(app, ["scan", "--json", "--all"])

    assert result.exit_code == 0
    assert "Target Python environment" in result.output
    assert ".venv" in result.output
    assert "node_modules" in result.output
    assert "python-skill" in result.output
    assert "node-skill" in result.output
    assert "transitive-skill" not in result.output
    assert "transitive-node-skill" not in result.output
    assert all_result.exit_code == 0
    assert "transitive-skill" in all_result.output
    assert "transitive-node-skill" in all_result.output
    assert json_result.exit_code == 0
    payload = json.loads(json_result.output)
    assert payload["project_root"] == str(project)
    assert "installed" not in payload
    assert [skill["name"] for skill in payload["skills"]] == [
        "python-skill",
        "transitive-skill",
        "node-skill",
        "transitive-node-skill",
    ]


def test_same_named_packages_are_filtered_by_ecosystem(tmp_path, monkeypatch):
    project = write_project(tmp_path, dependencies=["redis"])
    (project / "package.json").write_text(json.dumps({"dependencies": {"debug": "1"}}))
    site = project / ".venv" / "lib" / "python3.12" / "site-packages"
    for package in ["redis", "debug"]:
        write_distribution_skill(
            site, dist_name=package, package_dir=package, skill_name=f"python-{package}"
        )
        write_node_package_skill(
            project, package_name=package, skill_name=f"npm-{package}"
        )
    monkeypatch.chdir(project)

    result = runner.invoke(app, ["scan", "--json"])
    assert result.exit_code == 0
    assert {s["name"]: s["roots"] for s in json.loads(result.output)["skills"]} == {
        "python-redis": ["redis"],
        "npm-debug": ["debug"],
    }


def test_install_skill_can_explicitly_select_transitive_dependency(
    tmp_path, monkeypatch
):
    project = write_project(tmp_path, dependencies=["top-pkg>=1"])
    site_packages = project / ".venv" / "lib" / "python3.12" / "site-packages"
    transitive_skill = write_distribution_skill(
        site_packages,
        dist_name="transitive-pkg",
        package_dir="transitive_pkg",
        skill_name="transitive-skill",
    )
    monkeypatch.chdir(project)

    result = runner.invoke(app, ["install", "--skill", "transitive-skill", "--yes"])

    installed = project / ".agents" / "skills" / "transitive-skill"
    assert result.exit_code == 0
    assert installed.is_symlink()
    assert installed.resolve() == transitive_skill.resolve()


def test_yes_repairs_broken_managed_symlink_without_installing_new_skills(
    tmp_path,
    monkeypatch,
):
    project = write_project(tmp_path, dependencies=["demo-pkg>=1"])
    site_packages = project / ".venv" / "lib" / "python3.12" / "site-packages"
    repaired_skill, _new_skill = write_distribution(
        site_packages,
        dist_name="demo-pkg",
        package_dir="demo_pkg",
        skill_names=["repaired-skill", "new-skill"],
    )
    installed_dir = project / ".agents" / "skills"
    installed_dir.mkdir(parents=True)
    broken_link = installed_dir / "repaired-skill"
    broken_link.symlink_to(project / "missing")
    monkeypatch.chdir(project)

    result = runner.invoke(app, ["--yes"])

    assert result.exit_code == 0
    assert broken_link.is_symlink()
    assert broken_link.resolve() == repaired_skill.resolve()
    assert not (installed_dir / "new-skill").exists()


def test_yes_removes_orphaned_and_unrecoverable_broken_symlinks(
    tmp_path,
    monkeypatch,
):
    project = write_project(tmp_path, dependencies=[])
    installed_dir = project / ".agents" / "skills"
    installed_dir.mkdir(parents=True)
    orphan_target = project / "old-target"
    orphan_target.mkdir()
    orphan_link = installed_dir / "orphan-skill"
    orphan_link.symlink_to(orphan_target, target_is_directory=True)
    broken_link = installed_dir / "broken-skill"
    broken_link.symlink_to(project / "missing-target", target_is_directory=True)
    hand_authored = installed_dir / "hand-authored"
    hand_authored.mkdir()
    monkeypatch.chdir(project)

    result = runner.invoke(app, ["--yes"])

    assert result.exit_code == 0
    assert "Removed orphaned symlink" in result.output
    assert "Removed broken symlink" in result.output
    assert not orphan_link.is_symlink()
    assert not broken_link.is_symlink()
    assert hand_authored.is_dir()


def test_yes_repairs_existing_claude_target_without_claude_flag(
    tmp_path,
    monkeypatch,
):
    project = write_project(tmp_path, dependencies=["demo-pkg>=1"])
    site_packages = project / ".venv" / "lib" / "python3.12" / "site-packages"
    repaired_skill = write_distribution_skill(
        site_packages,
        dist_name="demo-pkg",
        package_dir="demo_pkg",
        skill_name="demo-skill",
    )
    claude_dir = project / ".claude" / "skills"
    claude_dir.mkdir(parents=True)
    installed = claude_dir / "demo-skill"
    installed.symlink_to(project / "missing-target", target_is_directory=True)
    monkeypatch.chdir(project)

    result = runner.invoke(app, ["--yes"])

    assert result.exit_code == 0
    assert "claude-compatible" in result.output
    assert installed.is_symlink()
    assert installed.resolve() == repaired_skill.resolve()


def test_check_reports_fixable_drift_without_modifying_files(tmp_path, monkeypatch):
    project = write_project(tmp_path, dependencies=[])
    installed_dir = project / ".agents" / "skills"
    installed_dir.mkdir(parents=True)
    broken_link = installed_dir / "broken-skill"
    broken_link.symlink_to(project / "missing-target", target_is_directory=True)
    monkeypatch.chdir(project)

    result = runner.invoke(app, ["--check"])

    assert result.exit_code == 1
    assert broken_link.is_symlink()


def test_check_allows_missing_optional_tool_skill(tmp_path, monkeypatch):
    project = write_project(tmp_path, dependencies=[])
    monkeypatch.chdir(project)

    result = runner.invoke(app, ["--check"])

    assert result.exit_code == 0
    assert not (project / ".agents" / "skills" / TOOL_SKILL_NAME).exists()


def test_check_tool_skill_reports_missing_default_and_claude_targets(
    tmp_path,
    monkeypatch,
):
    project = write_project(tmp_path, dependencies=[])
    monkeypatch.chdir(project)

    result = runner.invoke(app, ["--check", "--tool-skill", "--claude"])

    assert result.exit_code == 1
    assert "tool skill: missing" in result.output
    assert str(Path(".agents") / "skills" / "library-skills") in result.output
    assert str(Path(".claude") / "skills" / "library-skills") in result.output


def test_tool_skill_installs_and_updates_copied_skill(tmp_path, monkeypatch):
    project = write_project(tmp_path, dependencies=[])
    monkeypatch.chdir(project)

    result = runner.invoke(app, ["--tool-skill"])

    installed = project / ".agents" / "skills" / TOOL_SKILL_NAME
    assert result.exit_code == 0
    assert installed.joinpath("SKILL.md").read_text(encoding="utf-8") == (
        get_tool_skill_template()
    )
    assert installed.joinpath(TOOL_SKILL_MARKER).is_file()

    installed.joinpath("SKILL.md").write_text("stale", encoding="utf-8")
    update_result = runner.invoke(app, ["--tool-skill"])

    assert update_result.exit_code == 0
    assert "tool skill: stale" in update_result.output
    assert "hand-authored" not in update_result.output
    assert installed.joinpath("SKILL.md").read_text(encoding="utf-8") == (
        get_tool_skill_template()
    )


def test_stale_tool_skill_refreshes_without_prompting(tmp_path, monkeypatch):
    project = write_project(tmp_path, dependencies=[])
    monkeypatch.chdir(project)
    managed = cli.install_tool_skill(project / ".claude/skills")
    instructions = managed / "SKILL.md"
    instructions.write_text("old instructions")
    (managed / "notes.txt").write_text("local notes")

    assert runner.invoke(app, ["--check"]).exit_code == 1
    assert runner.invoke(app, ["--no-tool-skill", "--yes"]).exit_code == 0
    assert instructions.read_text() == "old instructions"

    result = runner.invoke(app, ["--yes"])
    assert result.exit_code == 0
    assert "tool skill: stale" in result.output
    assert instructions.read_text() == get_tool_skill_template()
    assert (managed / "notes.txt").read_text() == "local notes"
    assert not (project / ".agents/skills" / TOOL_SKILL_NAME).exists()
    assert runner.invoke(app, ["--check"]).exit_code == 0
    assert "No changes needed." in runner.invoke(app, ["--yes"]).output

    instructions.unlink()
    assert runner.invoke(app).exit_code == 0
    assert instructions.read_text() == get_tool_skill_template()


def test_agent_install_refreshes_existing_tool_skill(tmp_path, monkeypatch):
    project = write_project(tmp_path, dependencies=[])
    write_node_package_skill(project, package_name="demo-pkg", skill_name="demo")
    monkeypatch.chdir(project)
    managed = cli.install_tool_skill(project / ".claude/skills")
    instructions = managed / "SKILL.md"
    instructions.write_text("old instructions")
    args = ["install", "--yes", "--skill", "demo"]

    assert runner.invoke(app, ["--no-tool-skill", *args]).exit_code == 0
    assert instructions.read_text() == "old instructions"
    assert runner.invoke(app, args).exit_code == 0
    assert instructions.read_text() == get_tool_skill_template()
    assert (project / ".agents/skills/demo").is_symlink()
    assert not (project / ".agents/skills" / TOOL_SKILL_NAME).exists()

    blocked = project / ".agents/skills" / TOOL_SKILL_NAME
    blocked.mkdir()
    (blocked / "SKILL.md").write_text("mine")
    assert runner.invoke(app, ["--tool-skill", *args]).exit_code == 1
    assert (blocked / "SKILL.md").read_text() == "mine"


def test_no_tool_skill_skips_management(tmp_path, monkeypatch):
    project = write_project(tmp_path, dependencies=[])
    monkeypatch.chdir(project)

    result = runner.invoke(app, ["--no-tool-skill"])

    assert result.exit_code == 0
    assert not (project / ".agents" / "skills" / TOOL_SKILL_NAME).exists()


def test_explicit_tool_skill_fails_on_hand_authored_directory(tmp_path, monkeypatch):
    project = write_project(tmp_path, dependencies=[])
    hand_authored = project / ".agents" / "skills" / TOOL_SKILL_NAME
    hand_authored.mkdir(parents=True)
    hand_authored.joinpath("SKILL.md").write_text("mine", encoding="utf-8")
    monkeypatch.chdir(project)

    result = runner.invoke(app, ["--tool-skill"])

    assert result.exit_code == 1
    assert "blocked by hand-authored" in result.output
    assert hand_authored.joinpath("SKILL.md").read_text(encoding="utf-8") == "mine"


def test_default_sync_with_no_changes_reports_no_changes_needed(
    tmp_path,
    monkeypatch,
):
    project = write_project(tmp_path, dependencies=[])
    monkeypatch.chdir(project)

    with patch.object(cli, "_select_tool_skill_interactive", lambda: False):
        result = runner.invoke(app)

    assert result.exit_code == 0
    assert "No changes needed." in result.output


def test_default_sync_prompts_for_missing_tool_skill_without_new_skills(
    tmp_path,
    monkeypatch,
):
    project = write_project(tmp_path, dependencies=["demo-pkg>=1"])
    site_packages = project / ".venv" / "lib" / "python3.12" / "site-packages"
    skill_dir = write_distribution_skill(
        site_packages,
        dist_name="demo-pkg",
        package_dir="demo_pkg",
        skill_name="demo-skill",
    )
    installed_dir = project / ".agents" / "skills"
    installed_dir.mkdir(parents=True)
    (installed_dir / "demo-skill").symlink_to(skill_dir, target_is_directory=True)
    monkeypatch.chdir(project)

    with patch.object(cli, "_select_tool_skill_interactive", lambda: True):
        result = runner.invoke(app)

    tool_skill = project / ".agents" / "skills" / TOOL_SKILL_NAME
    assert result.exit_code == 0
    assert tool_skill.joinpath("SKILL.md").read_text(encoding="utf-8") == (
        get_tool_skill_template()
    )


def test_list_json_reports_discovered_and_installed_skills(tmp_path, monkeypatch):
    project = write_project(tmp_path, dependencies=["demo-pkg>=1"])
    site_packages = project / ".venv" / "lib" / "python3.12" / "site-packages"
    skill_dir = write_distribution_skill(
        site_packages,
        dist_name="demo-pkg",
        package_dir="demo_pkg",
        skill_name="demo-skill",
    )
    installed_dir = project / ".agents" / "skills"
    installed_dir.mkdir(parents=True)
    (installed_dir / "demo-skill").symlink_to(skill_dir, target_is_directory=True)
    monkeypatch.chdir(project)

    with patch.object(cli, "console", Console(width=1000)):
        result = runner.invoke(app, ["list", "--json"])

    payload = json.loads(result.output)
    assert result.exit_code == 0
    assert payload["skills"][0]["name"] == "demo-skill"
    assert payload["installed"][0]["status"] == "up to date"


def test_list_installed_prints_no_skills_when_target_is_empty(tmp_path, monkeypatch):
    project = write_project(tmp_path, dependencies=[])
    monkeypatch.chdir(project)

    result = runner.invoke(app, ["list", "--installed"])

    assert result.exit_code == 0
    assert "No skills installed." in result.output


def test_list_installed_prints_installed_statuses(tmp_path, monkeypatch):
    project = write_project(tmp_path, dependencies=["demo-pkg>=1"])
    site_packages = project / ".venv" / "lib" / "python3.12" / "site-packages"
    skill_dir = write_distribution_skill(
        site_packages,
        dist_name="demo-pkg",
        package_dir="demo_pkg",
        skill_name="demo-skill",
    )
    installed_dir = project / ".agents" / "skills"
    installed_dir.mkdir(parents=True)
    (installed_dir / "demo-skill").symlink_to(skill_dir, target_is_directory=True)
    monkeypatch.chdir(project)

    with patch.object(cli, "console", Console(width=1000)):
        result = runner.invoke(app, ["list", "--installed"])

    assert result.exit_code == 0
    assert "up to date" in result.output
    assert ".agents" in result.output
    assert str(project / ".agents") not in result.output


def test_install_all_copy_mode_installs_to_agents_and_claude(tmp_path, monkeypatch):
    project = write_project(tmp_path, dependencies=["demo-pkg>=1"])
    site_packages = project / ".venv" / "lib" / "python3.12" / "site-packages"
    write_distribution_skill(
        site_packages,
        dist_name="demo-pkg",
        package_dir="demo_pkg",
        skill_name="demo-skill",
    )
    monkeypatch.chdir(project)

    result = runner.invoke(app, ["install", "--all", "--yes", "--copy", "--claude"])

    agents_skill = project / ".agents" / "skills" / "demo-skill"
    claude_skill = project / ".claude" / "skills" / "demo-skill"
    assert result.exit_code == 0
    assert agents_skill.is_dir()
    assert not agents_skill.is_symlink()
    assert claude_skill.is_dir()
    assert not claude_skill.is_symlink()


def test_install_interactive_can_choose_claude_only(tmp_path, monkeypatch):
    project = write_project(tmp_path, dependencies=["demo-pkg>=1"])
    site_packages = project / ".venv" / "lib" / "python3.12" / "site-packages"
    skill_dir = write_distribution_skill(
        site_packages,
        dist_name="demo-pkg",
        package_dir="demo_pkg",
        skill_name="demo-skill",
    )
    monkeypatch.chdir(project)

    with (
        patch.object(cli, "_select_skills_interactive", lambda skills, tree: skills),
        patch.object(
            cli,
            "_select_targets_interactive",
            lambda project_root, default_targets: [
                cli.InstallTarget(
                    "claude-compatible", project_root / ".claude" / "skills"
                )
            ],
        ),
    ):
        result = runner.invoke(app, ["install"])

    agents_skill = project / ".agents" / "skills" / "demo-skill"
    claude_skill = project / ".claude" / "skills" / "demo-skill"
    assert result.exit_code == 0
    assert not agents_skill.exists()
    assert claude_skill.is_symlink()
    assert claude_skill.resolve() == skill_dir.resolve()


def test_install_interactive_can_choose_both_targets(tmp_path, monkeypatch):
    project = write_project(tmp_path, dependencies=["demo-pkg>=1"])
    site_packages = project / ".venv" / "lib" / "python3.12" / "site-packages"
    skill_dir = write_distribution_skill(
        site_packages,
        dist_name="demo-pkg",
        package_dir="demo_pkg",
        skill_name="demo-skill",
    )
    monkeypatch.chdir(project)

    with (
        patch.object(cli, "_select_skills_interactive", lambda skills, tree: skills),
        patch.object(
            cli,
            "_select_targets_interactive",
            lambda project_root, default_targets: cli.get_all_target_dirs(project_root),
        ),
    ):
        result = runner.invoke(app, ["install"])

    agents_skill = project / ".agents" / "skills" / "demo-skill"
    claude_skill = project / ".claude" / "skills" / "demo-skill"
    assert result.exit_code == 0
    assert agents_skill.is_symlink()
    assert agents_skill.resolve() == skill_dir.resolve()
    assert claude_skill.is_symlink()
    assert claude_skill.resolve() == skill_dir.resolve()


def test_install_with_no_selected_targets_cancels(tmp_path, monkeypatch):
    project = write_project(tmp_path, dependencies=["demo-pkg>=1"])
    site_packages = project / ".venv" / "lib" / "python3.12" / "site-packages"
    write_distribution_skill(
        site_packages,
        dist_name="demo-pkg",
        package_dir="demo_pkg",
        skill_name="demo-skill",
    )
    monkeypatch.chdir(project)

    with patch.object(
        cli, "_select_targets_interactive", lambda project_root, default_targets: []
    ):
        result = runner.invoke(app, ["install", "--all"])

    assert result.exit_code == 0
    assert "No installation targets selected." in result.output
    assert not (project / ".agents" / "skills" / "demo-skill").exists()


def test_default_sync_with_no_selected_targets_cancels(tmp_path, monkeypatch):
    project = write_project(tmp_path, dependencies=["demo-pkg>=1"])
    site_packages = project / ".venv" / "lib" / "python3.12" / "site-packages"
    write_distribution_skill(
        site_packages,
        dist_name="demo-pkg",
        package_dir="demo_pkg",
        skill_name="demo-skill",
    )
    monkeypatch.chdir(project)

    with patch.object(
        cli, "_select_targets_interactive", lambda project_root, default_targets: []
    ):
        result = runner.invoke(app, ["--all"])

    assert result.exit_code == 0
    assert "No installation targets selected." in result.output
    assert not (project / ".agents" / "skills" / "demo-skill").exists()


def test_install_without_selection_and_yes_prints_no_skills_selected(
    tmp_path,
    monkeypatch,
):
    project = write_project(tmp_path, dependencies=[])
    monkeypatch.chdir(project)

    result = runner.invoke(app, ["install", "--yes"])

    assert result.exit_code == 0
    assert "No skills selected." in result.output


def test_remove_named_symlink(tmp_path, monkeypatch):
    project = write_project(tmp_path, dependencies=["demo-pkg>=1"])
    site_packages = project / ".venv" / "lib" / "python3.12" / "site-packages"
    skill_dir = write_distribution_skill(
        site_packages,
        dist_name="demo-pkg",
        package_dir="demo_pkg",
        skill_name="demo-skill",
    )
    installed_dir = project / ".agents" / "skills"
    installed_dir.mkdir(parents=True)
    installed = installed_dir / "demo-skill"
    installed.symlink_to(skill_dir, target_is_directory=True)
    monkeypatch.chdir(project)

    result = runner.invoke(app, ["remove", "demo-skill"])

    assert result.exit_code == 0
    assert "Removed:" in result.output
    assert not installed.exists()


def test_list_installed_includes_existing_claude_target_without_flag(
    tmp_path, monkeypatch
):
    project = write_project(tmp_path, dependencies=["demo-pkg>=1"])
    site_packages = project / ".venv" / "lib" / "python3.12" / "site-packages"
    skill_dir = write_distribution_skill(
        site_packages,
        dist_name="demo-pkg",
        package_dir="demo_pkg",
        skill_name="demo-skill",
    )
    claude_dir = project / ".claude" / "skills"
    claude_dir.mkdir(parents=True)
    (claude_dir / "demo-skill").symlink_to(skill_dir, target_is_directory=True)
    monkeypatch.chdir(project)

    with patch.object(cli, "console", Console(width=1000)):
        result = runner.invoke(app, ["list", "--installed"])

    assert result.exit_code == 0
    assert "claude-compatible" in result.output
    assert ".claude" in result.output
    assert "up to date" in result.output


def test_remove_includes_existing_claude_target_without_flag(tmp_path, monkeypatch):
    project = write_project(tmp_path, dependencies=["demo-pkg>=1"])
    site_packages = project / ".venv" / "lib" / "python3.12" / "site-packages"
    skill_dir = write_distribution_skill(
        site_packages,
        dist_name="demo-pkg",
        package_dir="demo_pkg",
        skill_name="demo-skill",
    )
    claude_dir = project / ".claude" / "skills"
    claude_dir.mkdir(parents=True)
    installed = claude_dir / "demo-skill"
    installed.symlink_to(skill_dir, target_is_directory=True)
    monkeypatch.chdir(project)

    result = runner.invoke(app, ["remove", "demo-skill"])

    assert result.exit_code == 0
    assert "Removed:" in result.output
    assert "claude-compatible" in result.output
    assert not installed.exists()


def test_list_installed_and_remove_do_not_create_missing_target_dirs(
    tmp_path, monkeypatch
):
    project = write_project(tmp_path, dependencies=[])
    (project / ".claude").mkdir()
    monkeypatch.chdir(project)

    list_result = runner.invoke(app, ["list", "--installed"])
    remove_result = runner.invoke(app, ["remove", "--yes"])

    assert list_result.exit_code == 0
    assert remove_result.exit_code == 0
    assert not (project / ".agents" / "skills").exists()
    assert not (project / ".claude" / "skills").exists()


def test_remove_with_yes_and_no_names_does_not_prompt(tmp_path, monkeypatch):
    project = write_project(tmp_path, dependencies=[])
    monkeypatch.chdir(project)

    result = runner.invoke(app, ["remove", "--yes"])

    assert result.exit_code == 0
    assert "No skills selected." in result.output


def test_check_exits_non_zero_for_colliding_skill_names(tmp_path, monkeypatch):
    project = write_project(tmp_path, dependencies=["first-pkg>=1", "second-pkg>=1"])
    site_packages = project / ".venv" / "lib" / "python3.12" / "site-packages"
    write_distribution_skill(
        site_packages,
        dist_name="first-pkg",
        package_dir="first_pkg",
        skill_name="duplicate-skill",
    )
    write_distribution_skill(
        site_packages,
        dist_name="second-pkg",
        package_dir="second_pkg",
        skill_name="duplicate-skill",
    )
    monkeypatch.chdir(project)

    result = runner.invoke(app, ["--check"])

    assert result.exit_code == 1
    result = runner.invoke(app, ["install"])
    assert result.exit_code == 0
    assert "Skipping colliding skill names: duplicate-skill" in result.output
    assert not (project / ".agents" / "skills" / "duplicate-skill").exists()


def test_scan_warns_before_falling_back_to_parent_venv(tmp_path, monkeypatch):
    project = write_project(tmp_path, dependencies=[])
    nested = project / "src"
    nested.mkdir()
    redirect = nested / ".venv"
    redirect.write_bytes(b"../.venv\nignored\n")
    monkeypatch.chdir(nested)

    result = runner.invoke(app, ["scan", "--json"])

    assert result.exit_code == 0
    payload = json.loads(result.output)
    assert payload["target_environment"] == str(project / ".venv")
    (warning,) = payload["warnings"]
    assert str(redirect) in warning


def test_scan_without_target_environment_prints_warning(tmp_path, monkeypatch):
    project = tmp_path / "project"
    project.mkdir()
    monkeypatch.chdir(project)
    monkeypatch.delenv("UV_PROJECT_ENVIRONMENT", raising=False)
    monkeypatch.delenv("VIRTUAL_ENV", raising=False)
    monkeypatch.delenv("CONDA_PREFIX", raising=False)

    result = runner.invoke(app, ["scan"])

    assert result.exit_code == 0
    assert "Run from a project root after installing dependencies" in result.output
    assert "uv sync" in result.output
    assert "npm install" in result.output


def test_default_check_without_environment_reports_no_discovered_skills(
    tmp_path,
    monkeypatch,
):
    project = tmp_path / "project"
    project.mkdir()
    monkeypatch.chdir(project)
    monkeypatch.delenv("UV_PROJECT_ENVIRONMENT", raising=False)
    monkeypatch.delenv("VIRTUAL_ENV", raising=False)
    monkeypatch.delenv("CONDA_PREFIX", raising=False)

    result = runner.invoke(app, ["--check"])

    assert result.exit_code == 0
    assert "No installed or discovered skills found." in result.output


def test_list_without_installed_option_prints_discovered_skills(tmp_path, monkeypatch):
    project = write_project(tmp_path, dependencies=["demo-pkg>=1"])
    site_packages = project / ".venv" / "lib" / "python3.12" / "site-packages"
    write_distribution_skill(
        site_packages,
        dist_name="demo-pkg",
        package_dir="demo_pkg",
        skill_name="demo-skill",
    )
    monkeypatch.chdir(project)

    result = runner.invoke(app, ["list"])

    assert result.exit_code == 0
    assert "demo-skill" in result.output


def test_install_interactive_selection_installs_selected_skill(
    tmp_path,
    monkeypatch,
):
    project = write_project(tmp_path, dependencies=["demo-pkg>=1"])
    site_packages = project / ".venv" / "lib" / "python3.12" / "site-packages"
    skill_dir = write_distribution_skill(
        site_packages,
        dist_name="demo-pkg",
        package_dir="demo_pkg",
        skill_name="demo-skill",
    )
    monkeypatch.chdir(project)

    with (
        patch.object(cli, "_select_skills_interactive", lambda skills, tree: skills),
        patch.object(
            cli,
            "_select_targets_interactive",
            lambda project_root, default_targets: default_targets,
        ),
    ):
        result = runner.invoke(app, ["install"])

    installed = project / ".agents" / "skills" / "demo-skill"
    assert result.exit_code == 0
    assert installed.is_symlink()
    assert installed.resolve() == skill_dir.resolve()


def test_default_command_interactive_selection_installs_selected_skill(
    tmp_path,
    monkeypatch,
):
    project = write_project(tmp_path, dependencies=["demo-pkg>=1"])
    site_packages = project / ".venv" / "lib" / "python3.12" / "site-packages"
    skill_dir = write_distribution_skill(
        site_packages,
        dist_name="demo-pkg",
        package_dir="demo_pkg",
        skill_name="demo-skill",
    )
    monkeypatch.chdir(project)

    with (
        patch.object(cli, "_select_skills_interactive", lambda skills, tree: skills),
        patch.object(
            cli,
            "_select_targets_interactive",
            lambda project_root, default_targets: default_targets,
        ),
        patch.object(cli, "_select_tool_skill_interactive", lambda: True),
    ):
        result = runner.invoke(app)

    installed = project / ".agents" / "skills" / "demo-skill"
    tool_skill = project / ".agents" / "skills" / TOOL_SKILL_NAME
    assert result.exit_code == 0
    assert "Installed 1 skill target(s)." in result.output
    assert "can be committed to Git" in result.output
    assert installed.is_symlink()
    assert installed.resolve() == skill_dir.resolve()
    assert tool_skill.joinpath("SKILL.md").is_file()


def test_default_command_copy_installs_selected_skill_as_directory(
    tmp_path,
    monkeypatch,
):
    project = write_project(tmp_path, dependencies=["demo-pkg>=1"])
    site_packages = project / ".venv" / "lib" / "python3.12" / "site-packages"
    write_distribution_skill(
        site_packages,
        dist_name="demo-pkg",
        package_dir="demo_pkg",
        skill_name="demo-skill",
    )
    monkeypatch.chdir(project)

    with (
        patch.object(cli, "_select_skills_interactive", lambda skills, tree: skills),
        patch.object(
            cli,
            "_select_targets_interactive",
            lambda project_root, default_targets: default_targets,
        ),
        patch.object(cli, "_select_tool_skill_interactive", lambda: False),
    ):
        result = runner.invoke(app, ["--copy"])

    installed = project / ".agents" / "skills" / "demo-skill"
    assert result.exit_code == 0
    assert "Installed 1 skill target(s)." in result.output
    assert "can be committed to Git" not in result.output
    assert installed.is_dir()
    assert not installed.is_symlink()


def test_default_command_deduplicates_new_skills_across_targets(
    tmp_path,
    monkeypatch,
):
    project = write_project(tmp_path, dependencies=["demo-pkg>=1"])
    (project / ".agents").mkdir()
    (project / ".claude").mkdir()
    site_packages = project / ".venv" / "lib" / "python3.12" / "site-packages"
    skill_dir = write_distribution_skill(
        site_packages,
        dist_name="demo-pkg",
        package_dir="demo_pkg",
        skill_name="demo-skill",
    )
    prompt_counts: list[int] = []
    monkeypatch.chdir(project)

    def select_skills(skills: list[cli.Skill], tree: PackageTree) -> list[cli.Skill]:
        prompt_counts.append(len(skills))
        return skills

    with (
        patch.object(cli, "_select_skills_interactive", select_skills),
        patch.object(
            cli,
            "_select_targets_interactive",
            lambda project_root, default_targets: default_targets,
        ),
        patch.object(cli, "_select_tool_skill_interactive", lambda: False),
    ):
        result = runner.invoke(app)

    assert result.exit_code == 0
    assert prompt_counts == [1]
    assert (project / ".agents" / "skills" / "demo-skill").resolve() == skill_dir
    assert (project / ".claude" / "skills" / "demo-skill").resolve() == skill_dir


def test_remove_interactive_selection_removes_selected_skill(tmp_path, monkeypatch):
    project = write_project(tmp_path, dependencies=["demo-pkg>=1"])
    site_packages = project / ".venv" / "lib" / "python3.12" / "site-packages"
    skill_dir = write_distribution_skill(
        site_packages,
        dist_name="demo-pkg",
        package_dir="demo_pkg",
        skill_name="demo-skill",
    )
    installed_dir = project / ".agents" / "skills"
    installed_dir.mkdir(parents=True)
    installed = installed_dir / "demo-skill"
    installed.symlink_to(skill_dir, target_is_directory=True)
    monkeypatch.chdir(project)

    with patch.object(
        cli, "_select_installed_skills_interactive", lambda statuses: statuses
    ):
        result = runner.invoke(app, ["remove"])

    assert result.exit_code == 0
    assert not installed.exists()


def test_remove_prints_not_found_when_uninstall_returns_false(tmp_path, monkeypatch):
    project = write_project(tmp_path, dependencies=["demo-pkg>=1"])
    site_packages = project / ".venv" / "lib" / "python3.12" / "site-packages"
    skill_dir = write_distribution_skill(
        site_packages,
        dist_name="demo-pkg",
        package_dir="demo_pkg",
        skill_name="demo-skill",
    )
    installed_dir = project / ".agents" / "skills"
    installed_dir.mkdir(parents=True)
    (installed_dir / "demo-skill").symlink_to(skill_dir, target_is_directory=True)
    monkeypatch.chdir(project)

    with patch.object(cli, "uninstall_skill", lambda skill_name, target_dir: False):
        result = runner.invoke(app, ["remove", "demo-skill"])

    assert result.exit_code == 0
    assert "Not found:" in result.output


def test_installed_statuses_classifies_name_mismatch_outdated_and_orphaned(tmp_path):
    skill = make_cli_skill(tmp_path)
    target = cli.InstallTarget("universal", tmp_path / ".agents" / "skills")
    target.path.mkdir(parents=True)
    (target.path / "wrong-name").symlink_to(skill.skill_dir, target_is_directory=True)
    old_target = tmp_path / "old-target"
    old_target.mkdir()
    (target.path / skill.name).symlink_to(old_target, target_is_directory=True)
    (target.path / "broken-skill").symlink_to(
        tmp_path / "missing-target", target_is_directory=True
    )
    orphan_target = tmp_path / "orphan-target"
    orphan_target.mkdir()
    (target.path / "orphan-skill").symlink_to(orphan_target, target_is_directory=True)
    hand_authored = target.path / "hand-authored"
    hand_authored.mkdir()

    statuses = {
        status.name: status.status
        for status in cli._installed_statuses(targets=[target], skills=[skill])
    }

    assert statuses["wrong-name"] == "name mismatch"
    assert statuses[skill.name] == "outdated"
    assert statuses["broken-skill"] == "broken"
    assert statuses["orphan-skill"] == "orphaned"
    assert statuses["hand-authored"] == "hand-authored"


def test_filter_installable_skills_skips_collisions(tmp_path):
    first = make_cli_skill(tmp_path / "first", name="duplicate-skill")
    second = make_cli_skill(tmp_path / "second", name="duplicate-skill")

    selected = cli._installable_skills(
        [first, second],
        selected_names=[],
        collisions=cli._find_collisions([first, second]),
    )

    assert selected == []


def test_select_helpers_use_rich_toolkit(monkeypatch, tmp_path, capsys):
    skill = make_cli_skill(tmp_path)
    target = cli.InstallTarget("universal", tmp_path / ".agents" / "skills")
    status = cli.InstalledStatus(
        target=target,
        name=skill.name,
        type="symlink",
        path=target.path / skill.name,
        target_path=skill.skill_dir,
        status="up to date",
        skill=skill,
    )
    monkeypatch.setattr(cli, "_get_rich_toolkit", lambda: FakeToolkit([status]))

    assert cli._select_installed_skills_interactive([status]) == [status]
    assert (
        cli._select_installed_skills_interactive(
            [
                cli.InstalledStatus(
                    target,
                    "dir",
                    "directory",
                    target.path / "dir",
                    None,
                    "hand-authored",
                )
            ]
        )
        == []
    )


def test_reconcile_helpers_cover_selection_skip_and_not_found(
    monkeypatch, tmp_path, capsys
):
    skill = make_cli_skill(tmp_path)
    target = cli.InstallTarget("universal", tmp_path / ".agents" / "skills")
    target.path.mkdir(parents=True)
    status = cli.InstalledStatus(
        target=target,
        name=skill.name,
        type="symlink",
        path=target.path / skill.name,
        target_path=skill.skill_dir,
        status="broken",
        skill=skill,
    )

    class FakeToolkitMenu:
        style = None
        console = None

    class FakeMenu:
        def __init__(self, label, *, options, **kwargs):
            assert "repair" in label
            assert kwargs["multiple"] is True
            assert options[0]["name"] == "demo-skill [Agents]"
            self.options = options
            self.checked = set()

        def ask(self):
            assert self.checked == {0}
            return [self.options[index]["value"] for index in sorted(self.checked)]

    monkeypatch.setattr(cli, "_get_rich_toolkit", lambda: FakeToolkitMenu())
    monkeypatch.setattr(cli, "Menu", FakeMenu)

    assert cli._select_statuses_interactive([status], action="repair") == [status]
    assert "repair" in capsys.readouterr().out
    assert cli._select_statuses_interactive([], action="repair") == []

    skipped = cli.InstalledStatus(
        target=target,
        name="missing-skill",
        type="symlink",
        path=target.path / "missing-skill",
        target_path=None,
        status="broken",
        skill=None,
    )
    assert (
        cli._repair_selected(
            statuses=[skipped],
            project_root=tmp_path,
            links=cli.ConanLinks.load(tmp_path),
        )
        == 0
    )

    monkeypatch.setattr(cli, "uninstall_skill", lambda skill_name, target_dir: False)
    assert cli._remove_selected(statuses=[status], project_root=tmp_path) == 0
    assert "Not found:" in capsys.readouterr().out


def test_select_targets_interactive_preselects_defaults(monkeypatch, tmp_path):
    default_target = cli.InstallTarget(
        "claude-compatible", tmp_path / ".claude" / "skills"
    )

    class FakeMenu:
        def __init__(self, _label, *, options, **_kwargs):
            assert [option["name"] for option in options] == [
                "Agents (.agents/skills)",
                "Claude Code (.claude/skills)",
            ]
            self.options = options
            self.checked = set()

        def ask(self):
            assert self.checked == {1}
            return [self.options[index]["value"] for index in sorted(self.checked)]

    monkeypatch.setattr(cli, "Menu", FakeMenu)

    selected = cli._select_targets_interactive(
        project_root=tmp_path, default_targets=[default_target]
    )

    assert [target.name for target in selected] == ["claude-compatible"]


def test_select_tool_skill_interactive_uses_checked_menu(monkeypatch):
    class FakeToolkitMenu:
        style = None
        console = None

    class FakeMenu:
        def __init__(self, label, *, options, **kwargs):
            assert "Library Skills tool skill" in label
            assert kwargs["multiple"] is True
            self.options = options
            self.checked = set()

        def ask(self):
            assert self.checked == {0}
            return [self.options[index]["value"] for index in sorted(self.checked)]

    monkeypatch.setattr(cli, "_get_rich_toolkit", lambda: FakeToolkitMenu())
    monkeypatch.setattr(cli, "Menu", FakeMenu)

    assert cli._select_tool_skill_interactive() is True


def test_get_rich_toolkit_returns_toolkit_instance():
    assert cli._get_rich_toolkit() is not None


def test_ui_badge_fallback_status_and_summary(capsys):
    assert ui._badge("unknown", "custom") == "[tag] custom [/]"
    assert ui._styled_status("custom") == "custom"

    ui.print_summary({"repaired": 1, "removed": 2})

    output = capsys.readouterr().out
    assert "Summary:" in output
    assert "repaired: 1" in output
    assert "removed: 2" in output


def test_install_selected_continues_after_install_error(tmp_path):
    skill = make_cli_skill(tmp_path)
    target = cli.InstallTarget("universal", tmp_path / ".agents" / "skills")
    (target.path / skill.name).mkdir(parents=True)

    assert (
        cli._install_selected(
            skills=[skill],
            targets=[target],
            project_root=tmp_path,
            links=cli.ConanLinks.load(tmp_path),
        )
        == 0
    )


def test_display_path_prefers_project_relative_paths(tmp_path):
    project = tmp_path / "project"
    inside = project / ".agents" / "skills" / "demo"
    outside = tmp_path / "outside"
    inside.mkdir(parents=True)
    outside.mkdir()

    assert cli._display_path(inside, project) == str(
        Path(".agents") / "skills" / "demo"
    )
    assert cli._display_path(outside, project) == str(outside)
    assert cli._display_path(None, project) == ""


def test_target_prompt_labels_are_user_facing(tmp_path):
    agents = cli.InstallTarget("universal", tmp_path / ".agents" / "skills")
    claude = cli.InstallTarget("claude-compatible", tmp_path / ".claude" / "skills")
    custom = cli.InstallTarget("custom", tmp_path / "custom")

    assert cli._target_prompt_name(agents) == "Agents (.agents/skills)"
    assert cli._target_prompt_name(claude) == "Claude Code (.claude/skills)"
    assert cli._target_prompt_name(custom) == "custom"
    assert cli._target_short_name(agents) == "Agents"
    assert cli._target_short_name(claude) == "Claude Code"
    assert cli._target_short_name(custom) == "custom"


def test_main_module_invokes_cli_main():
    import library_skills.cli as cli

    called = []
    sys.modules.pop("library_skills.__main__", None)

    with patch.object(cli, "main", lambda: called.append(True)):
        importlib.import_module("library_skills.__main__")

    assert called == [True]
    sys.modules.pop("library_skills.__main__", None)


def test_main_invokes_typer_app():
    called = []

    with patch.object(cli, "app", lambda: called.append(True)):
        cli.main()

    assert called == [True]


def write_conan_export(tmp_path: Path, name: str = "conan-skill") -> Path:
    export = tmp_path / "conan-export"
    skill_dir = export / ".agents" / "skills" / name
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(
        f"---\nname: {name}\ndescription: Conan skill.\n---\n",
        encoding="utf-8",
    )
    return export


def install_fake_conan(monkeypatch, discover) -> None:
    fake = types.SimpleNamespace(discover=discover)
    monkeypatch.setitem(sys.modules, "library_skills.conan", fake)


def test_conan_options_require_conan_flag(tmp_path, monkeypatch):
    project = write_project(tmp_path, dependencies=[])
    monkeypatch.chdir(project)

    result = runner.invoke(app, ["scan", "--conan-root-ref", "pkg/1.0"])

    assert result.exit_code == 2
    output = re.sub(r"\x1b\[[0-9;]*m", "", result.output)
    assert "require --conan" in output


def test_conan_discovery_failure_exits_before_mutation(tmp_path, monkeypatch):
    project = write_project(tmp_path, dependencies=[])
    monkeypatch.chdir(project)

    def discover(*args, **kwargs):
        raise ValueError("Conan 2 is required")

    install_fake_conan(monkeypatch, discover)

    result = runner.invoke(app, ["--conan", "--yes", "--all"])

    assert result.exit_code == 1
    assert "Conan 2 is required" in result.output
    assert not (project / ".agents").exists()


def test_conan_options_are_forwarded_to_discovery(tmp_path, monkeypatch):
    project = write_project(tmp_path, dependencies=[])
    monkeypatch.chdir(project)
    calls = []

    def discover(project_root, *, root_ref, args, include_all):
        calls.append((project_root, root_ref, args, include_all))
        return []

    install_fake_conan(monkeypatch, discover)

    result = runner.invoke(
        app,
        [
            "scan",
            "--conan",
            "--conan-root-ref",
            "pkg/1.0",
            "--conan-profile-host",
            "linux",
            "--conan-profile-build",
            "build",
            "--conan-setting-host",
            "compiler=gcc",
            "--conan-setting-build",
            "os=Linux",
            "--conan-option-host",
            "pkg:shared=True",
            "--conan-option-build",
            "zlib:shared=False",
            "--conan-lockfile",
            "conan.lock",
        ],
    )

    assert result.exit_code == 0
    assert calls == [
        (
            project,
            "pkg/1.0",
            [
                "--profile:host=linux",
                "--profile:build=build",
                "--settings:host=compiler=gcc",
                "--settings:build=os=Linux",
                "--options:host=pkg:shared=True",
                "--options:build=zlib:shared=False",
                "--lockfile=conan.lock",
            ],
            False,
        )
    ]


def test_conan_sync_installs_skill_and_records_provenance(tmp_path, monkeypatch):
    project = write_project(tmp_path, dependencies=[])
    export = write_conan_export(tmp_path)
    install_fake_conan(monkeypatch, lambda *a, **k: [("conan-pkg/1.0", export)])
    monkeypatch.chdir(project)

    result = runner.invoke(app, ["--conan", "--yes", "--all"])

    assert result.exit_code == 0, result.output
    link = project / ".agents" / "skills" / "conan-skill"
    assert link.is_symlink()
    record = json.loads(
        (project / ".agents" / ".library-skills-conan.json").read_text(encoding="utf-8")
    )
    assert record == {
        ".agents/skills/conan-skill": str(export / ".agents" / "skills" / "conan-skill")
    }


def test_sync_without_conan_preserves_broken_conan_link(tmp_path, monkeypatch):
    project = write_project(tmp_path, dependencies=[])
    export = write_conan_export(tmp_path)
    target = export / ".agents" / "skills" / "conan-skill"
    link = project / ".agents" / "skills" / "conan-skill"
    link.parent.mkdir(parents=True)
    link.symlink_to(os.path.relpath(target, link.parent), target_is_directory=True)
    record_path = project / ".agents" / ".library-skills-conan.json"
    record_path.write_text(
        json.dumps({".agents/skills/conan-skill": str(target)}), encoding="utf-8"
    )
    monkeypatch.chdir(project)
    shutil.rmtree(export)

    result = runner.invoke(app, ["--yes"])

    assert result.exit_code == 0, result.output
    assert link.is_symlink()
    assert record_path.exists()


def test_invalid_conan_provenance_record_exits_without_mutation(tmp_path, monkeypatch):
    project = write_project(tmp_path, dependencies=[])
    record_path = project / ".agents" / ".library-skills-conan.json"
    record_path.parent.mkdir(parents=True)
    record_path.write_text("[1, 2]", encoding="utf-8")
    monkeypatch.chdir(project)

    result = runner.invoke(app, ["--yes"])

    assert result.exit_code == 1
    assert "Invalid Conan link record" in result.output
    assert record_path.read_text(encoding="utf-8") == "[1, 2]"
    assert not (project / ".agents" / "skills").exists()


def test_remove_named_preserved_conan_link_keeps_link(tmp_path, monkeypatch):
    project = write_project(tmp_path, dependencies=[])
    export = write_conan_export(tmp_path)
    target = export / ".agents" / "skills" / "conan-skill"
    link = project / ".agents" / "skills" / "conan-skill"
    link.parent.mkdir(parents=True)
    link.symlink_to(os.path.relpath(target, link.parent), target_is_directory=True)
    (project / ".agents" / ".library-skills-conan.json").write_text(
        json.dumps({".agents/skills/conan-skill": str(target)}), encoding="utf-8"
    )
    monkeypatch.chdir(project)

    (link.parent / "unrelated").mkdir()
    result = runner.invoke(app, ["remove", "--yes", "conan-skill"])

    assert result.exit_code == 0, result.output
    assert "Conan" in result.output
    assert link.is_symlink()


def test_sync_skips_install_over_preserved_conan_link(tmp_path, monkeypatch):
    project = write_project(tmp_path, dependencies=[])
    write_node_package_skill(project, package_name="other", skill_name="conan-skill")
    export = write_conan_export(tmp_path)
    target = export / ".agents" / "skills" / "conan-skill"
    link = project / ".agents" / "skills" / "conan-skill"
    link.parent.mkdir(parents=True)
    link.symlink_to(os.path.relpath(target, link.parent), target_is_directory=True)
    (project / ".agents" / ".library-skills-conan.json").write_text(
        json.dumps({".agents/skills/conan-skill": str(target)}), encoding="utf-8"
    )
    monkeypatch.chdir(project)

    result = runner.invoke(app, ["--yes", "--all"])

    assert result.exit_code == 0, result.output
    assert link.is_symlink()
    assert link.resolve() == target
    assert "existing Conan link preserved" in result.output
