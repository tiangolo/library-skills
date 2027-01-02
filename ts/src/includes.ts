import { readFileSync } from "node:fs";
import { normalizePackageName, type PackageScan, type Skill } from "./scanner.js";

type Ecosystem = "python" | "npm" | "conan";

interface Package {
	name: string;
	ecosystem: Ecosystem;
	parent?: Package;
	includers: Set<Package>;
	roots: Set<string>;
}

interface TreeRow {
	depth: number;
	label: string;
	skill?: Skill;
}

function readIncludes(path: string, warnings: string[]): string[] {
	let config: unknown;
	try {
		const text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path));
		config = JSON.parse(text);
	} catch (error) {
		warnings.push(`${path}: could not read config (${error})`);
		return [];
	}
	if (!config || typeof config !== "object" || Array.isArray(config)) {
		warnings.push(`${path}: expected a JSON object`);
		return [];
	}
	const include = "include" in config ? config.include : [];
	if (!Array.isArray(include) ||
		!include.every((name) => typeof name === "string" && name.trim())
	) {
		warnings.push(`${path}: 'include' must be a list of package names`);
		return [];
	}
	return include.map((name) => name.trim());
}

function compareText(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function ordered(packages: Iterable<Package>): Package[] {
	return [...packages].sort((a, b) =>
		compareText(a.name, b.name) || compareText(a.ecosystem, b.ecosystem),
	);
}

export class PackageTree {
	private readonly owners = new Map<Skill, Package>();
	private readonly missing = new Set<Package>();
	private readonly preferred = new Map<string, Skill>();
	private readonly skillRoots = new Map<string, Set<string>>();
	hasIncludes = false;

	resolve(scan: PackageScan, direct: Set<string> | null, ecosystem: Ecosystem): void {
		const packages = new Map<string, Package>();
		function getPackage(name: string): Package {
			const key = ecosystem === "python" ? normalizePackageName(name) : name;
			let pkg = packages.get(key);
			if (!pkg) {
				pkg = { name: key, ecosystem, includers: new Set(), roots: new Set() };
				packages.set(key, pkg);
			}
			return pkg;
		}

		const byOwner = new Map<Package, Skill[]>();
		for (const skill of scan.skills) {
			const owner = getPackage(skill.packageName);
			this.owners.set(skill, owner);
			const group = byOwner.get(owner) ?? [];
			group.push(skill);
			byOwner.set(owner, group);
		}
		const roots = [...(direct ?? [])]
			.filter((name) => scan.configPaths.has(name))
			.map(getPackage);
		const visited = new Set(roots);
		const children = new Map<Package, Set<Package>>();

		// Sorting each breadth-first level chooses a stable parent among equally short paths.
		let frontier = roots;
		while (frontier.length) {
			const following = [];
			for (const owner of ordered(frontier)) {
				const paths = scan.configPaths.get(owner.name);
				if (!paths) {
					this.missing.add(owner);
					continue;
				}
				const included = new Set<Package>();
				children.set(owner, included);
				for (const path of [...paths].sort()) {
					for (const name of readIncludes(path, scan.warnings)) {
						included.add(getPackage(name));
					}
				}
				for (const child of included) {
					this.hasIncludes = true;
					child.includers.add(owner);
					if (!visited.has(child)) {
						visited.add(child);
						child.parent = owner;
						following.push(child);
					}
				}
			}
			frontier = following;
		}

		// Longer paths still contribute roots, even when they are hidden in the tree.
		for (const root of roots) {
			const pending = [root];
			while (pending.length) {
				const owner = pending.pop()!;
				if (owner.roots.has(root.name)) continue;
				owner.roots.add(root.name);
				for (const child of children.get(owner) ?? []) {
					pending.push(child);
				}
			}
		}

		// Linked install names can share a skill. Prefer its shallowest reachable owner.
		for (const owner of children.keys()) {
			for (const skill of byOwner.get(owner) ?? []) {
				const source = skill.skillDir;
				if (!this.preferred.has(source)) this.preferred.set(source, skill);
				const roots = this.skillRoots.get(source) ?? new Set<string>();
				for (const root of owner.roots) roots.add(root);
				this.skillRoots.set(source, roots);
			}
		}
	}

	uniqueSkills(skills: Skill[]): Skill[] {
		const unique = new Map<string, Skill>();
		for (const skill of skills) {
			if (!unique.has(skill.skillDir)) {
				unique.set(skill.skillDir, this.preferred.get(skill.skillDir) ?? skill);
			}
		}
		return [...unique.values()];
	}

	roots(skill: Skill): Set<string> {
		return this.skillRoots.get(skill.skillDir) ?? new Set();
	}

	missingIncludes() {
		return ordered(this.missing).map((pkg) => ({
			package: pkg.name,
			ecosystem: pkg.ecosystem,
			included_by: ordered(pkg.includers).map((owner) => owner.name),
		}));
	}

	private label(pkg: Package): string {
		let label = pkg.name;
		if (this.missing.has(pkg)) {
			label += " (not installed)";
		}
		const others = ordered(pkg.includers).filter((owner) => owner !== pkg.parent);
		if (others.length) {
			const prefix = pkg.parent ? "also included by" : "included by";
			label += ` (${prefix} ${others.map((owner) => owner.name).join(", ")})`;
		}
		return label;
	}

	*rows(skills: Skill[], showMissing = false): Generator<TreeRow> {
		const byPackage = new Map<Package, Skill[]>();
		for (const skill of skills) {
			const pkg = this.owners.get(skill)!;
			const group = byPackage.get(pkg) ?? [];
			group.push(skill);
			byPackage.set(pkg, group);
		}
		const leaves = new Set(byPackage.keys());
		if (showMissing) {
			for (const pkg of this.missing) leaves.add(pkg);
		}
		const branches = new Map<Package | undefined, Set<Package>>();
		for (const leaf of leaves) {
			let pkg: Package | undefined = leaf;
			while (pkg) {
				const siblings: Set<Package> = branches.get(pkg.parent) ?? new Set<Package>();
				if (siblings.has(pkg)) break;
				siblings.add(pkg);
				branches.set(pkg.parent, siblings);
				pkg = pkg.parent;
			}
		}
		const pending = ordered(branches.get(undefined) ?? [])
			.reverse()
			.map((pkg) => ({ pkg, depth: 0 }));
		while (pending.length) {
			const { pkg, depth } = pending.pop()!;
			yield { depth, label: this.label(pkg) };
			const skills = byPackage.get(pkg) ?? [];
			for (const skill of skills.sort((a, b) => compareText(a.name, b.name))) {
				yield { depth: depth + 1, label: skill.name, skill };
			}
			for (const child of ordered(branches.get(pkg) ?? []).reverse()) {
				pending.push({ pkg: child, depth: depth + 1 });
			}
		}
	}
}
