"""Integration tests for Conan 2 skill discovery against real export-only recipes.

Enabled only when LIBRARY_SKILLS_CONAN_INTEGRATION=1 and a `conan` 2 executable
is on PATH. Run locally with:

    $env:LIBRARY_SKILLS_CONAN_INTEGRATION = "1"
    .venv\\Scripts\\python -m pytest tests/test_conan_integration.py --no-cov

The npm CLI variant requires `npm run build` (ts/dist/cli.js) first.
"""

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

ENABLE_ENV = "LIBRARY_SKILLS_CONAN_INTEGRATION"
REPO_ROOT = Path(__file__).resolve().parents[1]
NODE_CLI = REPO_ROOT / "ts" / "dist" / "cli.js"
PROVENANCE_FILE = ".agents/.library-skills-conan.json"

pytestmark = pytest.mark.skipif(
    os.environ.get(ENABLE_ENV) != "1",
    reason=f"set {ENABLE_ENV}=1 to run Conan integration tests",
)

# name -> (requires, python_requires, skill name)
RECIPES: dict[str, tuple[tuple[str, ...], str | None, str]] = {
    "lsnested": ((), None, "nested-skill"),
    "lspyreq": ((), "lsnested/1.0", "pyreq-skill"),
    "lstransitive": ((), None, "transitive-skill"),
    "lslibrary": (("lstransitive/1.0",), None, "library-skill"),
    "lstools": ((), None, "tools-skill"),
    "lstests": ((), None, "tests-skill"),
    "lsroot": (("lslibrary/1.0",), "lspyreq/1.0", "root-skill"),
    "lsunrelated": ((), None, "unrelated-skill"),
}
DIRECT = {
    "library-skill",
    "tools-skill",
    "tests-skill",
    "pyreq-skill",
}
GRAPH_SKILLS = DIRECT | {"root-skill", "transitive-skill", "nested-skill"}
PROFILE = "[settings]\nos=Linux\narch=x86_64\nbuild_type=Release\n"


def write_recipe(folder: Path, name: str) -> None:
    requires, python_requires, skill = RECIPES[name]
    skill_dir = folder / ".agents" / "skills" / skill
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(
        f"---\nname: {skill}\ndescription: Fixture skill from {name}.\n---\n"
        f"# {skill}\n",
        encoding="utf-8",
    )
    lines = ["from conan import ConanFile", "", "class Recipe(ConanFile):"]
    lines.append(f'    name = "{name}"')
    lines.append('    version = "1.0"')
    if name in {"lspyreq", "lsnested"}:
        lines.append('    package_type = "python-require"')
    if python_requires:
        lines.append(f'    python_requires = "{python_requires}"')
    if requires:
        lines.append(f"    requires = {list(requires)!r}")
    if name == "lsroot":
        lines.extend(
            ['    tool_requires = "lstools/1.0"', '    test_requires = "lstests/1.0"']
        )
    (skill_dir / "guide.txt").write_text(skill, encoding="utf-8")
    lines.append('    exports = ".agents/*"')
    (folder / "conanfile.py").write_text("\n".join(lines) + "\n", encoding="utf-8")


def run(
    args: list[str], *, cwd: Path, env: dict[str, str], expect: int = 0
) -> subprocess.CompletedProcess[str]:
    result = subprocess.run(
        args, cwd=cwd, env=env, capture_output=True, text=True, check=False
    )
    assert result.returncode == expect, (
        f"{args} exited {result.returncode}, expected {expect}\n"
        f"stdout:\n{result.stdout}\nstderr:\n{result.stderr}"
    )
    return result


@pytest.fixture(scope="module")
def conan_env(tmp_path_factory: pytest.TempPathFactory) -> dict[str, str]:
    tmp_path = tmp_path_factory.mktemp("exports")
    conan = shutil.which("conan")
    assert conan, "conan 2 executable not found on PATH"
    env = {**os.environ, "CONAN_HOME": str(tmp_path / "conan-home")}
    profiles = Path(env["CONAN_HOME"]) / "profiles"
    profiles.mkdir(parents=True)
    (profiles / "default").write_text(PROFILE, encoding="utf-8")
    for name in RECIPES:
        folder = tmp_path / "recipes" / name
        write_recipe(folder, name)
        result = run(
            [conan, "export", str(folder), "--format=json"], cwd=tmp_path, env=env
        )
        if name == "lsroot":
            env["LS_ROOT_REF"] = json.loads(result.stdout)["reference"]
    return env


@pytest.fixture
def project(tmp_path: Path) -> Path:
    project = tmp_path / "project"
    write_recipe(project, "lsroot")
    shutil.rmtree(project / ".agents")
    return project


@pytest.fixture(params=["python", "npm"])
def cli(request: pytest.FixtureRequest) -> list[str]:
    if request.param == "python":
        return [sys.executable, "-m", "library_skills"]
    assert NODE_CLI.is_file(), f"{NODE_CLI} missing; run `npm run build` first"
    return ["node", str(NODE_CLI)]


def conan_flags(env: dict[str, str]) -> list[str]:
    return ["--conan", "--conan-root-ref", env["LS_ROOT_REF"], "--all"]


def installed_names(project: Path) -> set[str]:
    skills_dir = project / ".agents" / "skills"
    return (
        {path.name for path in skills_dir.iterdir()} if skills_dir.exists() else set()
    )


def test_scan_lists_only_root_graph(
    cli: list[str], conan_env: dict[str, str], project: Path
) -> None:
    result = run([*cli, "scan", "--conan", "--json"], cwd=project, env=conan_env)
    names = {skill["name"] for skill in json.loads(result.stdout)["skills"]}
    assert names == DIRECT


def test_copy_install_check_and_cleanup(
    cli: list[str], conan_env: dict[str, str], project: Path
) -> None:
    run([*cli, *conan_flags(conan_env), "--yes", "--copy"], cwd=project, env=conan_env)
    assert installed_names(project) == GRAPH_SKILLS
    for name in GRAPH_SKILLS:
        skill_md = project / ".agents" / "skills" / name / "SKILL.md"
        assert skill_md.is_file()
        assert (skill_md.parent / "guide.txt").read_text() == name
        assert not skill_md.parent.is_symlink()

    run([*cli, "--yes"], cwd=project, env=conan_env)
    assert installed_names(project) == GRAPH_SKILLS


def test_symlink_install_records_provenance(
    cli: list[str], conan_env: dict[str, str], project: Path
) -> None:
    run([*cli, *conan_flags(conan_env), "--yes"], cwd=project, env=conan_env)
    run([*cli, *conan_flags(conan_env), "--check"], cwd=project, env=conan_env)
    run([*cli, "--yes"], cwd=project, env=conan_env)
    provenance = json.loads((project / PROVENANCE_FILE).read_text(encoding="utf-8"))
    assert set(provenance) == {f".agents/skills/{name}" for name in GRAPH_SKILLS}
    for link, target in provenance.items():
        assert "\\" not in link
        assert Path(target).is_absolute()
        assert str(Path(target)) == target
        assert (project / link).resolve() == Path(target).resolve()
        assert (Path(target) / "SKILL.md").is_file()


def test_missing_root_recipe_fails_without_mutation(
    cli: list[str], conan_env: dict[str, str], project: Path
) -> None:
    run(
        [
            *cli,
            "--conan",
            "--conan-root-ref",
            "lsroot/1.0#" + "0" * 32,
            "--yes",
            "--all",
        ],
        cwd=project,
        env=conan_env,
        expect=1,
    )
    assert not (project / ".agents").exists()


def test_lockfile_profiles_and_settings_are_forwarded(
    cli: list[str], conan_env: dict[str, str], project: Path, tmp_path: Path
) -> None:
    conan = shutil.which("conan")
    assert conan
    profile = tmp_path / "profile.txt"
    profile.write_text(PROFILE, encoding="utf-8")
    lockfile = tmp_path / "conan.lock"
    run(
        [
            conan,
            "lock",
            "create",
            str(project),
            "--no-remote",
            f"--lockfile-out={lockfile}",
            f"--profile:host={profile}",
            f"--profile:build={profile}",
        ],
        cwd=tmp_path,
        env=conan_env,
    )
    result = run(
        [
            *cli,
            "scan",
            *conan_flags(conan_env),
            "--conan-lockfile",
            str(lockfile),
            "--conan-profile-host",
            str(profile),
            "--conan-profile-build",
            str(profile),
            "--conan-setting-host",
            "build_type=Release",
            "--conan-setting-build",
            "build_type=Release",
            "--json",
        ],
        cwd=project,
        env=conan_env,
    )
    names = {skill["name"] for skill in json.loads(result.stdout)["skills"]}
    assert names == GRAPH_SKILLS
