#!/usr/bin/env node

import checkbox, { Separator } from "@inquirer/checkbox";
import { Command } from "commander";
import { readlinkSync, realpathSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { discover as discoverConan } from "./conan.js";
import {
	getNodeTopLevelDepsFromFiles,
	getPythonTopLevelDepsFromFiles,
} from "./deps.js";
import { PackageTree } from "./includes.js";
import {
	forgetConanLinks,
	getAllTargetDirs,
	getDefaultInstallTargetDirs,
	getExistingTargetDirs,
	getTargetDirs,
	inspectToolSkill,
	installSkill,
	installToolSkill,
	InstallError,
	listInstalledSkills,
	readConanProvenance,
	recordConanLinks,
	TOOL_SKILL_MARKER,
	TOOL_SKILL_NAME,
	ToolSkillError,
	uninstallSkill,
	type ConanProvenance,
	type InstallTarget,
	type ToolSkillStatus,
} from "./installer.js";
import {
	findNodeModules,
	findProjectRoot,
	findVenv,
	getSitePackagesDir,
} from "./python-env.js";
import {
	scanConanExport,
	scanNodePackages,
	scanPythonDistributions,
	type ScanResult,
	type Skill,
} from "./scanner.js";
import * as output from "./output.js";
import {
	findNodeWorkspace,
	findUvWorkspace,
	nodeWorkspaceDependencyFiles,
	workspaceDependencyFiles,
	type NodeWorkspace,
	type UvWorkspace,
} from "./workspace.js";

interface ProjectContext {
	cwd: string;
	projectRoot: string;
	targetEnvironment: string | null;
	environmentWarnings: string[];
	sitePackagesDir: string | null;
	nodeModulesDir: string | null;
	workspace: UvWorkspace | null;
	nodeWorkspace: NodeWorkspace | null;
	workspaceDependencyFiles: string[];
	nodeWorkspaceDependencyFiles: string[];
	dependencyFiles: string[];
}

interface InstalledStatus {
	target: InstallTarget;
	name: string;
	type: "symlink" | "directory" | "missing";
	path: string;
	targetPath: string | null;
	status:
		| "up to date"
		| "broken"
		| "outdated"
		| "orphaned"
		| "conan (preserved)"
		| "name mismatch"
		| "hand-authored"
		| "new";
	skill: Skill | null;
}

interface ConanFlags {
	conan?: boolean;
	conanRootRef?: string;
	conanProfileHost?: string[];
	conanProfileBuild?: string[];
	conanSettingHost?: string[];
	conanSettingBuild?: string[];
	conanOptionHost?: string[];
	conanOptionBuild?: string[];
	conanLockfile?: string;
}

interface GlobalOptions extends ConanFlags {
	claude?: boolean;
	yes?: boolean;
	check?: boolean;
	all?: boolean;
	skill?: string[];
	copy?: boolean;
	toolSkill?: boolean;
}

interface InstallOptions extends ConanFlags {
	claude?: boolean;
	yes?: boolean;
	all?: boolean;
	skill?: string[];
	copy?: boolean;
}

interface ListOptions extends ConanFlags {
	installed?: boolean;
	json?: boolean;
	claude?: boolean;
	all?: boolean;
}

interface ScanOptions extends ConanFlags {
	all?: boolean;
	json?: boolean;
}

function printActionHeader(action: "install" | "repair" | "remove"): void {
	output.printActionHeader(action);
}

function getProjectContext(cwd = process.cwd()): ProjectContext {
	const workspace = findUvWorkspace(cwd);
	const nodeWorkspace = findNodeWorkspace(cwd);
	const projectRoot = workspace?.root ?? nodeWorkspace?.root ?? findProjectRoot(cwd) ?? cwd;
	const workspaceFiles =
		workspace === null ? [] : workspaceDependencyFiles(workspace);
	const nodeWorkspaceFiles =
		nodeWorkspace === null ? [] : nodeWorkspaceDependencyFiles(nodeWorkspace);
	const environmentWarnings: string[] = [];
	const targetEnvironment = findVenv(cwd, environmentWarnings);
	const sitePackagesDir =
		targetEnvironment === null ? null : getSitePackagesDir(targetEnvironment);
	const nodeModulesDir = findNodeModules(cwd);
	return {
		cwd,
		projectRoot,
		targetEnvironment,
		environmentWarnings,
		sitePackagesDir,
		nodeModulesDir,
		workspace,
		nodeWorkspace,
		workspaceDependencyFiles: workspaceFiles,
		nodeWorkspaceDependencyFiles: nodeWorkspaceFiles,
		dependencyFiles: [...workspaceFiles, ...nodeWorkspaceFiles],
	};
}

interface ProjectScan {
	skills: Skill[];
	candidates: Skill[];
	tree: PackageTree;
	warnings: string[];
	preserved: Set<string>;
}

function hasConanSelectionFlags(options: ConanFlags): boolean {
	return Boolean(
		options.conanRootRef ||
			options.conanLockfile ||
			(options.conanProfileHost?.length ?? 0) > 0 ||
			(options.conanProfileBuild?.length ?? 0) > 0 ||
			(options.conanSettingHost?.length ?? 0) > 0 ||
			(options.conanSettingBuild?.length ?? 0) > 0 ||
			(options.conanOptionHost?.length ?? 0) > 0 ||
			(options.conanOptionBuild?.length ?? 0) > 0,
	);
}

export function buildConanArgs(options: ConanFlags): string[] {
	const args: string[] = [];
	for (const profile of options.conanProfileHost ?? []) {
		args.push(`--profile:host=${profile}`);
	}
	for (const profile of options.conanProfileBuild ?? []) {
		args.push(`--profile:build=${profile}`);
	}
	for (const setting of options.conanSettingHost ?? []) {
		args.push(`--settings:host=${setting}`);
	}
	for (const setting of options.conanSettingBuild ?? []) {
		args.push(`--settings:build=${setting}`);
	}
	for (const option of options.conanOptionHost ?? []) {
		args.push(`--options:host=${option}`);
	}
	for (const option of options.conanOptionBuild ?? []) {
		args.push(`--options:build=${option}`);
	}
	if (options.conanLockfile) {
		args.push(`--lockfile=${options.conanLockfile}`);
	}
	return args;
}

function scanContext(
	context: ProjectContext,
	includeAll = false,
	conan: ConanFlags = {},
): ProjectScan {
	if (!conan.conan && hasConanSelectionFlags(conan)) {
		throw new InstallError("--conan-* options require --conan.");
	}
	const provenance = readConanProvenance(context.projectRoot);
	const inWorkspace = context.workspace !== null || context.nodeWorkspace !== null;
	const pythonDeps = getPythonTopLevelDepsFromFiles(
		inWorkspace ? context.workspaceDependencyFiles : [join(context.projectRoot, "pyproject.toml")],
	);
	const nodeDeps = getNodeTopLevelDepsFromFiles(
		inWorkspace ? context.nodeWorkspaceDependencyFiles : [join(context.projectRoot, "package.json")],
		false,
	);
	const tree = new PackageTree();
	const skills: Skill[] = [];
	const warnings = [...context.environmentWarnings];
	if (context.sitePackagesDir !== null) {
		const python = scanPythonDistributions(context.sitePackagesDir);
		tree.resolve(python, pythonDeps, "python");
		skills.push(...python.skills);
		warnings.push(...python.warnings);
	}
	if (context.workspace?.currentMember) {
		const memberVenv = `${context.workspace.currentMember}/.venv`;
		if (exists(memberVenv)) {
			warnings.push(
				`Ignoring member-local .venv in uv workspace: ${memberVenv}`,
			);
		}
	}
	if (context.nodeModulesDir !== null) {
		const node = scanNodePackages(context.nodeModulesDir);
		tree.resolve(node, nodeDeps, "npm");
		skills.push(...node.skills);
		warnings.push(...node.warnings);
	}
	if (conan.conan) {
		const conanScan = scanConanCache(context.projectRoot, conan, includeAll);
		const refs = new Set(conanScan.skills.map((skill) => skill.packageName));
		tree.resolve(
			{ skills: conanScan.skills, configPaths: new Map([...refs].map((name) => [name, new Set<string>()])), warnings: [] },
			refs,
			"conan",
		);
		skills.push(...conanScan.skills);
		warnings.push(...conanScan.warnings);
	}
	if (context.sitePackagesDir === null && context.nodeModulesDir === null && !conan.conan) {
		warnings.push(
			"No target Python environment with site-packages or node_modules was " +
				"found. Run from a project root after installing dependencies, for " +
				"example with 'uv sync' for Python or 'npm install' for Node.js.",
		);
	}
	const unique = tree.uniqueSkills(skills);
	const candidates = includeAll || (pythonDeps === null && nodeDeps === null)
		? unique
		: unique.filter((skill) => tree.roots(skill).size > 0);
	const preserved = conan.conan
		? new Set<string>()
		: preservedConanPaths(context.projectRoot, provenance);
	return { skills: unique, candidates, tree, warnings, preserved };
}

function scanConanCache(
	projectRoot: string,
	conan: ConanFlags,
	includeAll: boolean,
): ScanResult {
	let refs: Array<[string, string]>;
	try {
		refs = discoverConan(projectRoot, {
			rootRef: conan.conanRootRef,
			args: buildConanArgs(conan),
			includeAll,
		});
	} catch (error) {
		throw new InstallError(
			`Conan discovery failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	const result: ScanResult = { skills: [], warnings: [] };
	for (const [ref, exportDir] of refs) {
		const found = scanConanExport(exportDir, ref);
		result.skills.push(...found.skills);
		result.warnings.push(...found.warnings);
	}
	return result;
}

function preservedConanPaths(projectRoot: string, provenance: ConanProvenance): Set<string> {
	const preserved = new Set<string>();
	for (const [key, recordedTarget] of Object.entries(provenance)) {
		const linkPath = resolve(projectRoot, ...key.split("/"));
		try {
			const actual = resolve(dirname(linkPath), readlinkSync(linkPath));
			if (actual === resolve(recordedTarget)) {
				preserved.add(linkPath);
			}
		} catch {
			/* Missing or non-symlink entries are not preserved. */
		}
	}
	return preserved;
}

function printWarnings(warnings: string[]): void {
	for (const warning of warnings) {
		output.printWarning(warning);
	}
}

function displayPath(path: string | null | undefined, projectRoot: string): string {
	if (!path) {
		return "";
	}
	const relativePath = relative(resolve(projectRoot), resolve(path));
	if (relativePath === "") {
		return ".";
	}
	if (!relativePath.startsWith("..") && !isAbsolute(relativePath)) {
		return relativePath;
	}
	return path;
}

function targetPromptName(target: InstallTarget): string {
	if (target.name === "universal") {
		return "Agents (.agents/skills)";
	}
	if (target.name === "claude-compatible") {
		return "Claude Code (.claude/skills)";
	}
	return target.name;
}

function targetShortName(target: InstallTarget): string {
	if (target.name === "universal") {
		return "Agents";
	}
	if (target.name === "claude-compatible") {
		return "Claude Code";
	}
	return target.name;
}

function printContext(context: ProjectContext): void {
	output.printTitle("context");
	const rows: Array<Record<string, string>> = [
		{ Field: "Project root", Value: context.projectRoot },
	];
	if (context.workspace !== null) {
		rows.push({ Field: "Workspace root", Value: context.workspace.root });
		if (context.workspace.currentMember !== null) {
			rows.push({
				Field: "Workspace member",
				Value: context.workspace.currentMember,
			});
		}
	} else if (context.nodeWorkspace !== null) {
		rows.push({ Field: "Workspace root", Value: context.nodeWorkspace.root });
		if (context.nodeWorkspace.currentMember !== null) {
			rows.push({
				Field: "Workspace member",
				Value: context.nodeWorkspace.currentMember,
			});
		}
	}
	rows.push({
		Field: "Target Python environment",
		Value:
			context.targetEnvironment
				? displayPath(context.targetEnvironment, context.projectRoot)
				: "not found",
	});
	if (context.sitePackagesDir) {
		rows.push({
			Field: "Site-packages",
			Value: displayPath(context.sitePackagesDir, context.projectRoot),
		});
	}
	if (context.nodeModulesDir) {
		rows.push({
			Field: "node_modules",
			Value: displayPath(context.nodeModulesDir, context.projectRoot),
		});
	}
	output.printTable(["Field", "Value"], rows);
}

function printSkills(skills: Skill[], tree: PackageTree): void {
	if (tree.hasIncludes) {
		let printed = false;
		for (const { depth, label, skill } of tree.rows(skills, true)) {
			const details = skill ? "  " + skill.packageVersion + "  " + skill.description : "";
			output.printMessage("  ".repeat(depth) + label + details);
			printed = true;
		}
		if (printed) return;
	}
	if (skills.length === 0) {
		output.printMessage("No skills found in installed packages.");
		return;
	}
	output.printTable(
		["Skill", "Package", "Version", "Description"],
		skills.map((skill) => ({
			Skill: skill.name,
			Package: skill.packageName,
			Version: skill.packageVersion,
			Description: skill.description,
		})),
	);
}

function scanJsonPayload(context: ProjectContext, result: ProjectScan): Record<string, unknown> {
	return {
		project_root: context.projectRoot,
		workspace_root: context.workspace?.root ?? context.nodeWorkspace?.root ?? "",
		workspace_member:
			context.workspace?.currentMember ??
			context.nodeWorkspace?.currentMember ??
			"",
		dependency_files: context.dependencyFiles,
		target_environment: context.targetEnvironment ?? "",
		node_modules: context.nodeModulesDir ?? "",
		skills: result.candidates.map((skill) => ({
			name: skill.name,
			description: skill.description,
			package: skill.packageName,
			roots: [...result.tree.roots(skill)].sort(),
			version: skill.packageVersion,
			path: skill.skillDir,
		})),
		missing_includes: result.tree.missingIncludes(),
		warnings: result.warnings,
	};
}

function findCollisions(skills: Skill[]): Set<string> {
	const counts = new Map<string, number>();
	for (const skill of skills) {
		counts.set(skill.name, (counts.get(skill.name) ?? 0) + 1);
	}
	return new Set(
		[...counts.entries()]
			.filter(([, count]) => count > 1)
			.map(([name]) => name),
	);
}

function filterInstallableSkills({
	skills,
	selectedNames,
	collisions,
}: {
	skills: Skill[];
	selectedNames: string[];
	collisions: Set<string>;
}): Skill[] {
	if (collisions.size > 0) {
		output.printWarning(
			`Skipping colliding skill names: ${[...collisions].sort().join(", ")}`,
		);
	}

	const installable = skills.filter((skill) => !collisions.has(skill.name));
	if (selectedNames.length > 0) {
		const selected = new Set(selectedNames);
		return installable.filter((skill) => selected.has(skill.name));
	}
	return installable;
}

function installedStatuses({
	targets,
	skills,
	preserved,
}: {
	targets: InstallTarget[];
	skills: Skill[];
	preserved: Set<string>;
}): InstalledStatus[] {
	const skillsByDir = new Map(
		skills.map((skill) => [resolve(skill.skillDir), skill]),
	);
	const skillsByName = new Map(skills.map((skill) => [skill.name, skill]));
	const statuses: InstalledStatus[] = [];

	for (const target of targets) {
		for (const installed of listInstalledSkills(target.path)) {
			if (
				installed.name === TOOL_SKILL_NAME &&
				exists(`${installed.path}/${TOOL_SKILL_MARKER}`)
			) {
				continue;
			}
			const skill = installed.target
				? skillsByDir.get(resolve(installed.target))
				: null;
			let matchedSkill = skill ?? null;
			let status: InstalledStatus["status"] = "hand-authored";

			if (installed.type === "symlink") {
				if (installed.target === null || !exists(installed.target)) {
					status = "broken";
					matchedSkill = skillsByName.get(installed.name) ?? null;
				} else if (skill) {
					status =
						installed.name === skill.name ? "up to date" : "name mismatch";
				} else if (skillsByName.has(installed.name)) {
					matchedSkill = skillsByName.get(installed.name) ?? null;
					status = "outdated";
				} else {
					status = "orphaned";
				}
				if (preserved.has(resolve(installed.path))) {
					status = "conan (preserved)";
					matchedSkill = null;
				}
			}

			statuses.push({
				target,
				name: installed.name,
				type: installed.type,
				path: installed.path,
				targetPath: installed.target,
				status,
				skill: matchedSkill,
			});
		}
	}

	const installedNames = new Set(
		statuses
			.filter((status) =>
				["up to date", "outdated", "broken", "name mismatch", "conan (preserved)"].includes(
					status.status,
				),
			)
			.map((status) => `${status.target.name}\0${status.name}`),
	);
	for (const target of targets) {
		for (const skill of skills) {
			if (!installedNames.has(`${target.name}\0${skill.name}`)) {
				statuses.push({
					target,
					name: skill.name,
					type: "missing",
					path: `${target.path}/${skill.name}`,
					targetPath: skill.skillDir,
					status: "new",
					skill,
				});
			}
		}
	}
	return statuses;
}

function printStatusTable(statuses: InstalledStatus[], projectRoot: string): void {
	output.printTable(
		["Target", "Skill", "Status", "Path", "Source"],
		statuses.map((status) => ({
			Target: status.target.name,
			Skill: status.name,
			Status: output.styledStatus(status.status),
			Path: displayPath(status.path, projectRoot),
			Source: displayPath(status.targetPath, projectRoot),
		})),
	);
}

function printToolSkillStatusTable(
	statuses: ToolSkillStatus[],
	projectRoot: string,
): void {
	output.printTable(
		["Target", "Status", "Path"],
		statuses.map((status) => ({
			Target: status.target.name,
			Status: output.styledStatus(status.status),
			Path: displayPath(status.path, projectRoot),
		})),
	);
}

function printInstalledSkillsTable(
	statuses: InstalledStatus[],
	projectRoot: string,
): void {
	const installed = statuses.filter((status) => status.type !== "missing");
	if (installed.length === 0) {
		output.printMessage("No skills installed.");
		return;
	}
	printStatusTable(installed, projectRoot);
}

async function selectSkillsInteractive(skills: Skill[], tree: PackageTree): Promise<Skill[]> {
	printActionHeader("install");
	return checkbox<Skill>({
		message: "Select skills to install (press Space to select, Enter to confirm):",
		choices: [...tree.rows(skills)].map(({ depth, label, skill }) => {
			const name = "  ".repeat(depth) + label;
			return skill ? { name, short: label, value: skill } : new Separator(name);
		}),
	});
}

async function selectTargetsInteractive({
	projectRoot,
	defaultTargets,
}: {
	projectRoot: string;
	defaultTargets: InstallTarget[];
}): Promise<InstallTarget[]> {
	const defaultNames = new Set(defaultTargets.map((target) => target.name));
	return checkbox<InstallTarget>({
		message:
			"Select installation targets (press Space to select, Enter to confirm):",
		choices: getAllTargetDirs(projectRoot).map((target) => ({
			name: targetPromptName(target),
			value: target,
			checked: defaultNames.has(target.name),
		})),
		validate: (selected) =>
			selected.length > 0 || "Please select at least one installation target.",
	});
}

async function selectInstallTargets({
	projectRoot,
	includeClaude,
	interactive,
}: {
	projectRoot: string;
	includeClaude?: boolean;
	interactive: boolean;
}): Promise<InstallTarget[]> {
	if (!interactive) {
		return getTargetDirs(projectRoot, { includeClaude });
	}
	return selectTargetsInteractive({
		projectRoot,
		defaultTargets: getDefaultInstallTargetDirs(projectRoot),
	});
}

async function selectToolSkillInteractive(): Promise<boolean> {
	const selected = await checkbox<boolean>({
		message:
			"Copy the Library Skills tool skill into the project so agents know how to update, repair, and check managed skills?",
		choices: [
			{
				name: "Copy Library Skills tool skill",
				value: true,
				checked: true,
			},
		],
	});
	return selected.includes(true);
}

async function selectInstalledSkillsInteractive(
	statuses: InstalledStatus[],
): Promise<InstalledStatus[]> {
	const removable = statuses.filter((status) => status.type === "symlink");
	if (removable.length === 0) {
		return [];
	}
	return checkbox<InstalledStatus>({
		message: "Select skills to remove (press Space to select, Enter to confirm):",
		choices: removable.map((status) => ({
			name: `${status.name} [${targetShortName(status.target)}]`,
			value: status,
		})),
	});
}

function syncTargetDirs({
	projectRoot,
	includeClaude,
	yes,
	check,
}: {
	projectRoot: string;
	includeClaude?: boolean;
	yes?: boolean;
	check?: boolean;
}): InstallTarget[] {
	const targetsByName = new Map(
		getExistingTargetDirs(projectRoot).map((target) => [target.name, target]),
	);
	const defaultTargets =
		yes || check || includeClaude
			? getTargetDirs(projectRoot, { includeClaude })
			: getDefaultInstallTargetDirs(projectRoot);
	for (const target of defaultTargets) {
		targetsByName.set(target.name, target);
	}
	return [...targetsByName.values()];
}

function repairableStatuses(statuses: InstalledStatus[]): InstalledStatus[] {
	return statuses.filter(
		(status) =>
			status.type === "symlink" &&
			(status.status === "broken" || status.status === "outdated") &&
			status.skill !== null,
	);
}

function removableStatuses(statuses: InstalledStatus[]): InstalledStatus[] {
	return statuses.filter(
		(status) =>
			status.type === "symlink" &&
			(status.status === "orphaned" ||
				(status.status === "broken" && status.skill === null)),
	);
}

async function selectStatusesInteractive(
	statuses: InstalledStatus[],
	action: "repair" | "remove",
): Promise<InstalledStatus[]> {
	if (statuses.length === 0) {
		return [];
	}
	printActionHeader(action);
	return checkbox<InstalledStatus>({
		message: `Select skills to ${action} (press Space to select, Enter to confirm):`,
		choices: statuses.map((status) => ({
			name: `${status.name} [${targetShortName(status.target)}]`,
			value: status,
			checked: true,
		})),
	});
}

function repairSelected({
	statuses,
	projectRoot,
}: {
	statuses: InstalledStatus[];
	projectRoot: string;
}): number {
	let repairedCount = 0;
	const conanLinks: Array<{ linkPath: string; target: string }> = [];
	for (const status of statuses) {
		installSkill(status.skill as Skill, status.target.path);
		if ((status.skill as Skill).conanRef) {
			conanLinks.push({
				linkPath: status.path,
				target: resolve((status.skill as Skill).skillDir),
			});
		}
		output.printResult({
			action: "Repaired",
			name: status.name,
			target: status.target.name,
			path: displayPath(status.path, projectRoot),
		});
		repairedCount++;
	}
	recordConanLinks(projectRoot, conanLinks);
	return repairedCount;
}

function removeSelected({
	statuses,
	projectRoot,
}: {
	statuses: InstalledStatus[];
	projectRoot: string;
}): number {
	let removedCount = 0;
	const removedPaths: string[] = [];
	for (const status of statuses) {
		if (uninstallSkill(status.name, status.target.path)) {
			removedPaths.push(status.path);
			output.printResult({
				action: `Removed ${status.status} symlink`,
				name: status.name,
				target: status.target.name,
				path: displayPath(status.path, projectRoot),
			});
			removedCount++;
		} else {
			output.printMessage(`Not found: ${status.name} (${status.target.name})`);
		}
	}
	forgetConanLinks(projectRoot, removedPaths);
	return removedCount;
}

function installSelected({
	skills,
	targets,
	projectRoot,
	preserved,
	copy = false,
}: {
	skills: Skill[];
	targets: InstallTarget[];
	projectRoot: string;
	preserved: Set<string>;
	copy?: boolean;
}): number {
	let installedCount = 0;
	const conanLinks: Array<{ linkPath: string; target: string }> = [];
	const replacedPaths: string[] = [];
	for (const target of targets) {
		for (const skill of skills) {
			if (preserved.has(resolve(target.path, skill.name))) {
				output.printSkipped(skill.name, "existing Conan link preserved; pass --conan to manage it");
				continue;
			}
			try {
				const dest = installSkill(skill, target.path, { copy });
				if (!copy && skill.conanRef) {
					conanLinks.push({ linkPath: dest, target: resolve(skill.skillDir) });
				} else if (!copy) {
					replacedPaths.push(dest);
				}
				output.printResult({
					action: copy ? "Copied" : "Installed",
					name: skill.name,
					target: skill.packageName,
					path: displayPath(dest, projectRoot),
				});
				installedCount++;
			} catch (error) {
				if (error instanceof InstallError) {
					output.printSkipped(skill.name, error.message);
				} else {
					throw error;
				}
			}
		}
	}
	recordConanLinks(projectRoot, conanLinks);
	forgetConanLinks(projectRoot, replacedPaths);
	if (installedCount > 0 && !copy) {
		output.printHint(
			"These relative symlinks can be committed to Git when your project uses stable repo-local installs. They resolve after dependencies are installed.",
		);
	}
	return installedCount;
}

function getToolSkillTemplate(): string {
	return readFileSync(
		new URL("../src/tool_skill/SKILL.md", import.meta.url),
		"utf-8",
	);
}

function getToolSkillVersion(): string {
	const packageJson = JSON.parse(
		readFileSync(new URL("../../package.json", import.meta.url), "utf-8"),
	) as { version?: unknown };
	return typeof packageJson.version === "string" ? packageJson.version : "0.0.0";
}

async function syncToolSkill({
	targets,
	projectRoot,
	requested,
	check = false,
	interactive = false,
}: {
	targets: InstallTarget[];
	projectRoot: string;
	requested?: boolean;
	check?: boolean;
	interactive?: boolean;
}): Promise<{ changedCount: number; failed: boolean }> {
	if (requested === false) return { changedCount: 0, failed: false };
	const template = getToolSkillTemplate();
	const inspectTargets = requested ? targets : getAllTargetDirs(projectRoot);
	let statuses = inspectTargets.map((target) => inspectToolSkill(target.path, template));
	if (requested === undefined) {
		const missing = statuses.filter((status) =>
			status.status === "tool skill: missing" &&
			targets.some((target) => target.path === status.target.path),
		);
		statuses = statuses.filter((status) => status.status === "tool skill: stale");
		if (interactive && missing.length > 0 && (await selectToolSkillInteractive())) {
			statuses.push(...missing);
		}
	}
	if (!statuses.length) return { changedCount: 0, failed: false };
	output.printLine();
	printToolSkillStatusTable(statuses, projectRoot);

	const drift = statuses.filter(
		(status) => status.status !== "tool skill: up to date",
	);
	if (check) {
		return { changedCount: 0, failed: drift.length > 0 };
	}

	let changedCount = 0;
	let failed = false;
	for (const status of drift) {
		try {
			installToolSkill({
				targetDir: status.target.path,
				template,
				version: getToolSkillVersion(),
			});
		} catch (error) {
			if (error instanceof ToolSkillError) {
				output.printSkipped("tool skill", error.message);
				failed = true;
				continue;
			}
			/* v8 ignore next -- defensive rethrow for unexpected installer failures. */
			throw error;
		}
		output.printResult({
			action: "Copied",
			name: "library-skills",
			target: status.target.name,
			path: displayPath(status.path, projectRoot),
		});
		changedCount++;
	}
	return { changedCount, failed };
}

async function sync(options: GlobalOptions): Promise<void> {
	const context = getProjectContext();
	const selectedNames = options.skill ?? [];
	const result = scanContext(context, options.all || selectedNames.length > 0, options);
	let targets = syncTargetDirs({
		projectRoot: context.projectRoot,
		includeClaude: options.claude,
		yes: options.yes,
		check: options.check,
	});

	printContext(context);
	output.printLine();
	printWarnings(result.warnings);
	if (result.warnings.length > 0) {
		output.printLine();
	}

	const collisions = findCollisions(result.skills);
	const candidateSkills = result.candidates;
	const candidateSkillNames = new Set(
		candidateSkills.map((skill) => skill.name),
	);
	const statuses = installedStatuses({
		targets,
		preserved: result.preserved,
		skills: result.skills.filter((skill) => !collisions.has(skill.name)),
	});
	const visibleStatuses = statuses.filter(
		(status) => status.status !== "new" || candidateSkillNames.has(status.name),
	);

	if (visibleStatuses.length > 0) {
		output.printTitle("status");
		printStatusTable(visibleStatuses, context.projectRoot);
	} else {
		output.printMessage("No installed or discovered skills found.");
	}

	const drift = statuses.filter((status) =>
		["broken", "outdated", "name mismatch", "orphaned"].includes(status.status),
	);
	if (options.check) {
		const { failed } = await syncToolSkill({
			targets: getTargetDirs(context.projectRoot, { includeClaude: options.claude }),
			projectRoot: context.projectRoot,
			requested: options.toolSkill,
			check: true,
		});
		if (failed || drift.length > 0 || collisions.size > 0) process.exitCode = 1;
		return;
	}

	const repairable = repairableStatuses(drift);
	const removable = removableStatuses(drift);
	if (drift.length > 0) {
		output.printTitle("attention");
		output.printWarning("Some installed skills need attention.");
		output.printMessage("Select the skills to install, repair, or remove.");
		output.printHint("Repairs and removals apply to managed symlinks.");
	}
	const selectedRepairs = options.yes
		? repairable
		: await selectStatusesInteractive(repairable, "repair");
	const selectedRemovals = options.yes
		? removable
		: await selectStatusesInteractive(removable, "remove");
	if (selectedRepairs.length > 0) {
		output.printLine();
		repairSelected({ statuses: selectedRepairs, projectRoot: context.projectRoot });
	}
	if (selectedRemovals.length > 0) {
		output.printLine();
		removeSelected({ statuses: selectedRemovals, projectRoot: context.projectRoot });
	}

	const installable = filterInstallableSkills({
		skills: candidateSkills,
		selectedNames,
		collisions,
	});
	let selected = options.all || selectedNames.length ? installable : [];
	if (
		selected.length === 0 &&
		!options.yes &&
		selectedNames.length === 0 &&
		!options.all &&
		options.toolSkill !== true
	) {
		const newSkills = visibleStatuses
			.filter((status) => status.status === "new" && status.skill !== null)
			.map((status) => status.skill as Skill);
		if (newSkills.length > 0) {
			selected = await selectSkillsInteractive(result.tree.uniqueSkills(newSkills), result.tree);
		}
	}

	if (selected.length > 0) {
		targets = await selectInstallTargets({
			projectRoot: context.projectRoot,
			includeClaude: options.claude,
			interactive: !options.yes && !options.claude,
		});
		if (targets.length === 0) {
			output.printMessage("No installation targets selected.");
		} else {
			output.printLine();
			const installedCount = installSelected({
				skills: selected,
				preserved: result.preserved,
				targets,
				projectRoot: context.projectRoot,
				copy: options.copy,
			});
			output.printLine();
			output.printSummary({ "installed skill targets": installedCount });
		}
	}
	const { changedCount: toolSkillChanges, failed: toolSkillFailed } = await syncToolSkill({
		targets,
		projectRoot: context.projectRoot,
		requested: options.toolSkill,
		interactive: !options.yes,
	});
	if (toolSkillFailed) process.exitCode = 1;
	if (
		selectedRepairs.length === 0 &&
		selectedRemovals.length === 0 &&
		selected.length === 0 &&
		toolSkillChanges === 0 &&
		!toolSkillFailed
	) {
		output.printSummary({});
	}
}

function scanCommand(options: ScanOptions): void {
	const context = getProjectContext();
	const result = scanContext(context, options.all, options);
	if (options.json) {
		console.log(JSON.stringify(scanJsonPayload(context, result), null, 2));
		return;
	}

	printContext(context);
	output.printLine();
	printWarnings(result.warnings);
	if (result.warnings.length > 0) {
		output.printLine();
	}
	printSkills(result.candidates, result.tree);
}

function listCommand(options: ListOptions): void {
	const context = getProjectContext();
	const result = scanContext(context, options.all, options);
	const targets = getExistingTargetDirs(context.projectRoot, {
		includeClaude: options.claude,
	});
	const statuses = installedStatuses({ targets, skills: result.skills, preserved: result.preserved });

	if (options.json) {
		const payload = scanJsonPayload(context, result);
		console.log(
			JSON.stringify(
				{
					...payload,
					installed: statuses
						.filter((status) => status.type !== "missing")
						.map((status) => ({
							target: status.target.name,
							name: status.name,
							status: status.status,
							path: status.path,
							source: status.targetPath ?? "",
						})),
				},
				null,
				2,
			),
		);
		return;
	}

	printWarnings(result.warnings);
	if (options.installed) {
		printInstalledSkillsTable(statuses, context.projectRoot);
	} else {
		printSkills(result.candidates, result.tree);
	}
}

async function installCommand(options: InstallOptions, toolSkill?: boolean): Promise<void> {
	const context = getProjectContext();
	const selectedNames = options.skill ?? [];
	const result = scanContext(context, options.all || selectedNames.length > 0, options);
	printWarnings(result.warnings);
	const skills = filterInstallableSkills({
		skills: result.candidates,
		selectedNames,
		collisions: findCollisions(result.skills),
	});
	let selected = selectedNames.length || options.all ? skills : [];
	if (skills.length && !selectedNames.length && !options.all && !options.yes) {
		selected = await selectSkillsInteractive(skills, result.tree);
	}

	if (selected.length === 0) {
		output.printMessage("No skills selected.");
		return;
	}

	const targets = await selectInstallTargets({
		projectRoot: context.projectRoot,
		includeClaude: options.claude,
		interactive: !options.yes && !options.claude,
	});
	if (targets.length === 0) {
		output.printMessage("No installation targets selected.");
		return;
	}

	const installedCount = installSelected({
		skills: selected,
		preserved: result.preserved,
		targets,
		projectRoot: context.projectRoot,
		copy: options.copy,
	});
	output.printLine();
	output.printSummary({ "installed skill targets": installedCount });
	const { failed } = await syncToolSkill({ targets, projectRoot: context.projectRoot, requested: toolSkill });
	if (failed) process.exitCode = 1;
}

async function removeCommand(
	skillNames: string[],
	options: ConanFlags & { claude?: boolean; yes?: boolean },
): Promise<void> {
	const context = getProjectContext();
	const result = scanContext(context, true, options);
	const targets = getExistingTargetDirs(context.projectRoot, {
		includeClaude: options.claude,
	});
	const statuses = installedStatuses({ targets, skills: result.skills, preserved: result.preserved }).filter(
		(status) => status.status !== "conan (preserved)",
	);

	let selectedStatuses: InstalledStatus[] = [];
	if (skillNames.length > 0) {
		const selected = new Set(skillNames);
		selectedStatuses = statuses.filter(
			(status) => selected.has(status.name) && status.type === "symlink",
		);
	} else if (!options.yes) {
		selectedStatuses = await selectInstalledSkillsInteractive(statuses);
	}

	if (selectedStatuses.length === 0) {
		output.printMessage("No skills selected.");
		return;
	}

	const removedPaths: string[] = [];
	for (const status of selectedStatuses) {
		if (uninstallSkill(status.name, status.target.path)) {
			removedPaths.push(status.path);
			output.printResult({
				action: "Removed",
				name: status.name,
				target: status.target.name,
				path: displayPath(status.path, context.projectRoot),
			});
		} else {
			output.printMessage(`Not found: ${status.name} (${status.target.name})`);
		}
	}
	forgetConanLinks(context.projectRoot, removedPaths);
}

function addConanOptions(command: Command): Command {
	return command
		.option("--conan", "Discover skills from the Conan cache")
		.option("--conan-root-ref <ref>", "Exact cached Conan root export to scan: name/version[@user/channel]#revision")
		.option("--conan-profile-host <name>", "Conan host profile (repeatable)", collect, [])
		.option("--conan-profile-build <name>", "Conan build profile (repeatable)", collect, [])
		.option("--conan-setting-host <value>", "Conan host setting (repeatable)", collect, [])
		.option("--conan-setting-build <value>", "Conan build setting (repeatable)", collect, [])
		.option("--conan-option-host <value>", "Conan host option (repeatable)", collect, [])
		.option("--conan-option-build <value>", "Conan build option (repeatable)", collect, [])
		.option("--conan-lockfile <path>", "Conan lockfile to use");
}

export function createProgram(): Command {
	const program = new Command().enablePositionalOptions();
	program
		.name("library-skills")
		.description(
			"Discover and reconcile agent skills from installed library packages.",
		)
		.option("--claude", "Also manage .claude/skills alongside .agents/skills")
		.option("-y, --yes", "Skip confirmation prompts")
		.option("--check", "Validate only; exit 1 if installs drift")
		.option("--all", "Install all newly discovered unmanaged skills")
		.option("--copy", "Copy files instead of creating symlinks")
		.option("--tool-skill", "Copy the Library Skills tool skill into the project")
		.option("--no-tool-skill", "Skip Library Skills tool skill management")
		.option(
			"-s, --skill <name>",
			"Install a specific discovered skill by name",
			collect,
			[],
		);
	addConanOptions(program).action(async (options: GlobalOptions) => {
		await sync(options);
	});

	addConanOptions(
		program
			.command("scan")
			.description("Discover skills in installed packages.")
			.option("--json", "Output as JSON")
			.option("--all", "Include skills from transitive dependencies"),
	).action((options: ScanOptions) => {
		scanCommand(options);
	});

	addConanOptions(
		program
			.command("list")
			.description("List discovered or currently installed skills.")
			.option("--installed", "Only show installed skills")
			.option("--json", "Output as JSON")
			.option("--claude", "Also include .claude/skills alongside .agents/skills")
			.option("--all", "Include skills from transitive dependencies"),
	).action((options: ListOptions) => {
		listCommand(options);
	});

	addConanOptions(
		program
			.command("install")
			.description("Install skills from installed packages.")
			.option(
				"--claude",
				"Also install in .claude/skills alongside .agents/skills",
			)
			.option("-y, --yes", "Skip interactive selection")
			.option("--all", "Install all newly discovered unmanaged skills")
			.option(
				"-s, --skill <name>",
				"Install a specific discovered skill by name",
				collect,
				[],
			)
			.option("--copy", "Copy files instead of creating symlinks"),
	).action(async (options: InstallOptions) => {
		await installCommand(options, program.opts<GlobalOptions>().toolSkill);
	});

	addConanOptions(program
		.command("remove")
		.description("Remove installed symlinked skills.")
		.argument("[skills...]", "Names of skills to remove")
		.option(
			"--claude",
			"Also remove from .claude/skills alongside .agents/skills",
		)
		.option("-y, --yes", "Skip interactive selection"))
		.action(
			async (
				skillNames: string[],
				options: ConanFlags & { claude?: boolean; yes?: boolean },
			) => {
				await removeCommand(skillNames, options);
			},
		);

	return program;
}

export async function main(argv = process.argv): Promise<void> {
	try {
		await createProgram().parseAsync(argv);
	} catch (error) {
		if (error instanceof InstallError) {
			console.error(error.message);
			process.exitCode = 1;
			return;
		}
		/* v8 ignore next -- unexpected errors are rethrown unchanged */
		throw error;
	}
}

function collect(value: string, previous: string[]): string[] {
	previous.push(value);
	return previous;
}

function exists(path: string): boolean {
	try {
		statSync(path);
		return true;
	} catch {
		return false;
	}
}

/* v8 ignore next 16 -- direct executable entrypoint is exercised by the packaged CLI, not in-process tests. */
if (
	process.argv[1] &&
	realpathSync(fileURLToPath(import.meta.url)) ===
		realpathSync(resolve(process.argv[1]))
) {
	main().catch((error: unknown) => {
		console.error(error);
		process.exit(1);
	});
}

export const testing = {
	filterInstallableSkills,
	findCollisions,
	getToolSkillTemplate,
	getToolSkillVersion,
	getProjectContext,
	installSelected,
	installedStatuses,
	listCommand,
	removableStatuses,
	removeSelected,
	repairSelected,
	repairableStatuses,
	scanCommand,
	selectStatusesInteractive,
	selectToolSkillInteractive,
	syncToolSkill,
	syncTargetDirs,
	sync,
	displayPath,
	targetPromptName,
	targetShortName,
	printTable: output.printTable,
	printSummary: output.printSummary,
};
