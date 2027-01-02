import {
	existsSync,
	readFileSync,
	readdirSync,
	realpathSync,
	statSync,
} from "node:fs";
import {
	basename,
	dirname,
	isAbsolute,
	join,
	relative,
	resolve,
	sep,
} from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "csv-parse/sync";
import { parseDocument } from "yaml";

export interface Skill {
	name: string;
	description: string;
	path: string;
	packageName: string;
	skillDir: string;
	packageVersion: string;
	conanRef?: string;
}

export interface ScanResult {
	skills: Skill[];
	warnings: string[];
	environmentPath?: string;
}

export interface PackageScan extends ScanResult {
	// An empty set records an installed package without an include declaration.
	configPaths: Map<string, Set<string>>;
}

const CONFIG_PATH = ".agents/library-skills.json";

interface DistributionInfo {
	name: string;
	version: string;
}

const SKILL_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

export function scanPythonDistributions(sitePackages: string): PackageScan {
	const result: PackageScan = { skills: [], warnings: [], configPaths: new Map() };
	const seenSkillDirs = new Set<string>();

	if (!isDirectory(sitePackages)) {
		result.warnings.push(`Site-packages directory not found: ${sitePackages}`);
		return result;
	}

	for (const distInfo of readdirSync(sitePackages)
		.filter((entry) => entry.endsWith(".dist-info"))
		.sort()
		.map((entry) => join(sitePackages, entry))) {
		if (!isDirectory(distInfo)) {
			continue;
		}

		const dist = readDistributionInfo(distInfo);
		if (dist === null) {
			result.warnings.push(
				`Skipping invalid distribution metadata: ${distInfo}`,
			);
			continue;
		}

		const name = normalizePackageName(dist.name);
		const configPaths = result.configPaths.get(name) ?? new Set<string>();
		result.configPaths.set(name, configPaths);
		const found = scanDistributionRecords({
			configPaths,
			sitePackages,
			distInfo,
			packageName: dist.name,
			packageVersion: dist.version,
			seenSkillDirs,
		});
		result.skills.push(...found.skills);
		result.warnings.push(...found.warnings);

		if (found.skills.length && configPaths.size) {
			continue;
		}
		const sourceRoot = readEditableSourceRoot(distInfo);
		if (!sourceRoot) {
			continue;
		}
		const agentsDirs = editableAgentsDirs(sourceRoot, sitePackages);
		if (!configPaths.size) {
			for (const agents of agentsDirs) {
				const config = join(agents, "library-skills.json");
				if (isFile(config) && ownedEditablePath(realpathOrResolve(config), sourceRoot, sitePackages)) {
					configPaths.add(config);
				}
			}
		}
		if (!found.skills.length) {
			const fallback = scanEditableSkills({
				agentsDirs,
				sourceRoot,
				sitePackages,
				packageName: dist.name,
				packageVersion: dist.version,
				seenSkillDirs,
			});
			result.skills.push(...fallback.skills);
			result.warnings.push(...fallback.warnings);
		}
	}

	return result;
}

export function scanNodePackages(nodeModules: string): PackageScan {
	const result: PackageScan = { skills: [], warnings: [], configPaths: new Map() };
	const bySource = new Map<string, Skill | null>();

	if (!isDirectory(nodeModules)) {
		result.warnings.push(`node_modules directory not found: ${nodeModules}`);
		return result;
	}

	for (const packageRoot of iterNodePackageRoots(nodeModules)) {
		const packageInfo = readNodePackageInfo(packageRoot);
		if (packageInfo === null) {
			result.warnings.push(`Skipping invalid package metadata: ${packageRoot}`);
			continue;
		}

		const packageName = relative(nodeModules, packageRoot).split(sep).join("/");
		const configPaths = result.configPaths.get(packageName) ?? new Set<string>();
		result.configPaths.set(packageName, configPaths);
		const config = join(packageRoot, CONFIG_PATH);
		if (isFile(config)) {
			configPaths.add(config);
		}

		for (const skillMd of findSkillMarkdownFiles(join(packageRoot, ".agents"))) {
			const skillDir = realpathOrResolve(dirname(skillMd));
			const existing = bySource.get(skillDir);
			if (existing !== undefined) {
				if (existing && existing.packageName !== packageName) {
					result.skills.push({ ...existing, packageName, packageVersion: packageInfo.version });
				}
				continue;
			}

			const [skill, warning] = loadSkill({
				skillDir,
				skillMd: realpathOrResolve(skillMd),
				packageName,
				packageVersion: packageInfo.version,
			});
			bySource.set(skillDir, skill);
			if (skill) {
				result.skills.push(skill);
			} else if (warning) {
				result.warnings.push(warning);
			}
		}
	}

	return result;
}

export function scanConanExport(exportDir: string, ref: string): ScanResult {
	const result: ScanResult = { skills: [], warnings: [] };
	const packageName = ref.split("/")[0];
	const packageVersion = ref.includes("/") ? ref.split("/")[1].split(/[@#]/)[0] : "";
	for (const skillMd of findSkillMarkdownFiles(join(exportDir, ".agents"))) {
		const [skill, warning] = loadSkill({
			skillDir: realpathOrResolve(dirname(skillMd)),
			skillMd: realpathOrResolve(skillMd),
			packageName,
			packageVersion,
		});
		if (skill) {
			result.skills.push({ ...skill, conanRef: ref });
		} else if (warning) {
			result.warnings.push(warning);
		}
	}
	return result;
}

function iterNodePackageRoots(nodeModules: string): string[] {
	const packageRoots: string[] = [];
	for (const entry of readdirSync(nodeModules).sort()) {
		const fullPath = join(nodeModules, entry);
		if (!isDirectory(fullPath)) {
			continue;
		}
		if (entry.startsWith(".")) {
			continue;
		}
		if (entry.startsWith("@")) {
			for (const scopedEntry of readdirSync(fullPath).sort()) {
				const scopedPath = join(fullPath, scopedEntry);
				if (isDirectory(scopedPath)) {
					packageRoots.push(scopedPath);
				}
			}
		} else {
			packageRoots.push(fullPath);
		}
	}
	return packageRoots;
}

function readNodePackageInfo(packageRoot: string): DistributionInfo | null {
	let data: unknown;
	try {
		data = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
	} catch {
		return null;
	}

	if (!isRecord(data)) {
		return null;
	}
	const name = data["name"];
	if (typeof name !== "string" || name === "") {
		return null;
	}
	const version = data["version"];
	return { name, version: typeof version === "string" ? version : "" };
}

function findSkillMarkdownFiles(agentsDir: string): string[] {
	const skillsRoot = join(agentsDir, "skills");
	if (!isDirectory(skillsRoot)) {
		return [];
	}
	return readdirSync(skillsRoot)
		.sort()
		.map((entry) => join(skillsRoot, entry, "SKILL.md"))
		.filter((skillMd) => existsSync(skillMd));
}

function readDistributionInfo(distInfo: string): DistributionInfo | null {
	let metadataText: string;
	try {
		metadataText = readFileSync(join(distInfo, "METADATA"), "utf8");
	} catch {
		return null;
	}

	const headers = parseMetadataHeaders(metadataText);
	const name = headers.get("name");
	if (!name) {
		return null;
	}

	return { name, version: headers.get("version") ?? "" };
}

function parseMetadataHeaders(text: string): Map<string, string> {
	const headers = new Map<string, string>();
	let currentKey: string | undefined;

	for (const line of text.split(/\r?\n/)) {
		if (line === "") {
			break;
		}
		if (/^\s/.test(line) && currentKey) {
			headers.set(
				currentKey,
				`${headers.get(currentKey) ?? ""} ${line.trim()}`,
			);
			continue;
		}
		const index = line.indexOf(":");
		if (index === -1) {
			continue;
		}
		currentKey = line.slice(0, index).trim().toLowerCase();
		headers.set(currentKey, line.slice(index + 1).trim());
	}

	return headers;
}

function scanDistributionRecords({
	configPaths,
	sitePackages,
	distInfo,
	packageName,
	packageVersion,
	seenSkillDirs,
}: {
	configPaths: Set<string>;
	sitePackages: string;
	distInfo: string;
	packageName: string;
	packageVersion: string;
	seenSkillDirs: Set<string>;
}): ScanResult {
	const result: ScanResult = { skills: [], warnings: [] };
	let recordText: string;
	try {
		recordText = readFileSync(join(distInfo, "RECORD"), "utf8");
	} catch {
		return result;
	}

	const rows = parse(recordText, {
		relaxColumnCount: true,
		skipEmptyLines: true,
	}) as string[][];

	for (const row of rows) {
		const installedPath = row[0];
		if (installedPath === CONFIG_PATH || installedPath.endsWith("/" + CONFIG_PATH)) {
			configPaths.add(resolve(sitePackages, installedPath));
			continue;
		}
		if (!isSkillFileRecord(installedPath)) {
			continue;
		}

		const skillMd = resolve(sitePackages, installedPath);
		const skillDir = dirname(skillMd);
		const resolvedSkillDir = realpathOrResolve(skillDir);
		if (seenSkillDirs.has(resolvedSkillDir)) {
			continue;
		}
		seenSkillDirs.add(resolvedSkillDir);

		const [skill, warning] = loadSkill({
			skillDir,
			skillMd,
			packageName,
			packageVersion,
		});
		if (skill) {
			result.skills.push(skill);
		} else if (warning) {
			result.warnings.push(warning);
		}
	}

	return result;
}

function isSkillFileRecord(installedPath: string): boolean {
	const parts = installedPath.split("/").filter((part) => part.length > 0);
	for (const [index, part] of parts.entries()) {
		if (part !== ".agents") {
			continue;
		}
		if (
			parts.length > index + 3 &&
			parts[index + 1] === "skills" &&
			parts.at(-1) === "SKILL.md"
		) {
			return true;
		}
	}
	return false;
}

function scanEditableSkills({
	agentsDirs,
	sourceRoot,
	sitePackages,
	packageName,
	packageVersion,
	seenSkillDirs,
}: {
	agentsDirs: string[];
	sourceRoot: string;
	sitePackages: string;
	packageName: string;
	packageVersion: string;
	seenSkillDirs: Set<string>;
}): ScanResult {
	const result: ScanResult = { skills: [], warnings: [] };
	for (const skillMd of agentsDirs.flatMap(findSkillMarkdownFiles).sort()) {
		const resolvedSkillMd = realpathOrResolve(skillMd);
		if (!ownedEditablePath(resolvedSkillMd, sourceRoot, sitePackages)) {
			continue;
		}

		const skillDir = dirname(resolvedSkillMd);
		if (seenSkillDirs.has(skillDir)) {
			continue;
		}
		seenSkillDirs.add(skillDir);

		const [skill, warning] = loadSkill({
			skillDir,
			skillMd: resolvedSkillMd,
			packageName,
			packageVersion,
		});
		if (skill) {
			result.skills.push(skill);
		} else if (warning) {
			result.warnings.push(warning);
		}
	}

	return result;
}

function readEditableSourceRoot(distInfo: string): string | null {
	let data: unknown;
	try {
		data = JSON.parse(readFileSync(join(distInfo, "direct_url.json"), "utf8"));
	} catch {
		return null;
	}

	if (!isRecord(data)) {
		return null;
	}
	const dirInfo = data["dir_info"];
	if (!isRecord(dirInfo) || dirInfo["editable"] !== true) {
		return null;
	}
	const url = data["url"];
	if (typeof url !== "string") {
		return null;
	}

	let sourceRoot: string;
	try {
		sourceRoot = fileURLToPath(url);
	} catch {
		return null;
	}

	return isDirectory(sourceRoot) ? realpathOrResolve(sourceRoot) : null;
}

function editableAgentsDirs(sourceRoot: string, sitePackages: string): string[] {
	const agentsDirs: string[] = [];
	const pending = [sourceRoot];
	while (pending.length) {
		const directory = pending.pop()!;
		if (
			directory !== sourceRoot &&
			(directory === sitePackages ||
				isFile(join(directory, "pyproject.toml")) ||
				isFile(join(directory, "pyvenv.cfg")))
		) {
			continue;
		}
		// Avoid entering other projects, installed dependencies and generated directories.
		let entries;
		try {
			entries = readdirSync(directory, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			const path = join(directory, entry.name);
			if (entry.name === ".agents" && isDirectory(path)) {
				agentsDirs.push(path);
			} else if (
				entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "node_modules"
			) {
				pending.push(path);
			}
		}
	}
	return agentsDirs;
}

function ownedEditablePath(resolved: string, sourceRoot: string, sitePackages: string): boolean {
	return isRelativeTo(resolved, sourceRoot) && !isRelativeTo(resolved, sitePackages);
}

function isFile(path: string): boolean {
	return statSync(path, { throwIfNoEntry: false })?.isFile() === true;
}

function loadSkill({
	skillDir,
	skillMd,
	packageName,
	packageVersion,
}: {
	skillDir: string;
	skillMd: string;
	packageName: string;
	packageVersion: string;
}): [Skill | null, string | null] {
	const [metadata, warning] = parseSkillFrontmatter(skillMd);
	if (warning) {
		return [null, `${skillMd}: ${warning}`];
	}

	const name = metadata["name"] ?? "";
	const description = metadata["description"] ?? "";
	const validationError = validateSkillMetadata({
		name,
		description,
		parentDirName: basename(skillDir),
	});
	if (validationError) {
		return [null, `${skillMd}: ${validationError}`];
	}

	return [
		{
			name,
			description,
			path: skillMd,
			packageName,
			packageVersion,
			skillDir,
		},
		null,
	];
}

function parseSkillFrontmatter(
	skillMd: string,
): [Record<string, string>, string | null] {
	let text: string;
	try {
		text = readFileSync(skillMd, "utf8");
	} catch (error) {
		return [{}, `could not read SKILL.md (${String(error)})`];
	}

	if (!text.startsWith("---")) {
		return [{}, "missing YAML frontmatter"];
	}

	const end = text.indexOf("\n---", 3);
	if (end === -1) {
		return [{}, "unterminated YAML frontmatter"];
	}

	const metadata: Record<string, string> = {};
	const document = parseDocument(text.slice(3, end));
	if (document.errors.length > 0) {
		return [{}, `invalid YAML frontmatter (${document.errors[0].message})`];
	}

	const parsed = document.toJSON();
	if (parsed === null || parsed === undefined) {
		return [metadata, null];
	}
	if (typeof parsed !== "object" || Array.isArray(parsed)) {
		return [{}, "YAML frontmatter must be a mapping"];
	}

	for (const key of ["name", "description"]) {
		const value = (parsed as Record<string, unknown>)[key];
		if (typeof value === "string") {
			metadata[key] = value.trim();
		}
	}

	return [metadata, null];
}

function validateSkillMetadata({
	name,
	description,
	parentDirName,
}: {
	name: string;
	description: string;
	parentDirName: string;
}): string | null {
	if (!name) {
		return "missing required 'name' field";
	}
	if (!SKILL_NAME_RE.test(name) || name.includes("--")) {
		return "invalid 'name' field; use lowercase letters, numbers, and hyphens only";
	}
	if (name !== parentDirName) {
		return `'name' field must match parent directory name (${parentDirName})`;
	}
	if (!description) {
		return "missing required 'description' field";
	}
	if (description.length > 1024) {
		return "'description' field must be at most 1024 characters";
	}
	return null;
}

export function normalizePackageName(name: string): string {
	return name.replace(/[-_.]+/g, "-").toLowerCase();
}

function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

function isRelativeTo(path: string, parent: string): boolean {
	const childPath = resolve(path);
	const parentPath = resolve(parent);
	const childRelative = relative(parentPath, childPath);
	return (
		childRelative === "" ||
		(!childRelative.startsWith("..") && !isAbsolute(childRelative))
	);
}

export function realpathOrResolve(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const testing = {
	findSkillMarkdownFiles,
	editableAgentsDirs,
	iterNodePackageRoots,
	isSkillFileRecord,
	realpathOrResolve,
	readNodePackageInfo,
	readEditableSourceRoot,
};
