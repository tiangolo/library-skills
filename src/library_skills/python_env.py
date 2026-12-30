import os
import re
from pathlib import Path

from .workspace import find_node_workspace, find_uv_workspace


def find_project_root(cwd: Path) -> Path | None:
    """Find the nearest Python project/environment root walking up from cwd."""
    workspace = find_uv_workspace(cwd)
    if workspace is not None:
        return workspace.root
    node_workspace = find_node_workspace(cwd)
    if node_workspace is not None:
        return node_workspace.root
    for directory in [cwd, *cwd.parents]:
        if (
            (directory / "pyproject.toml").is_file()
            or (directory / "uv.lock").is_file()
            or _venv_from_dot_venv(directory) is not None
            or (directory / "package.json").is_file()
            or (directory / "node_modules").is_dir()
        ):
            return directory
    return None


def find_venv(
    cwd: Path | None = None, *, warnings: list[str] | None = None
) -> Path | None:
    """Find the project's Python environment, respecting uv workspace selection."""
    cwd = cwd or Path.cwd()
    workspace = find_uv_workspace(cwd)
    project_root = find_project_root(cwd) or cwd

    uv_proj_env = os.environ.get("UV_PROJECT_ENVIRONMENT")
    if uv_proj_env:
        path = Path(uv_proj_env)
        if not path.is_absolute():
            path = project_root / path
        if (path / "pyvenv.cfg").is_file():
            return path

    if workspace is not None:
        return _venv_from_dot_venv(workspace.root, warnings)

    # Prefer an active project environment, excluding isolated tools like uvx.
    virtual_env = os.environ.get("VIRTUAL_ENV")
    if virtual_env:
        path = Path(virtual_env)
        if (path / "pyvenv.cfg").is_file() and _is_relative_to(path, project_root):
            return path

    for directory in [cwd, *cwd.parents]:
        venv = _venv_from_dot_venv(directory, warnings)
        if venv is not None:
            return venv

    conda_prefix = os.environ.get("CONDA_PREFIX")
    if conda_prefix:
        path = Path(conda_prefix)
        if path.is_dir():
            return path

    return None


def get_site_packages_dir(venv_path: Path) -> Path | None:
    """Get the site-packages directory for a Python environment."""
    windows_site_packages = venv_path / "Lib" / "site-packages"
    if windows_site_packages.is_dir():
        return windows_site_packages

    # Unix: lib/pythonX.Y/site-packages or lib64/pythonX.Y/site-packages
    for lib_name in ("lib", "lib64"):
        lib_dir = venv_path / lib_name
        if lib_dir.is_dir():
            for child in sorted(lib_dir.iterdir(), reverse=True):
                site_packages = child / "site-packages"
                if (
                    child.name.startswith("python")
                    and child.is_dir()
                    and site_packages.is_dir()
                ):
                    return site_packages

    return None


def find_node_modules(cwd: Path | None = None) -> Path | None:
    """Find the nearest Node.js node_modules directory walking up from cwd."""
    cwd = cwd or Path.cwd()
    for directory in [cwd, *cwd.parents]:
        node_modules = directory / "node_modules"
        if node_modules.is_dir():
            return node_modules
    return None


def _is_relative_to(path: Path, parent: Path) -> bool:
    try:
        path.resolve().relative_to(parent.resolve())
    except ValueError:
        return False
    return True


def _venv_from_dot_venv(
    project_root: Path, warnings: list[str] | None = None
) -> Path | None:
    dot_venv = project_root / ".venv"
    if dot_venv.is_dir():
        venv = dot_venv
    elif dot_venv.is_file():
        venv = _read_venv_redirect_file(dot_venv)
    else:
        return None
    if venv is not None and (venv / "pyvenv.cfg").is_file():
        return venv
    if warnings is not None:
        warnings.append(
            f"{dot_venv}: expected a virtual environment or a single UTF-8 path to one"
        )
    return None


def _read_venv_redirect_file(path: Path) -> Path | None:
    """Read a PEP 832 redirect without normalizing line endings or whitespace."""
    try:
        content = path.read_bytes().decode("utf-8")
        match = re.fullmatch(r"([^\r\n\0]+)(?:\r?\n)?", content)
        if not match or content.startswith("\ufeff"):
            return None
        return (path.resolve(strict=True).parent / match[1]).resolve(strict=True)
    except (OSError, UnicodeDecodeError, RuntimeError):
        return None
