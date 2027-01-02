# Reference

`library-skills` <abbr title="Command Line Interface">CLI</abbr> program reference.

---

Discover and reconcile agent skills from installed library packages.

**Usage**:

```bash
library-skills [OPTIONS] COMMAND [ARGS]...
```

**Options**:

* `--claude`: Also install/manage skills in .claude/skills/ alongside .agents/skills/
* `-y, --yes`: Skip confirmation prompts and reconcile managed symlink drift
* `--check`: Validate only; exit 1 if installs drift
* `--all`: Install all newly discovered unmanaged skills
* `-s, --skill TEXT`: Install a specific discovered skill by name
* `--install-completion`: Install completion for the current shell.
* `--show-completion`: Show completion for the current shell, to copy it or customize the installation.
* `--help`: Show this message and exit.

**Commands**:

* `scan`: Discover skills in installed packages.
* `list`: List discovered or currently installed...
* `install`: Install skills from installed packages.
* `remove`: Remove installed symlinked skills.

## Conan options

Available for default synchronization, `scan`, `list`, `install` and `remove`:

* `--conan`: Include cached Conan 2 recipe exports for the project. Use `--all` for transitive dependencies.
* `--conan-root-ref REF`: Include the exported root `name/version[@user/channel]#revision`.
* `--conan-profile-host PROFILE`, `--conan-profile-build PROFILE`: Select host and build profiles (repeatable).
* `--conan-setting-host KEY=VALUE`, `--conan-setting-build KEY=VALUE`: Override settings (repeatable).
* `--conan-option-host OPTION`, `--conan-option-build OPTION`: Set package options, e.g. `example/*:shared=True` (repeatable).
* `--conan-lockfile PATH`: Resolve against a specific lockfile.

## `library-skills scan`

Discover skills in installed packages.

**Usage**:

```bash
library-skills scan [OPTIONS]
```

**Options**:

* `--json`: Output as JSON
* `--all`: Include skills from transitive dependencies
* `--help`: Show this message and exit.

## `library-skills list`

List discovered or currently installed skills.

**Usage**:

```bash
library-skills list [OPTIONS]
```

**Options**:

* `--installed`: Only show installed skills
* `--json`: Output as JSON
* `--claude`: Also include .claude/skills/ alongside .agents/skills/
* `--all`: Include skills from transitive dependencies
* `--help`: Show this message and exit.

## `library-skills install`

Install skills from installed packages.

**Usage**:

```bash
library-skills install [OPTIONS]
```

**Options**:

* `--claude`: Also install skills in .claude/skills/ alongside .agents/skills/
* `-y, --yes`: Skip interactive selection
* `--all`: Install all newly discovered unmanaged skills
* `-s, --skill TEXT`: Install a specific discovered skill by name
* `--copy`: Copy files instead of creating symlinks
* `--help`: Show this message and exit.

## `library-skills remove`

Remove installed symlinked skills.

**Usage**:

```bash
library-skills remove [OPTIONS] [SKILL_NAMES]...
```

**Arguments**:

* `[SKILL_NAMES]...`: Names of skills to remove

**Options**:

* `--claude`: Also remove from .claude/skills/ alongside .agents/skills/
* `-y, --yes`: Skip interactive selection
* `--help`: Show this message and exit.
