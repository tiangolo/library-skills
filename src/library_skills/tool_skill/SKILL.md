---
name: library-skills
description: Use Library Skills to discover, install, refresh, repair, check, and manage agent skills from installed packages.
---

# Library Skills

Use this skill when a project might benefit from agent skills bundled by its installed packages, or when existing Library Skills-managed symlinks are stale, broken, orphaned, or need to be checked.

Libraries bundle their skills in `.agents/skills`. More details in [Library Skills](https://library-skills.io).

Run `uvx library-skills` or `npx library-skills` from the project root. Append the commands and options shown below to either launcher.

## First-Time Setup

- Install project dependencies first, for example with `uv sync` for Python projects or `npm install` / `bun install` for Node.js projects.
- Run the launcher without arguments to choose skills interactively and reconcile existing managed symlinks.
- Use `--all` when you want to install every discovered skill.
- Use `--tool-skill` to install this tool skill for future agents. Syncing or installing skills refreshes an existing managed copy.

## Choose skills for a task

1. Run `scan --json` to discover available skills. Rerun it after upgrading dependencies. Choose skills whose names and descriptions match the task, then read `SKILL.md` in the directory given by each skill's `path`.
2. To select all skills offered by a direct dependency, choose entries whose `roots` list contains its package name.
3. To install your selections in the project, run `install --yes --skill NAME`, repeating `--skill` once per selected name.

## Commands

- Use `list` to inspect discovered skills or `list --json` for machine-readable discovery and installed status.
- Use `--check` to check installed symlinks and the managed tool skill for drift.
- Use `--yes` to repair stale managed symlinks and remove orphaned ones non-interactively.
- Add `--claude` to manage `.claude/skills` as well.

## Safety

- Prefer rerunning `library-skills` over editing managed symlinks manually.
- If installed skill symlinks are broken, dependencies may not be installed yet. Try the project's normal install command first, such as `uv sync`, `npm install`, or `bun install`, then rerun `library-skills`.
- Do not delete or overwrite hand-authored skill directories.
- Library Skills only removes managed symlinks. It should not remove copied or hand-authored skill directories.
