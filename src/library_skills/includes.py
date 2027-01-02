from collections import defaultdict
from collections.abc import Iterable, Iterator
from dataclasses import dataclass, field
from pathlib import Path

from .scanner import ScanResult, Skill, _normalize_package_name, _read_package_includes


@dataclass(frozen=True, order=True)
class Package:
    name: str
    ecosystem: str


@dataclass
class PackageTree:
    owners: dict[Skill, Package] = field(default_factory=dict)
    parents: dict[Package, Package | None] = field(default_factory=dict)
    includers: dict[Package, set[Package]] = field(
        default_factory=lambda: defaultdict(set)
    )
    roots: dict[Package, set[str]] = field(default_factory=lambda: defaultdict(set))
    missing: set[Package] = field(default_factory=set)
    skill_roots: dict[Path, set[str]] = field(default_factory=lambda: defaultdict(set))
    preferred: dict[Path, Skill] = field(default_factory=dict)

    def resolve(self, scan: ScanResult, direct: set[str], ecosystem: str) -> None:
        """Read each reachable config once. Keep independent Python and npm graphs."""

        def package(name: str) -> Package:
            return Package(
                _normalize_package_name(name) if ecosystem == "python" else name,
                ecosystem,
            )

        installed = {package(name): paths for name, paths in scan.config_paths.items()}
        by_owner: dict[Package, list[Skill]] = defaultdict(list)
        for skill in scan.skills:
            owner = package(skill.package_name)
            self.owners[skill] = owner
            by_owner[owner].append(skill)
        roots = {package(name) for name in direct} & installed.keys()
        children: dict[Package, set[Package]] = {}

        # Visit whole levels in name order so equal-length paths have a stable parent.
        frontier = roots
        self.parents.update(dict.fromkeys(roots))
        while frontier:
            following: set[Package] = set()
            for owner in sorted(frontier):
                children[owner] = set()
                if owner not in installed:
                    self.missing.add(owner)
                    continue
                for path in sorted(installed[owner]):
                    children[owner].update(
                        package(name)
                        for name in _read_package_includes(path, scan.warnings)
                    )
                for child in children[owner]:
                    self.includers[child].add(owner)
                    if child not in self.parents:
                        self.parents[child] = owner
                        following.add(child)
            frontier = following

        # A longer path from another direct dependency still counts for agent selection.
        for root in roots:
            pending = [root]
            while pending:
                owner = pending.pop()
                if root.name in self.roots[owner]:
                    continue
                self.roots[owner].add(root.name)
                pending.extend(children[owner])

        # Linked install names can share a skill. Prefer its shallowest reachable owner.
        for owner in children:
            for skill in by_owner.get(owner, ()):
                self.preferred.setdefault(skill.skill_dir, skill)
                self.skill_roots[skill.skill_dir].update(self.roots[owner])

    def add_direct(self, skills: Iterable[Skill], ecosystem: str) -> None:
        """Attach skills that come from outside the dependency graph."""
        for skill in skills:
            owner = Package(skill.package_name, ecosystem)
            self.owners[skill] = owner
            self.roots[owner].add(owner.name)
            self.skill_roots[skill.skill_dir].add(owner.name)

    def unique_skills(self, skills: Iterable[Skill]) -> list[Skill]:
        unique: dict[Path, Skill] = {}
        for skill in skills:
            unique.setdefault(
                skill.skill_dir, self.preferred.get(skill.skill_dir, skill)
            )
        return list(unique.values())

    def label(self, package: Package) -> str:
        label = package.name
        if package in self.missing:
            label += " (not installed)"
        parent = self.parents.get(package)
        others = self.includers.get(package, set()) - {parent}
        if others:
            prefix = "also included by" if parent else "included by"
            label += f" ({prefix} {', '.join(p.name for p in sorted(others))})"
        return label

    def rows(
        self, skills: Iterable[Skill], *, show_missing: bool = False
    ) -> Iterator[tuple[int, str, Skill | None]]:
        """Yield package headings and skill rows, pruning branches with nothing to show."""
        by_package: dict[Package, list[Skill]] = defaultdict(list)
        for skill in skills:
            by_package[self.owners[skill]].append(skill)
        leaves = set(by_package)
        if show_missing:
            leaves.update(self.missing)

        branches: dict[Package | None, set[Package]] = defaultdict(set)
        for leaf in leaves:
            current: Package | None = leaf
            while current is not None:
                parent = self.parents.get(current)
                if current in branches[parent]:
                    break
                branches[parent].add(current)
                current = parent

        pending = [(0, p) for p in sorted(branches[None], reverse=True)]
        while pending:
            depth, owner = pending.pop()
            yield depth, self.label(owner), None
            for skill in sorted(by_package[owner], key=lambda s: s.name):
                yield depth + 1, skill.name, skill
            pending.extend(
                (depth + 1, p) for p in sorted(branches[owner], reverse=True)
            )
