import json
import os
import shutil
from dataclasses import dataclass, field
from importlib import metadata, resources
from pathlib import Path
from tempfile import TemporaryDirectory

from .scanner import Skill

UNIVERSAL_SKILLS_DIR = ".agents/skills"
CLAUDE_SKILLS_DIR = ".claude/skills"
TOOL_SKILL_NAME = "library-skills"
TOOL_SKILL_MARKER = ".library-skills.json"
TOOL_SKILL_KIND = "tool-skill"


@dataclass(frozen=True)
class InstallTarget:
    """A project-level skill installation target."""

    name: str
    path: Path


@dataclass(frozen=True)
class InstalledSkill:
    """A skill directory found in an installation target."""

    name: str
    type: str
    path: Path
    target: Path | None = None
    has_skill_md: bool = False


@dataclass(frozen=True)
class ToolSkillStatus:
    """Status for the copied Library Skills tool skill in a target."""

    target: InstallTarget
    path: Path
    status: str


def get_target_dirs(
    project_root: Path, *, include_claude: bool = False
) -> list[InstallTarget]:
    """Get project-level target directories.

    The universal .agents/skills target is always included. Claude-compatible
    installs are additional and never replace the universal target.
    """
    targets = [
        InstallTarget(name="universal", path=project_root / UNIVERSAL_SKILLS_DIR)
    ]
    if include_claude:
        targets.append(
            InstallTarget(
                name="claude-compatible", path=project_root / CLAUDE_SKILLS_DIR
            )
        )
    return targets


def get_all_target_dirs(project_root: Path) -> list[InstallTarget]:
    """Get all supported project-level target directories."""
    return get_target_dirs(project_root, include_claude=True)


def get_default_install_target_dirs(project_root: Path) -> list[InstallTarget]:
    """Get interactive install target defaults from project state.

    Parent directories are enough to signal that the project uses a target. When
    neither target is present, prefer the universal .agents/skills target.
    """
    targets = get_all_target_dirs(project_root)
    by_name = {target.name: target for target in targets}
    selected: list[InstallTarget] = []

    if (project_root / ".agents").exists():
        selected.append(by_name["universal"])
    if (project_root / ".claude").exists():
        selected.append(by_name["claude-compatible"])

    if not selected:
        selected.append(by_name["universal"])
    return selected


def get_existing_target_dirs(
    project_root: Path, *, include_claude: bool = False
) -> list[InstallTarget]:
    """Get targets to inspect for existing installed skills.

    Without explicit Claude compatibility, this only returns concrete skills
    directories that already exist. With include_claude, preserve the legacy
    explicit behavior of managing both known targets.
    """
    if include_claude:
        return get_target_dirs(project_root, include_claude=True)
    return [
        target for target in get_all_target_dirs(project_root) if target.path.is_dir()
    ]


class InstallError(Exception):
    """Raised when a skill cannot be installed safely."""


class ToolSkillError(Exception):
    """Raised when the tool skill cannot be managed safely."""


class ConanLinkError(Exception):
    """Raised when the Conan link provenance record cannot be used safely."""


CONAN_LINKS_FILE = ".agents/.library-skills-conan.json"


def _link_target(link: Path) -> str:
    return os.path.abspath(os.path.join(link.parent, os.readlink(link)))


@dataclass
class ConanLinks:
    """Provenance for symlinks created from Conan packages.

    The record is a flat JSON object mapping project-relative link paths
    (with / separators) to absolute target paths.
    """

    project_root: Path
    path: Path
    links: dict[str, str]
    _loaded: dict[str, str] = field(default_factory=dict)

    @classmethod
    def load(cls, project_root: Path) -> "ConanLinks":
        path = project_root / CONAN_LINKS_FILE
        if not path.exists():
            return cls(project_root=project_root, path=path, links={})
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError) as e:
            raise ConanLinkError(f"Cannot read {path}: {e}") from e
        if not isinstance(data, dict) or not all(
            isinstance(key, str) and isinstance(value, str)
            for key, value in data.items()
        ):
            raise ConanLinkError(f"Invalid Conan link record: {path}")
        return cls(
            project_root=project_root,
            path=path,
            links=dict(data),
            _loaded=dict(data),
        )

    def _key(self, link: Path) -> str:
        return link.relative_to(self.project_root).as_posix()

    def owns(self, link: Path) -> bool:
        """Return True if link is a symlink still pointing where Conan put it."""
        key = self._key(link)
        return (
            key in self.links
            and link.is_symlink()
            and _link_target(link) == self.links[key]
        )

    def record(self, link: Path) -> None:
        self.links[self._key(link)] = _link_target(link)

    def forget(self, link: Path) -> None:
        self.links.pop(self._key(link), None)

    def save(self) -> None:
        """Write the record, dropping entries whose symlink no longer exists."""
        self.links = {
            key: value
            for key, value in self.links.items()
            if (self.project_root / key).is_symlink()
        }
        if self.links == self._loaded:
            return
        if not self.links:
            if self.path.exists():
                self.path.unlink()
            return
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.path.write_text(
            json.dumps(dict(sorted(self.links.items())), indent=2) + "\n",
            encoding="utf-8",
        )
        self._loaded = dict(self.links)


def install_skill(
    skill: Skill,
    target_dir: Path,
    *,
    copy: bool = False,
) -> Path:
    """Install a single skill to the target directory.

    Returns the path to the installed skill directory.
    """
    dest = target_dir / skill.name
    source = skill.skill_dir.resolve()

    if dest.exists() or dest.is_symlink():
        if dest.is_symlink():
            dest.unlink()
        elif dest.is_file():
            raise InstallError(f"Cannot overwrite non-symlink file: {dest}")
        elif dest.is_dir():
            raise InstallError(f"Cannot overwrite non-symlink directory: {dest}")

    dest.parent.mkdir(parents=True, exist_ok=True)

    if copy:
        shutil.copytree(source, dest)
    else:
        link_target = _get_symlink_target(source=source, dest=dest)
        try:
            dest.symlink_to(link_target, target_is_directory=True)
        except OSError as e:
            raise InstallError(
                f"Could not create symlink: {e}. "
                "Use --copy if your system does not support symlinks."
            ) from e

    return dest


def _get_symlink_target(*, source: Path, dest: Path) -> Path | str:
    try:
        return os.path.relpath(source, start=dest.parent.resolve())
    except ValueError:
        return source


def uninstall_skill(skill_name: str, target_dir: Path) -> bool:
    """Remove an installed symlink. Returns True if something was removed."""
    dest = target_dir / skill_name
    if dest.is_symlink():
        dest.unlink()
        return True
    return False


def get_tool_skill_template() -> str:
    """Return the bundled Library Skills tool skill template."""
    return (
        resources.files("library_skills.tool_skill")
        .joinpath("SKILL.md")
        .read_text(encoding="utf-8")
    )


def get_tool_skill_version() -> str:
    """Return the installed library-skills package version for marker metadata."""
    try:
        return metadata.version("library-skills")
    except metadata.PackageNotFoundError:
        return "0.0.0"


def inspect_tool_skill(target_dir: Path) -> ToolSkillStatus:
    """Inspect the copied tool skill status for a target directory."""
    target = _target_for_path(target_dir)
    dest = target_dir / TOOL_SKILL_NAME
    marker = dest / TOOL_SKILL_MARKER
    skill_md = dest / "SKILL.md"

    if not dest.exists() and not dest.is_symlink():
        return ToolSkillStatus(target=target, path=dest, status="tool skill: missing")

    if dest.is_symlink() or not dest.is_dir():
        return ToolSkillStatus(
            target=target,
            path=dest,
            status="tool skill: blocked by hand-authored directory",
        )

    if not _is_managed_tool_skill_marker(marker):
        return ToolSkillStatus(
            target=target,
            path=dest,
            status="tool skill: invalid marker"
            if marker.exists()
            else "tool skill: blocked by hand-authored directory",
        )

    if not skill_md.is_file():
        return ToolSkillStatus(target=target, path=dest, status="tool skill: stale")

    try:
        current = skill_md.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        return ToolSkillStatus(target=target, path=dest, status="tool skill: stale")

    status = (
        "tool skill: up to date"
        if current == get_tool_skill_template()
        else "tool skill: stale"
    )
    return ToolSkillStatus(target=target, path=dest, status=status)


def install_tool_skill(target_dir: Path) -> Path:
    """Install or update the copied Library Skills tool skill in a target."""
    status = inspect_tool_skill(target_dir)
    if status.status in {
        "tool skill: blocked by hand-authored directory",
        "tool skill: invalid marker",
    }:
        raise ToolSkillError(f"Cannot overwrite {status.status}: {status.path}")

    dest = target_dir / TOOL_SKILL_NAME
    dest.mkdir(parents=True, exist_ok=True)
    marker = {"kind": TOOL_SKILL_KIND, "version": get_tool_skill_version()}
    with TemporaryDirectory(dir=dest) as work_dir:
        staged = Path(work_dir)
        (staged / "SKILL.md").write_text(get_tool_skill_template(), encoding="utf-8")
        (staged / TOOL_SKILL_MARKER).write_text(
            json.dumps(marker, indent=2) + "\n", encoding="utf-8"
        )
        (staged / TOOL_SKILL_MARKER).replace(dest / TOOL_SKILL_MARKER)
        (staged / "SKILL.md").replace(dest / "SKILL.md")
    return dest


def _target_for_path(target_dir: Path) -> InstallTarget:
    if target_dir.as_posix().endswith(CLAUDE_SKILLS_DIR):
        return InstallTarget(name="claude-compatible", path=target_dir)
    return InstallTarget(name="universal", path=target_dir)


def _is_managed_tool_skill_marker(marker: Path) -> bool:
    try:
        data = json.loads(marker.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return False
    return isinstance(data, dict) and data.get("kind") == TOOL_SKILL_KIND


def list_installed_skills(target_dir: Path) -> list[InstalledSkill]:
    """List skills currently installed in the target directory."""
    results: list[InstalledSkill] = []

    if not target_dir.is_dir():
        return results

    for child in sorted(target_dir.iterdir()):
        if not child.is_dir() and not child.is_symlink():
            continue
        skill_md = child / "SKILL.md"
        if child.is_symlink():
            install_type = "symlink"
            target = child.resolve()
        else:
            install_type = "directory"
            target = None

        results.append(
            InstalledSkill(
                name=child.name,
                type=install_type,
                path=child,
                target=target,
                has_skill_md=skill_md.is_file(),
            )
        )

    return results
