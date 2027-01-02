import csv
import json
import os
import re
from collections.abc import Iterable, Iterator
from dataclasses import dataclass, field, replace
from email.parser import Parser
from pathlib import Path, PurePosixPath
from urllib.parse import urlparse
from urllib.request import url2pathname

import yaml


@dataclass(frozen=True)
class Skill:
    """A discovered agent skill."""

    name: str
    description: str
    path: Path
    package_name: str
    skill_dir: Path
    package_version: str = ""
    conan_ref: str | None = None


@dataclass
class ScanResult:
    """Result of scanning for skills."""

    skills: list[Skill] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    environment_path: Path | None = None
    # An empty set records an installed package with no include declaration.
    config_paths: dict[str, set[Path]] = field(default_factory=dict)


_SKILL_NAME_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$")
_CONFIG_PATH = ".agents/library-skills.json"


def _read_package_includes(path: Path, warnings: list[str]) -> set[str]:
    try:
        config = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        warnings.append(f"{path}: could not read config ({exc})")
        return set()

    if not isinstance(config, dict):
        warnings.append(f"{path}: expected a JSON object")
        return set()
    include = config.get("include", [])
    if not isinstance(include, list) or not all(
        isinstance(name, str) and name.strip() for name in include
    ):
        warnings.append(f"{path}: 'include' must be a list of package names")
        return set()
    return {name.strip() for name in include}


def scan_python_distributions(site_packages: Path) -> ScanResult:
    """Scan target environment distribution metadata for bundled skills."""
    result = ScanResult()
    seen_skill_dirs: set[Path] = set()

    if not site_packages.is_dir():
        result.warnings.append(f"Site-packages directory not found: {site_packages}")
        return result

    for dist_info in sorted(site_packages.glob("*.dist-info")):
        if not dist_info.is_dir():
            continue

        dist = _read_distribution_info(dist_info)
        if dist is None:
            result.warnings.append(
                f"Skipping invalid distribution metadata: {dist_info}"
            )
            continue

        config_paths: set[Path] = set()
        found = _scan_distribution_records(
            site_packages=site_packages,
            dist_info=dist_info,
            package_name=dist.name,
            package_version=dist.version,
            seen_skill_dirs=seen_skill_dirs,
            config_paths=config_paths,
        )
        result.skills.extend(found.skills)
        result.warnings.extend(found.warnings)

        if found.skills and config_paths:
            source_root = None
        else:
            source_root = _read_editable_source_root(dist_info)
        if source_root is not None:
            agents_dirs = list(_editable_agents_dirs(source_root, site_packages))
            if not found.skills:
                fallback = _scan_editable_skills(
                    source_root=source_root,
                    agents_dirs=agents_dirs,
                    site_packages=site_packages,
                    package_name=dist.name,
                    package_version=dist.version,
                    seen_skill_dirs=seen_skill_dirs,
                )
                result.skills.extend(fallback.skills)
                result.warnings.extend(fallback.warnings)
            if not config_paths:
                for agents in agents_dirs:
                    config = agents / "library-skills.json"
                    if config.is_file() and _is_owned_editable_path(
                        config.resolve(), source_root, site_packages
                    ):
                        config_paths.add(config)
        result.config_paths.setdefault(dist.name, set()).update(config_paths)

    return result


def scan_node_packages(node_modules: Path) -> ScanResult:
    """Scan Node.js packages in node_modules for bundled skills."""
    result = ScanResult()
    by_source: dict[Path, Skill | None] = {}

    if not node_modules.is_dir():
        result.warnings.append(f"node_modules directory not found: {node_modules}")
        return result

    for package_root in _iter_node_package_roots(node_modules):
        package_info = _read_node_package_info(package_root)
        if package_info is None:
            result.warnings.append(f"Skipping invalid package metadata: {package_root}")
            continue

        package_name = package_root.relative_to(node_modules).as_posix()
        configs = result.config_paths.setdefault(package_name, set())
        config_path = package_root / _CONFIG_PATH
        if config_path.is_file():
            configs.add(config_path)

        for skill_md in sorted(package_root.glob(".agents/skills/*/SKILL.md")):
            skill_dir = skill_md.parent.resolve()
            if skill_dir in by_source:
                existing = by_source[skill_dir]
                if existing and existing.package_name != package_name:
                    result.skills.append(
                        replace(
                            existing,
                            package_name=package_name,
                            package_version=package_info.version,
                        )
                    )
                continue

            skill, warning = _load_skill(
                skill_dir=skill_dir,
                skill_md=skill_md.resolve(),
                package_name=package_name,
                package_version=package_info.version,
            )
            by_source[skill_dir] = skill
            if skill:
                result.skills.append(skill)
            elif warning:
                result.warnings.append(warning)

    return result


def scan_conan_exports(exports: Iterable[tuple[str, Path]]) -> ScanResult:
    """Scan Conan recipe export directories for bundled skills.

    Each entry is an exact Conan reference and its recipe export directory.
    """
    result = ScanResult()
    for ref, export_dir in exports:
        name, version = _split_conan_ref(ref)
        skills_dir = export_dir / ".agents" / "skills"
        if not skills_dir.is_dir():
            continue
        for skill_md in sorted(skills_dir.glob("*/SKILL.md")):
            skill, warning = _load_skill(
                skill_dir=skill_md.parent.resolve(),
                skill_md=skill_md.resolve(),
                package_name=name,
                package_version=version,
            )
            if skill:
                result.skills.append(replace(skill, conan_ref=ref))
            elif warning:
                result.warnings.append(warning)
    return result


def _split_conan_ref(ref: str) -> tuple[str, str]:
    base = ref.split("#", 1)[0].split("@", 1)[0]
    name, _, version = base.partition("/")
    return name, version


def _iter_node_package_roots(node_modules: Path) -> list[Path]:
    package_roots: list[Path] = []
    for entry in sorted(node_modules.iterdir()):
        if not entry.is_dir():
            continue
        if entry.name.startswith("."):
            continue
        if entry.name.startswith("@"):
            package_roots.extend(
                child for child in sorted(entry.iterdir()) if child.is_dir()
            )
        else:
            package_roots.append(entry)
    return package_roots


@dataclass(frozen=True)
class _DistributionInfo:
    name: str
    version: str


_PackageInfo = _DistributionInfo


def _read_node_package_info(package_root: Path) -> _PackageInfo | None:
    package_json = package_root / "package.json"
    try:
        data = json.loads(package_json.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None

    if not isinstance(data, dict):
        return None
    name = data.get("name")
    if not isinstance(name, str) or not name:
        return None
    version = data.get("version")
    return _PackageInfo(name=name, version=version if isinstance(version, str) else "")


def _read_distribution_info(dist_info: Path) -> _DistributionInfo | None:
    metadata_path = dist_info / "METADATA"
    try:
        metadata_text = metadata_path.read_text(encoding="utf-8")
    except OSError:
        return None

    metadata = Parser().parsestr(metadata_text)
    name = metadata.get("Name")
    if not name:
        return None
    return _DistributionInfo(name=name, version=metadata.get("Version", ""))


def _scan_distribution_records(
    *,
    site_packages: Path,
    dist_info: Path,
    package_name: str,
    package_version: str,
    seen_skill_dirs: set[Path],
    config_paths: set[Path],
) -> ScanResult:
    result = ScanResult()
    record_path = dist_info / "RECORD"
    try:
        record_file = record_path.open(encoding="utf-8", newline="")
    except OSError:
        return result

    with record_file:
        for row in csv.reader(record_file):
            if not row:
                continue
            installed_path = row[0]
            if installed_path == _CONFIG_PATH or installed_path.endswith(
                "/" + _CONFIG_PATH
            ):
                config_paths.add(site_packages / installed_path)
                continue
            if not _is_skill_file_record(installed_path):
                continue

            skill_md = (site_packages / installed_path).resolve()
            skill_dir = skill_md.parent
            if skill_dir in seen_skill_dirs:
                continue
            seen_skill_dirs.add(skill_dir)

            skill, warning = _load_skill(
                skill_dir=skill_dir,
                skill_md=skill_md,
                package_name=package_name,
                package_version=package_version,
            )
            if skill:
                result.skills.append(skill)
            elif warning:
                result.warnings.append(warning)

    return result


def _is_skill_file_record(installed_path: str) -> bool:
    parts = PurePosixPath(installed_path).parts
    for index, part in enumerate(parts):
        if part != ".agents":
            continue
        if (
            len(parts) > index + 3
            and parts[index + 1] == "skills"
            and parts[-1] == "SKILL.md"
        ):
            return True
    return False


def _editable_agents_dirs(source_root: Path, site_packages: Path) -> Iterator[Path]:
    for root, dirs, _files in os.walk(source_root):
        directory = Path(root)
        # A checkout can also contain workspace members and their dependencies.
        if directory != source_root and (
            directory == site_packages
            or (directory / "pyproject.toml").is_file()
            or (directory / "pyvenv.cfg").is_file()
        ):
            dirs.clear()
            continue
        if ".agents" in dirs:
            yield directory / ".agents"
        dirs[:] = [
            name for name in dirs if not name.startswith(".") and name != "node_modules"
        ]


def _is_owned_editable_path(
    resolved_path: Path, source_root: Path, site_packages: Path
) -> bool:
    return resolved_path.is_relative_to(
        source_root
    ) and not resolved_path.is_relative_to(site_packages.resolve())


def _scan_editable_skills(
    *,
    source_root: Path,
    agents_dirs: list[Path],
    site_packages: Path,
    package_name: str,
    package_version: str,
    seen_skill_dirs: set[Path],
) -> ScanResult:
    result = ScanResult()

    for skill_md in sorted(
        path for agents in agents_dirs for path in agents.glob("skills/*/SKILL.md")
    ):
        resolved_skill_md = skill_md.resolve()
        if not _is_owned_editable_path(resolved_skill_md, source_root, site_packages):
            continue

        skill_dir = resolved_skill_md.parent
        if skill_dir in seen_skill_dirs:
            continue
        seen_skill_dirs.add(skill_dir)

        skill, warning = _load_skill(
            skill_dir=skill_dir,
            skill_md=resolved_skill_md,
            package_name=package_name,
            package_version=package_version,
        )
        if skill:
            result.skills.append(skill)
        elif warning:
            result.warnings.append(warning)

    return result


def _read_editable_source_root(dist_info: Path) -> Path | None:
    direct_url_path = dist_info / "direct_url.json"
    try:
        data = json.loads(direct_url_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None

    if not isinstance(data, dict):
        return None

    dir_info = data.get("dir_info")
    if not isinstance(dir_info, dict) or dir_info.get("editable") is not True:
        return None

    url = data.get("url")
    if not isinstance(url, str):
        return None

    parsed = urlparse(url)
    if parsed.scheme != "file":
        return None

    # Windows file URLs use /C:/... paths; url2pathname converts them to C:\...
    source_root = Path(url2pathname(parsed.path)).resolve()
    if source_root.is_dir():
        return source_root
    return None


def _load_skill(
    *,
    skill_dir: Path,
    skill_md: Path,
    package_name: str,
    package_version: str,
) -> tuple[Skill | None, str | None]:
    metadata, warning = _parse_skill_frontmatter(skill_md)
    if warning:
        return None, f"{skill_md}: {warning}"

    name = metadata.get("name", "")
    description = metadata.get("description", "")
    validation_error = _validate_skill_metadata(
        name=name,
        description=description,
        parent_dir_name=skill_dir.name,
    )
    if validation_error:
        return None, f"{skill_md}: {validation_error}"

    return (
        Skill(
            name=name,
            description=description,
            path=skill_md,
            package_name=package_name,
            package_version=package_version,
            skill_dir=skill_dir,
        ),
        None,
    )


def _parse_skill_frontmatter(skill_md: Path) -> tuple[dict[str, str], str | None]:
    try:
        text = skill_md.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as e:
        return {}, f"could not read SKILL.md ({e})"

    if not text.startswith("---"):
        return {}, "missing YAML frontmatter"

    end = text.find("\n---", 3)
    if end == -1:
        return {}, "unterminated YAML frontmatter"

    frontmatter = text[3:end]
    try:
        parsed = yaml.safe_load(frontmatter)
    except yaml.YAMLError as e:
        return {}, f"invalid YAML frontmatter ({e})"

    if parsed is None:
        parsed = {}

    if not isinstance(parsed, dict):
        return {}, "YAML frontmatter must be a mapping"

    metadata: dict[str, str] = {}
    for key in ("name", "description"):
        value = parsed.get(key)
        if isinstance(value, str):
            metadata[key] = value.strip()

    return metadata, None


def _validate_skill_metadata(
    *,
    name: str,
    description: str,
    parent_dir_name: str,
) -> str | None:
    if not name:
        return "missing required 'name' field"
    if not _SKILL_NAME_RE.fullmatch(name) or "--" in name:
        return "invalid 'name' field; use lowercase letters, numbers, and hyphens only"
    if name != parent_dir_name:
        return f"'name' field must match parent directory name ({parent_dir_name})"
    if not description:
        return "missing required 'description' field"
    if len(description) > 1024:
        return "'description' field must be at most 1024 characters"
    return None


def _normalize_package_name(name: str) -> str:
    """Normalize a Python package name (PEP 503)."""
    return re.sub(r"[-_.]+", "-", name).lower()
