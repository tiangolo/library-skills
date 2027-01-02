import json
from collections import Counter
from dataclasses import dataclass
from pathlib import Path
from typing import Annotated

import typer
from rich.text import Text
from rich_toolkit import RichToolkit
from rich_toolkit.menu import Menu, Option

from . import ui
from .deps import (
    get_node_workspace_top_level_deps,
    get_workspace_top_level_deps,
)
from .includes import PackageTree
from .installer import (
    TOOL_SKILL_MARKER,
    TOOL_SKILL_NAME,
    ConanLinkError,
    ConanLinks,
    InstallError,
    InstallTarget,
    ToolSkillError,
    ToolSkillStatus,
    get_all_target_dirs,
    get_default_install_target_dirs,
    get_existing_target_dirs,
    get_target_dirs,
    inspect_tool_skill,
    install_skill,
    install_tool_skill,
    list_installed_skills,
    uninstall_skill,
)
from .picker import select_skills
from .python_env import (
    find_node_modules,
    find_project_root,
    find_venv,
    get_site_packages_dir,
)
from .scanner import (
    ScanResult,
    Skill,
    scan_conan_exports,
    scan_node_packages,
    scan_python_distributions,
)
from .workspace import (
    NodeWorkspace,
    UvWorkspace,
    find_node_workspace,
    find_uv_workspace,
    node_workspace_dependency_files,
    workspace_dependency_files,
)

console = ui.console

app = typer.Typer(
    name="library-skills",
    help="Discover and reconcile agent skills from installed library packages.",
    invoke_without_command=True,
)


@dataclass(frozen=True)
class ProjectContext:
    cwd: Path
    project_root: Path
    target_environment: Path | None
    site_packages_dir: Path | None
    node_modules_dir: Path | None
    environment_warnings: tuple[str, ...] = ()
    workspace: UvWorkspace | None = None
    node_workspace: NodeWorkspace | None = None
    workspace_dependency_files: tuple[Path, ...] = ()
    node_workspace_dependency_files: tuple[Path, ...] = ()
    dependency_files: tuple[Path, ...] = ()


@dataclass(frozen=True)
class InstalledStatus:
    target: InstallTarget
    name: str
    type: str
    path: Path
    target_path: Path | None
    status: str
    skill: Skill | None = None


CONAN_PRESERVED = "conan (preserved)"


@dataclass(frozen=True)
class ConanSelection:
    enabled: bool = False
    root_ref: str | None = None
    args: tuple[str, ...] = ()


def _conan_selection(
    *,
    enabled: bool,
    root_ref: str | None,
    profile_host: list[str] | None,
    profile_build: list[str] | None,
    settings_host: list[str] | None,
    settings_build: list[str] | None,
    options_host: list[str] | None,
    options_build: list[str] | None,
    lockfile: str | None,
) -> ConanSelection:
    conan_values = (
        root_ref,
        profile_host,
        profile_build,
        settings_host,
        settings_build,
        options_host,
        options_build,
        lockfile,
    )
    if not enabled:
        if any(conan_values):
            raise typer.BadParameter("Conan options require --conan.")
        return ConanSelection()

    args: list[str] = []
    forwarded = (
        ("--profile:host", profile_host),
        ("--profile:build", profile_build),
        ("--settings:host", settings_host),
        ("--settings:build", settings_build),
        ("--options:host", options_host),
        ("--options:build", options_build),
    )
    for flag, values in forwarded:
        args.extend(f"{flag}={value}" for value in values or [])
    if lockfile:
        args.append(f"--lockfile={lockfile}")
    return ConanSelection(enabled=True, root_ref=root_ref, args=tuple(args))


def _load_conan_links(project_root: Path) -> ConanLinks:
    try:
        return ConanLinks.load(project_root)
    except ConanLinkError as e:
        ui.print_error(str(e), console=console)
        raise typer.Exit(1) from e


def _sync_conan_link(
    links: ConanLinks, dest: Path, skill: Skill, *, copy: bool = False
) -> None:
    if skill.conan_ref is not None and not copy:
        links.record(dest)
    else:
        links.forget(dest)


def _get_rich_toolkit() -> RichToolkit:
    return ui.get_toolkit(console=console)


def _get_project_context(cwd: Path | None = None) -> ProjectContext:
    cwd = cwd or Path.cwd()
    workspace = find_uv_workspace(cwd)
    node_workspace = find_node_workspace(cwd)
    project_root = (
        workspace.root
        if workspace is not None
        else node_workspace.root
        if node_workspace is not None
        else find_project_root(cwd) or cwd
    )
    workspace_files = (
        tuple(workspace_dependency_files(workspace)) if workspace is not None else ()
    )
    node_workspace_files = (
        tuple(node_workspace_dependency_files(node_workspace))
        if node_workspace is not None
        else ()
    )
    environment_warnings: list[str] = []
    target_environment = find_venv(cwd, warnings=environment_warnings)
    site_packages_dir = (
        get_site_packages_dir(target_environment) if target_environment else None
    )
    node_modules_dir = find_node_modules(cwd)
    return ProjectContext(
        cwd=cwd,
        project_root=project_root,
        target_environment=target_environment,
        environment_warnings=tuple(environment_warnings),
        site_packages_dir=site_packages_dir,
        node_modules_dir=node_modules_dir,
        workspace=workspace,
        node_workspace=node_workspace,
        workspace_dependency_files=workspace_files,
        node_workspace_dependency_files=node_workspace_files,
        dependency_files=workspace_files + node_workspace_files,
    )


@dataclass
class ProjectScan:
    tree: PackageTree
    skills: list[Skill]
    candidates: list[Skill]
    warnings: list[str]


def _scan_conan(
    context: ProjectContext, conan: ConanSelection, *, include_all: bool
) -> ScanResult:
    if not conan.enabled:
        return ScanResult()
    # Imported lazily so the CLI keeps working when Conan is never requested.
    from .conan import discover

    try:
        exports = discover(
            context.project_root,
            root_ref=conan.root_ref,
            args=list(conan.args),
            include_all=include_all,
        )
    except ValueError as e:
        ui.print_error(f"Conan discovery failed: {e}", console=console)
        raise typer.Exit(1) from e
    return scan_conan_exports(exports)


def _scan_context(
    context: ProjectContext,
    *,
    include_all: bool = False,
    conan: ConanSelection = ConanSelection(),
) -> ProjectScan:
    if context.workspace is not None or context.node_workspace is not None:
        pyprojects = list(context.workspace_dependency_files)
        package_json_files = list(context.node_workspace_dependency_files)
    else:
        pyprojects = [context.project_root / "pyproject.toml"]
        package_json_files = [context.project_root / "package.json"]
    python_deps = get_workspace_top_level_deps(pyprojects)
    node_deps = get_node_workspace_top_level_deps(package_json_files, normalize=False)
    tree = PackageTree()
    python = ScanResult()
    if context.site_packages_dir is not None:
        python = scan_python_distributions(context.site_packages_dir)
        tree.resolve(python, python_deps or set(), "python")
    warnings = [*context.environment_warnings, *python.warnings]
    if context.workspace and context.workspace.current_member is not None:
        member_venv = context.workspace.current_member / ".venv"
        if member_venv.exists():
            warnings.append(
                f"Ignoring member-local .venv in uv workspace: {member_venv}"
            )
    node = ScanResult()
    if context.node_modules_dir is not None:
        node = scan_node_packages(context.node_modules_dir)
        tree.resolve(node, node_deps or set(), "npm")
        warnings.extend(node.warnings)
    if (
        not conan.enabled
        and context.site_packages_dir is None
        and context.node_modules_dir is None
    ):
        warnings.append(
            "No target Python environment with site-packages or node_modules was "
            "found. Run from a project root after installing dependencies, for "
            "example with 'uv sync' for Python or 'npm install' for Node.js."
        )

    conan_result = _scan_conan(context, conan, include_all=include_all)
    warnings.extend(conan_result.warnings)
    tree.add_direct(conan_result.skills, "conan")

    skills = tree.unique_skills(python.skills + node.skills) + conan_result.skills
    candidates = skills
    if not include_all and (python_deps is not None or node_deps is not None):
        candidates = [skill for skill in skills if tree.owners[skill] in tree.roots]
    return ProjectScan(
        tree=tree, skills=skills, candidates=candidates, warnings=warnings
    )


def _print_warnings(warnings: list[str]) -> None:
    ui.print_warnings(warnings, console=console)


def _display_path(path: Path | None, project_root: Path) -> str:
    if path is None:
        return ""
    absolute_path = path if path.is_absolute() else Path.cwd() / path
    try:
        return str(absolute_path.relative_to(project_root.resolve()))
    except ValueError:
        return str(path)


def _target_prompt_name(target: InstallTarget) -> str:
    if target.name == "universal":
        return "Agents (.agents/skills)"
    if target.name == "claude-compatible":
        return "Claude Code (.claude/skills)"
    return target.name


def _target_short_name(target: InstallTarget) -> str:
    if target.name == "universal":
        return "Agents"
    if target.name == "claude-compatible":
        return "Claude Code"
    return target.name


def _print_context(context: ProjectContext) -> None:
    rows = [("Project root", str(context.project_root))]
    if context.workspace is not None:
        rows.append(("Workspace root", str(context.workspace.root)))
        if context.workspace.current_member is not None:
            rows.append(("Workspace member", str(context.workspace.current_member)))
    elif context.node_workspace is not None:
        rows.append(("Workspace root", str(context.node_workspace.root)))
        if context.node_workspace.current_member is not None:
            rows.append(
                ("Workspace member", str(context.node_workspace.current_member))
            )
    if context.target_environment:
        rows.append(
            (
                "Target Python environment",
                _display_path(context.target_environment, context.project_root),
            )
        )
    else:
        rows.append(("Target Python environment", "not found"))
    if context.site_packages_dir:
        rows.append(
            (
                "Site-packages",
                _display_path(context.site_packages_dir, context.project_root),
            )
        )
    if context.node_modules_dir:
        rows.append(
            (
                "node_modules",
                _display_path(context.node_modules_dir, context.project_root),
            )
        )
    ui.print_title("context", console=console)
    ui.print_table(ui.context_table(rows), console=console)


def _print_skills_table(skills: list[Skill], tree: PackageTree) -> None:
    """Print a formatted table of discovered skills."""
    if tree.includers:
        for depth, label, skill in tree.rows(skills, show_missing=True):
            line = Text("  " * depth)
            line.append(label, style="bold")
            if skill is not None:
                line.append(f"  {skill.package_version}  {skill.description}")
            console.print(line)
        if skills or tree.missing:
            return
    if not skills:
        ui.print_message("No skills found in installed packages.", console=console)
        return

    ui.print_table(
        ui.skills_table(
            [
                (
                    skill.name,
                    skill.package_name,
                    skill.package_version,
                    skill.description,
                )
                for skill in skills
            ]
        ),
        console=console,
    )


def _scan_json_payload(
    *, context: ProjectContext, result: ProjectScan
) -> dict[str, object]:
    return {
        "project_root": str(context.project_root),
        "workspace_root": str(_workspace_root(context)),
        "workspace_member": (
            str(context.workspace.current_member)
            if context.workspace and context.workspace.current_member
            else str(context.node_workspace.current_member)
            if context.node_workspace and context.node_workspace.current_member
            else ""
        ),
        "dependency_files": [str(path) for path in context.dependency_files],
        "target_environment": str(context.target_environment or ""),
        "node_modules": str(context.node_modules_dir or ""),
        "skills": [
            {
                "name": skill.name,
                "description": skill.description,
                "package": skill.package_name,
                "roots": sorted(result.tree.skill_roots.get(skill.skill_dir, ())),
                "version": skill.package_version,
                "path": str(skill.skill_dir),
            }
            for skill in result.candidates
        ],
        "missing_includes": [
            {
                "package": package.name,
                "ecosystem": package.ecosystem,
                "included_by": sorted(p.name for p in result.tree.includers[package]),
            }
            for package in sorted(result.tree.missing)
        ],
        "warnings": result.warnings,
    }


def _workspace_root(context: ProjectContext) -> Path | str:
    if context.workspace is not None:
        return context.workspace.root
    if context.node_workspace is not None:
        return context.node_workspace.root
    return ""


def _print_action_header(action: str) -> None:
    ui.print_action_header(action, console=console)


def _select_skills_interactive(skills: list[Skill], tree: PackageTree) -> list[Skill]:
    _print_action_header("install")
    return select_skills(skills, tree, console)


def _select_targets_interactive(
    *, project_root: Path, default_targets: list[InstallTarget]
) -> list[InstallTarget]:
    """Let the user interactively select which targets to install into."""
    targets = get_all_target_dirs(project_root)
    default_names = {target.name for target in default_targets}
    toolkit = _get_rich_toolkit()
    menu = Menu(
        "Select installation targets (press Space to select, Enter to confirm):",
        options=[
            Option(
                {
                    "name": _target_prompt_name(target),
                    "value": target,
                }
            )
            for target in targets
        ],
        style=toolkit.style,
        console=toolkit.console,
        multiple=True,
    )
    menu.checked = {
        index for index, target in enumerate(targets) if target.name in default_names
    }
    return menu.ask()


def _select_install_targets(
    *,
    project_root: Path,
    include_claude: bool,
    interactive: bool,
) -> list[InstallTarget]:
    if not interactive:
        return get_target_dirs(project_root, include_claude=include_claude)
    return _select_targets_interactive(
        project_root=project_root,
        default_targets=get_default_install_target_dirs(project_root),
    )


def _select_tool_skill_interactive() -> bool:
    toolkit = _get_rich_toolkit()
    menu = Menu(
        "Copy the Library Skills tool skill into the project so agents know how "
        "to update, repair, and check managed skills?",
        options=[
            Option(
                {
                    "name": "Copy Library Skills tool skill",
                    "value": True,
                }
            )
        ],
        style=toolkit.style,
        console=toolkit.console,
        multiple=True,
    )
    menu.checked = {0}
    return True in menu.ask()


def _find_collisions(skills: list[Skill]) -> set[str]:
    counts = Counter(skill.name for skill in skills)
    return {name for name, count in counts.items() if count > 1}


def _installable_skills(
    skills: list[Skill], *, collisions: set[str], selected_names: list[str]
) -> list[Skill]:
    if collisions:
        ui.print_warning(
            "Skipping colliding skill names: " + ", ".join(sorted(collisions)),
            console=console,
        )
    names = set(selected_names)
    return [
        skill
        for skill in skills
        if skill.name not in collisions and (not names or skill.name in names)
    ]


def _installed_statuses(
    *,
    targets: list[InstallTarget],
    skills: list[Skill],
    links: ConanLinks | None = None,
    conan_enabled: bool = False,
) -> list[InstalledStatus]:
    skills_by_dir = {skill.skill_dir.resolve(): skill for skill in skills}
    skills_by_name = {skill.name: skill for skill in skills}
    statuses: list[InstalledStatus] = []

    for target in targets:
        for installed in list_installed_skills(target.path):
            if (
                installed.name == TOOL_SKILL_NAME
                and (installed.path / TOOL_SKILL_MARKER).exists()
            ):
                continue
            target_path = installed.target
            skill = skills_by_dir.get(target_path) if target_path else None

            status = "hand-authored"
            if installed.type == "symlink":
                if target_path is None or not target_path.exists():
                    status = "broken"
                    skill = skills_by_name.get(installed.name)
                elif skill:
                    status = (
                        "up to date"
                        if installed.name == skill.name
                        else "name mismatch"
                    )
                elif installed.name in skills_by_name:
                    skill = skills_by_name[installed.name]
                    status = "outdated"
                else:
                    status = "orphaned"
                if (
                    links is not None
                    and not conan_enabled
                    and links.owns(installed.path)
                ):
                    status = CONAN_PRESERVED
                    skill = None

            statuses.append(
                InstalledStatus(
                    target=target,
                    name=installed.name,
                    type=installed.type,
                    path=installed.path,
                    target_path=target_path,
                    status=status,
                    skill=skill,
                )
            )

    installed_names = {
        (status.target.name, status.name)
        for status in statuses
        if status.status
        in {"up to date", "outdated", "broken", "name mismatch", CONAN_PRESERVED}
    }
    for target in targets:
        for skill in skills:
            if (target.name, skill.name) not in installed_names:
                statuses.append(
                    InstalledStatus(
                        target=target,
                        name=skill.name,
                        type="missing",
                        path=target.path / skill.name,
                        target_path=skill.skill_dir,
                        status="new",
                        skill=skill,
                    )
                )
    return statuses


def _print_status_table(statuses: list[InstalledStatus], project_root: Path) -> None:
    ui.print_table(
        ui.status_table(
            [
                (
                    status.target.name,
                    status.name,
                    status.status,
                    _display_path(status.path, project_root),
                    _display_path(status.target_path, project_root),
                )
                for status in statuses
            ]
        ),
        console=console,
    )


def _print_tool_skill_status_table(
    statuses: list[ToolSkillStatus], project_root: Path
) -> None:
    ui.print_table(
        ui.tool_skill_status_table(
            [
                (
                    status.target.name,
                    status.status,
                    _display_path(status.path, project_root),
                )
                for status in statuses
            ]
        ),
        console=console,
    )


def _print_installed_skills_table(
    statuses: list[InstalledStatus], project_root: Path
) -> None:
    installed = [status for status in statuses if status.type != "missing"]
    if not installed:
        ui.print_message("No skills installed.", console=console)
        return
    _print_status_table(installed, project_root)


def _select_installed_skills_interactive(
    statuses: list[InstalledStatus],
) -> list[InstalledStatus]:
    """Let the user interactively select which installed skills to remove."""
    removable = [
        status
        for status in statuses
        if status.type == "symlink" and status.status != CONAN_PRESERVED
    ]
    if not removable:
        return []
    return _get_rich_toolkit().ask(
        "Select skills to remove (press Space to select, Enter to confirm):",
        options=[
            Option(
                {
                    "name": f"{status.name} [{_target_short_name(status.target)}]",
                    "value": status,
                }
            )
            for status in removable
        ],
        allow_filtering=True,
        multiple=True,
    )


def _sync_target_dirs(
    *, project_root: Path, include_claude: bool, yes: bool, check: bool
) -> list[InstallTarget]:
    targets_by_name = {
        target.name: target for target in get_existing_target_dirs(project_root)
    }
    default_targets = (
        get_target_dirs(project_root, include_claude=include_claude)
        if yes or check or include_claude
        else get_default_install_target_dirs(project_root)
    )
    for target in default_targets:
        targets_by_name[target.name] = target
    return list(targets_by_name.values())


def _repairable_statuses(statuses: list[InstalledStatus]) -> list[InstalledStatus]:
    return [
        status
        for status in statuses
        if status.type == "symlink"
        and status.status in {"broken", "outdated"}
        and status.skill is not None
    ]


def _removable_statuses(statuses: list[InstalledStatus]) -> list[InstalledStatus]:
    return [
        status
        for status in statuses
        if status.type == "symlink"
        and (
            status.status == "orphaned"
            or (status.status == "broken" and status.skill is None)
        )
    ]


def _select_statuses_interactive(
    statuses: list[InstalledStatus], *, action: str
) -> list[InstalledStatus]:
    if not statuses:
        return []
    _print_action_header(action)
    toolkit = _get_rich_toolkit()
    menu = Menu(
        f"Select skills to {action} (press Space to select, Enter to confirm):",
        options=[
            Option(
                {
                    "name": f"{status.name} [{_target_short_name(status.target)}]",
                    "value": status,
                }
            )
            for status in statuses
        ],
        style=toolkit.style,
        console=toolkit.console,
        multiple=True,
    )
    menu.checked = set(range(len(statuses)))
    return menu.ask()


def _repair_selected(
    *,
    statuses: list[InstalledStatus],
    project_root: Path,
    links: ConanLinks,
) -> int:
    repaired_count = 0
    for status in statuses:
        if status.skill is None:
            continue
        dest = install_skill(status.skill, status.target.path)
        _sync_conan_link(links, dest, status.skill)
        ui.print_result(
            "Repaired",
            status.name,
            status.target.name,
            _display_path(status.path, project_root),
            console=console,
        )
        repaired_count += 1
    return repaired_count


def _remove_selected(
    *,
    statuses: list[InstalledStatus],
    project_root: Path,
    links: ConanLinks | None = None,
) -> int:
    removed_count = 0
    for status in statuses:
        if uninstall_skill(status.name, status.target.path):
            if links is not None:
                links.forget(status.path)
            ui.print_result(
                f"Removed {status.status} symlink",
                status.name,
                status.target.name,
                _display_path(status.path, project_root),
                console=console,
            )
            removed_count += 1
        else:
            ui.print_message(
                f"Not found: [bold]{status.name}[/bold] ({status.target.name})",
                console=console,
            )
    return removed_count


def _install_selected(
    *,
    skills: list[Skill],
    targets: list[InstallTarget],
    project_root: Path,
    copy: bool = False,
    links: ConanLinks,
    conan_enabled: bool = False,
) -> int:
    installed_count = 0
    for target in targets:
        for skill in skills:
            dest_path = target.path / skill.name
            if not conan_enabled and links.owns(dest_path):
                ui.print_skipped(
                    skill.name,
                    "existing Conan link preserved; pass --conan to manage it",
                    console=console,
                )
                continue
            try:
                dest = install_skill(skill, target.path, copy=copy)
            except InstallError as e:
                ui.print_skipped(skill.name, str(e), console=console)
                continue
            _sync_conan_link(links, dest, skill, copy=copy)
            action = "Copied" if copy else "Installed"
            ui.print_result(
                action,
                skill.name,
                skill.package_name,
                _display_path(dest, project_root),
                console=console,
            )
            installed_count += 1
    if installed_count and not copy:
        ui.print_hint(
            "These relative symlinks can be committed to Git when your project "
            "uses stable repo-local installs. They resolve after dependencies "
            "are installed.",
            console=console,
        )
    return installed_count


def _sync_tool_skill(
    *,
    targets: list[InstallTarget],
    project_root: Path,
    requested: bool | None,
    check: bool = False,
    interactive: bool = False,
) -> tuple[int, bool]:
    if requested is False:
        return 0, False
    inspect_targets = targets if requested else get_all_target_dirs(project_root)
    statuses = [inspect_tool_skill(target.path) for target in inspect_targets]
    if requested is None:
        missing = [
            s
            for s in statuses
            if s.status == "tool skill: missing" and s.target in targets
        ]
        statuses = [s for s in statuses if s.status == "tool skill: stale"]
        if interactive and missing and _select_tool_skill_interactive():
            statuses.extend(missing)
    if not statuses:
        return 0, False
    ui.print_line(console=console)
    _print_tool_skill_status_table(statuses, project_root)

    drift = [status for status in statuses if status.status != "tool skill: up to date"]
    if check:
        return 0, bool(drift)

    changed_count = 0
    failed = False
    for status in drift:
        try:
            install_tool_skill(status.target.path)
        except ToolSkillError as e:
            ui.print_skipped("tool skill", str(e), console=console)
            failed = True
            continue
        ui.print_result(
            "Copied",
            "library-skills",
            status.target.name,
            _display_path(status.path, project_root),
            console=console,
        )
        changed_count += 1
    return changed_count, failed


def _sync(
    *,
    include_claude: bool,
    yes: bool,
    check: bool,
    include_all: bool,
    selected_names: list[str],
    copy: bool,
    tool_skill: bool | None,
    conan: ConanSelection = ConanSelection(),
) -> None:
    context = _get_project_context()
    result = _scan_context(
        context, include_all=include_all or bool(selected_names), conan=conan
    )
    links = _load_conan_links(context.project_root)
    targets = _sync_target_dirs(
        project_root=context.project_root,
        include_claude=include_claude,
        yes=yes,
        check=check,
    )

    _print_context(context)
    ui.print_line(console=console)
    _print_warnings(result.warnings)
    if result.warnings:
        ui.print_line(console=console)

    collisions = _find_collisions(result.skills)
    candidate_skills = result.candidates
    candidate_skill_names = {skill.name for skill in candidate_skills}
    statuses = _installed_statuses(
        targets=targets,
        skills=[skill for skill in result.skills if skill.name not in collisions],
        links=links,
        conan_enabled=conan.enabled,
    )
    visible_statuses = [
        status
        for status in statuses
        if status.status != "new" or status.name in candidate_skill_names
    ]

    if visible_statuses:
        ui.print_title("status", console=console)
        _print_status_table(visible_statuses, context.project_root)
    else:
        ui.print_message("No installed or discovered skills found.", console=console)

    drift = [
        status
        for status in statuses
        if status.status in {"broken", "outdated", "name mismatch", "orphaned"}
    ]
    if check:
        _, tool_failed = _sync_tool_skill(
            targets=get_target_dirs(
                context.project_root, include_claude=include_claude
            ),
            project_root=context.project_root,
            requested=tool_skill,
            check=True,
        )
        if drift or collisions or tool_failed:
            raise typer.Exit(1)
        return

    repairable = _repairable_statuses(drift)
    removable = _removable_statuses(drift)
    if drift:
        ui.print_title("attention", console=console)
        ui.print_warning("Some installed skills need attention.", console=console)
        ui.print_message(
            "Select the skills to install, repair, or remove.", console=console
        )
        ui.print_hint(
            "Repairs and removals apply to managed symlinks.", console=console
        )

    selected_repairs = (
        repairable if yes else _select_statuses_interactive(repairable, action="repair")
    )
    selected_removals = (
        removable if yes else _select_statuses_interactive(removable, action="remove")
    )
    if selected_repairs:
        ui.print_line(console=console)
        _repair_selected(
            statuses=selected_repairs,
            project_root=context.project_root,
            links=links,
        )
    if selected_removals:
        ui.print_line(console=console)
        _remove_selected(
            statuses=selected_removals,
            project_root=context.project_root,
            links=links,
        )

    installable = _installable_skills(
        candidate_skills, collisions=collisions, selected_names=selected_names
    )
    selected = installable if include_all or selected_names else []
    if (
        not selected
        and not yes
        and not selected_names
        and not include_all
        and tool_skill is not True
    ):
        new_skills = [
            status.skill
            for status in visible_statuses
            if status.status == "new" and status.skill is not None
        ]
        if new_skills:
            selected = _select_skills_interactive(
                result.tree.unique_skills(new_skills), result.tree
            )

    if selected:
        targets = _select_install_targets(
            project_root=context.project_root,
            include_claude=include_claude,
            interactive=not yes and not include_claude,
        )
        if not targets:
            ui.print_message("No installation targets selected.", console=console)
        else:
            ui.print_line(console=console)
            installed_count = _install_selected(
                skills=selected,
                targets=targets,
                project_root=context.project_root,
                copy=copy,
                links=links,
                conan_enabled=conan.enabled,
            )
            ui.print_line(console=console)
            ui.print_summary(
                {"installed skill targets": installed_count}, console=console
            )
    links.save()
    tool_skill_changes, tool_failed = _sync_tool_skill(
        targets=targets,
        project_root=context.project_root,
        requested=tool_skill,
        interactive=not yes,
    )
    if tool_failed:
        raise typer.Exit(1)
    if (
        not selected_repairs
        and not selected_removals
        and not selected
        and not tool_skill_changes
    ):
        ui.print_summary({}, console=console)


ConanFlag = Annotated[
    bool, typer.Option("--conan", help="Include skills from Conan package dependencies")
]
ConanRootRefOption = Annotated[
    str | None,
    typer.Option(
        "--conan-root-ref",
        help="Exact cached Conan root export, name/version#revision; not resolved as a graph",
    ),
]
ConanRepeatableOption = list[str] | None


ConanProfileHostOption = Annotated[
    ConanRepeatableOption,
    typer.Option("--conan-profile-host", help="Forward --profile:host to Conan"),
]
ConanProfileBuildOption = Annotated[
    ConanRepeatableOption,
    typer.Option("--conan-profile-build", help="Forward --profile:build to Conan"),
]
ConanSettingHostOption = Annotated[
    ConanRepeatableOption,
    typer.Option("--conan-setting-host", help="Forward --settings:host to Conan"),
]
ConanSettingBuildOption = Annotated[
    ConanRepeatableOption,
    typer.Option("--conan-setting-build", help="Forward --settings:build to Conan"),
]
ConanOptionHostOption = Annotated[
    ConanRepeatableOption,
    typer.Option("--conan-option-host", help="Forward --options:host to Conan"),
]
ConanOptionBuildOption = Annotated[
    ConanRepeatableOption,
    typer.Option("--conan-option-build", help="Forward --options:build to Conan"),
]
ConanLockfileOption = Annotated[
    str | None,
    typer.Option("--conan-lockfile", help="Forward --lockfile to Conan"),
]


@app.callback()
def callback(
    ctx: typer.Context,
    include_claude: Annotated[
        bool,
        typer.Option(
            "--claude",
            help="Also install/manage skills in .claude/skills/ alongside .agents/skills/",
        ),
    ] = False,
    yes: Annotated[
        bool, typer.Option("--yes", "-y", help="Skip confirmation prompts")
    ] = False,
    check: Annotated[
        bool, typer.Option("--check", help="Validate only; exit 1 if installs drift")
    ] = False,
    include_all: Annotated[
        bool,
        typer.Option("--all", help="Install all newly discovered unmanaged skills"),
    ] = False,
    selected_names: Annotated[
        list[str] | None,
        typer.Option(
            "--skill", "-s", help="Install a specific discovered skill by name"
        ),
    ] = None,
    copy: Annotated[
        bool, typer.Option("--copy", help="Copy files instead of creating symlinks")
    ] = False,
    tool_skill: Annotated[
        bool | None,
        typer.Option(
            "--tool-skill/--no-tool-skill",
            help="Copy the Library Skills tool skill into the project",
        ),
    ] = None,
    conan: ConanFlag = False,
    conan_root_ref: ConanRootRefOption = None,
    conan_profile_host: ConanProfileHostOption = None,
    conan_profile_build: ConanProfileBuildOption = None,
    conan_setting_host: ConanSettingHostOption = None,
    conan_setting_build: ConanSettingBuildOption = None,
    conan_option_host: ConanOptionHostOption = None,
    conan_option_build: ConanOptionBuildOption = None,
    conan_lockfile: ConanLockfileOption = None,
) -> None:
    """Discover and reconcile agent skills from installed library packages."""
    if ctx.invoked_subcommand is None:
        _sync(
            include_claude=include_claude,
            yes=yes,
            check=check,
            include_all=include_all,
            selected_names=selected_names or [],
            copy=copy,
            tool_skill=tool_skill,
            conan=_conan_selection(
                enabled=conan,
                root_ref=conan_root_ref,
                profile_host=conan_profile_host,
                profile_build=conan_profile_build,
                settings_host=conan_setting_host,
                settings_build=conan_setting_build,
                options_host=conan_option_host,
                options_build=conan_option_build,
                lockfile=conan_lockfile,
            ),
        )


@app.command()
def scan(
    json_output: Annotated[bool, typer.Option("--json", help="Output as JSON")] = False,
    include_all: Annotated[
        bool,
        typer.Option("--all", help="Include skills from transitive dependencies"),
    ] = False,
    conan: ConanFlag = False,
    conan_root_ref: ConanRootRefOption = None,
    conan_profile_host: ConanProfileHostOption = None,
    conan_profile_build: ConanProfileBuildOption = None,
    conan_setting_host: ConanSettingHostOption = None,
    conan_setting_build: ConanSettingBuildOption = None,
    conan_option_host: ConanOptionHostOption = None,
    conan_option_build: ConanOptionBuildOption = None,
    conan_lockfile: ConanLockfileOption = None,
) -> None:
    """Discover skills in installed packages."""
    context = _get_project_context()
    result = _scan_context(
        context,
        include_all=include_all,
        conan=_conan_selection(
            enabled=conan,
            root_ref=conan_root_ref,
            profile_host=conan_profile_host,
            profile_build=conan_profile_build,
            settings_host=conan_setting_host,
            settings_build=conan_setting_build,
            options_host=conan_option_host,
            options_build=conan_option_build,
            lockfile=conan_lockfile,
        ),
    )
    if json_output:
        payload = _scan_json_payload(context=context, result=result)
        print(json.dumps(payload, indent=2))
        return

    _print_context(context)
    ui.print_line(console=console)
    _print_warnings(result.warnings)
    if result.warnings:
        ui.print_line(console=console)
    _print_skills_table(result.candidates, result.tree)


@app.command("list")
def list_cmd(
    installed: Annotated[
        bool, typer.Option("--installed", help="Only show installed skills")
    ] = False,
    json_output: Annotated[bool, typer.Option("--json", help="Output as JSON")] = False,
    include_claude: Annotated[
        bool,
        typer.Option(
            "--claude",
            help="Also include .claude/skills/ alongside .agents/skills/",
        ),
    ] = False,
    include_all: Annotated[
        bool,
        typer.Option("--all", help="Include skills from transitive dependencies"),
    ] = False,
    conan: ConanFlag = False,
    conan_root_ref: ConanRootRefOption = None,
    conan_profile_host: ConanProfileHostOption = None,
    conan_profile_build: ConanProfileBuildOption = None,
    conan_setting_host: ConanSettingHostOption = None,
    conan_setting_build: ConanSettingBuildOption = None,
    conan_option_host: ConanOptionHostOption = None,
    conan_option_build: ConanOptionBuildOption = None,
    conan_lockfile: ConanLockfileOption = None,
) -> None:
    """List discovered or currently installed skills."""
    context = _get_project_context()
    conan_selection = _conan_selection(
        enabled=conan,
        root_ref=conan_root_ref,
        profile_host=conan_profile_host,
        profile_build=conan_profile_build,
        settings_host=conan_setting_host,
        settings_build=conan_setting_build,
        options_host=conan_option_host,
        options_build=conan_option_build,
        lockfile=conan_lockfile,
    )
    result = _scan_context(context, include_all=include_all, conan=conan_selection)
    links = _load_conan_links(context.project_root)
    targets = get_existing_target_dirs(
        context.project_root, include_claude=include_claude
    )
    statuses = _installed_statuses(
        targets=targets,
        skills=result.skills,
        links=links,
        conan_enabled=conan_selection.enabled,
    )

    if json_output:
        payload = _scan_json_payload(context=context, result=result)
        payload.update(
            {
                "installed": [
                    {
                        "target": status.target.name,
                        "name": status.name,
                        "status": status.status,
                        "path": str(status.path),
                        "source": str(status.target_path or ""),
                    }
                    for status in statuses
                    if status.type != "missing"
                ],
            }
        )
        print(json.dumps(payload, indent=2))
        return

    _print_warnings(result.warnings)
    if installed:
        _print_installed_skills_table(statuses, context.project_root)
    else:
        _print_skills_table(result.candidates, result.tree)


@app.command()
def install(
    ctx: typer.Context,
    include_claude: Annotated[
        bool,
        typer.Option(
            "--claude",
            help="Also install skills in .claude/skills/ alongside .agents/skills/",
        ),
    ] = False,
    yes: Annotated[
        bool, typer.Option("--yes", "-y", help="Skip interactive selection")
    ] = False,
    include_all: Annotated[
        bool,
        typer.Option("--all", help="Install all newly discovered unmanaged skills"),
    ] = False,
    selected_names: Annotated[
        list[str] | None,
        typer.Option(
            "--skill", "-s", help="Install a specific discovered skill by name"
        ),
    ] = None,
    copy: Annotated[
        bool, typer.Option("--copy", help="Copy files instead of creating symlinks")
    ] = False,
    conan: ConanFlag = False,
    conan_root_ref: ConanRootRefOption = None,
    conan_profile_host: ConanProfileHostOption = None,
    conan_profile_build: ConanProfileBuildOption = None,
    conan_setting_host: ConanSettingHostOption = None,
    conan_setting_build: ConanSettingBuildOption = None,
    conan_option_host: ConanOptionHostOption = None,
    conan_option_build: ConanOptionBuildOption = None,
    conan_lockfile: ConanLockfileOption = None,
) -> None:
    """Install skills from installed packages."""
    context = _get_project_context()
    conan_selection = _conan_selection(
        enabled=conan,
        root_ref=conan_root_ref,
        profile_host=conan_profile_host,
        profile_build=conan_profile_build,
        settings_host=conan_setting_host,
        settings_build=conan_setting_build,
        options_host=conan_option_host,
        options_build=conan_option_build,
        lockfile=conan_lockfile,
    )
    result = _scan_context(
        context, include_all=include_all or bool(selected_names), conan=conan_selection
    )
    links = _load_conan_links(context.project_root)
    _print_warnings(result.warnings)
    skills = _installable_skills(
        result.candidates,
        collisions=_find_collisions(result.skills),
        selected_names=selected_names or [],
    )
    selected = skills if selected_names or include_all else []
    if skills and not selected_names and not include_all and not yes:
        selected = _select_skills_interactive(skills, result.tree)

    if not selected:
        ui.print_message("No skills selected.", console=console)
        return

    targets = _select_install_targets(
        project_root=context.project_root,
        include_claude=include_claude,
        interactive=not yes and not include_claude,
    )
    if not targets:
        ui.print_message("No installation targets selected.", console=console)
        return

    installed_count = _install_selected(
        skills=selected,
        targets=targets,
        project_root=context.project_root,
        copy=copy,
        links=links,
        conan_enabled=conan_selection.enabled,
    )
    links.save()
    ui.print_line(console=console)
    ui.print_summary({"installed skill targets": installed_count}, console=console)
    _, tool_failed = _sync_tool_skill(
        targets=targets,
        project_root=context.project_root,
        requested=ctx.find_root().params.get("tool_skill"),
    )
    if tool_failed:
        raise typer.Exit(1)


@app.command()
def remove(
    skill_names: Annotated[
        list[str] | None, typer.Argument(help="Names of skills to remove")
    ] = None,
    include_claude: Annotated[
        bool,
        typer.Option(
            "--claude",
            help="Also remove from .claude/skills/ alongside .agents/skills/",
        ),
    ] = False,
    yes: Annotated[
        bool, typer.Option("--yes", "-y", help="Skip interactive selection")
    ] = False,
    conan: ConanFlag = False,
    conan_root_ref: ConanRootRefOption = None,
    conan_profile_host: ConanProfileHostOption = None,
    conan_profile_build: ConanProfileBuildOption = None,
    conan_setting_host: ConanSettingHostOption = None,
    conan_setting_build: ConanSettingBuildOption = None,
    conan_option_host: ConanOptionHostOption = None,
    conan_option_build: ConanOptionBuildOption = None,
    conan_lockfile: ConanLockfileOption = None,
) -> None:
    """Remove installed symlinked skills."""
    context = _get_project_context()
    conan_selection = _conan_selection(
        enabled=conan,
        root_ref=conan_root_ref,
        profile_host=conan_profile_host,
        profile_build=conan_profile_build,
        settings_host=conan_setting_host,
        settings_build=conan_setting_build,
        options_host=conan_option_host,
        options_build=conan_option_build,
        lockfile=conan_lockfile,
    )
    result = _scan_context(context, include_all=True, conan=conan_selection)
    links = _load_conan_links(context.project_root)
    targets = get_existing_target_dirs(
        context.project_root, include_claude=include_claude
    )
    statuses = _installed_statuses(
        targets=targets,
        skills=result.skills,
        links=links,
        conan_enabled=conan_selection.enabled,
    )

    selected_statuses: list[InstalledStatus] = []
    if skill_names:
        selected = set(skill_names)
        for status in statuses:
            if status.name not in selected or status.type != "symlink":
                continue
            if status.status == CONAN_PRESERVED:
                ui.print_message(
                    f"Preserved Conan link: [bold]{status.name}[/bold] "
                    f"({status.target.name}); pass --conan to manage it.",
                    console=console,
                )
                continue
            selected_statuses.append(status)
    elif not yes:
        selected_statuses = _select_installed_skills_interactive(statuses)

    if not selected_statuses:
        ui.print_message("No skills selected.", console=console)
        return

    for status in selected_statuses:
        if uninstall_skill(status.name, status.target.path):
            links.forget(status.path)
            ui.print_result(
                "Removed",
                status.name,
                status.target.name,
                _display_path(status.path, context.project_root),
                console=console,
            )
        else:
            ui.print_message(
                f"Not found: [bold]{status.name}[/bold] ({status.target.name})",
                console=console,
            )
    links.save()


def main() -> None:
    """CLI entry point."""
    app()
