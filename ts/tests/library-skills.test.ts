import {
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import checkbox, { Separator } from "@inquirer/checkbox";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createProgram, buildConanArgs, main, testing as cliTesting } from "../src/cli.js";
import { discover as discoverConan } from "../src/conan.js";
import {
  getNodeTopLevelDeps,
  getNodeTopLevelDepsFromFiles,
  getPythonTopLevelDeps,
  getPythonTopLevelDepsFromFiles,
  getTopLevelDeps,
  testing as depsTesting,
} from "../src/deps.js";
import {
  getDefaultInstallTargetDirs,
  getExistingTargetDirs,
  getTargetDirs,
  inspectToolSkill,
  InstallError,
  installSkill,
  installToolSkill,
  listInstalledSkills,
  testing as installerTesting,
  TOOL_SKILL_MARKER,
  TOOL_SKILL_NAME,
  uninstallSkill,
} from "../src/installer.js";
import {
  findProjectRoot,
  findNodeModules,
  findVenv,
  getSitePackagesDir,
} from "../src/python-env.js";
import {
  findNodeWorkspace,
  findUvWorkspace,
  nodeWorkspaceDependencyFiles,
  workspaceDependencyFiles,
} from "../src/workspace.js";
import {
  normalizePackageName,
  scanNodePackages,
  scanPythonDistributions,
  testing as scannerTesting,
  type Skill,
} from "../src/scanner.js";

vi.mock("../src/conan.js", () => ({ discover: vi.fn(() => []) }));

vi.mock("@inquirer/checkbox", async (importOriginal) => ({
  ...await importOriginal<typeof import("@inquirer/checkbox")>(),
  default: vi.fn(),
}));

let tempDirs: string[] = [];
let originalCwd: string;
let originalEnv: NodeJS.ProcessEnv;

beforeEach(() => {
  originalCwd = process.cwd();
  originalEnv = { ...process.env };
  vi.mocked(checkbox).mockReset();
});

afterEach(() => {
  process.chdir(originalCwd);
  process.env = originalEnv;
  process.exitCode = undefined;
  for (const directory of tempDirs.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

function getToolSkillTemplate(): string {
  return cliTesting.getToolSkillTemplate();
}

function inspectTestToolSkill(targetDir: string) {
  return inspectToolSkill(targetDir, getToolSkillTemplate());
}

function installTestToolSkill(targetDir: string): string {
  return installToolSkill({
    targetDir,
    template: getToolSkillTemplate(),
    version: cliTesting.getToolSkillVersion(),
  });
}

test("scans Python distribution RECORD entries for valid skills", () => {
  const sitePackages = tempDir();
  writeDistribution({
    sitePackages,
    distInfoName: "example_pkg-1.0.0.dist-info",
    packageName: "Example-Pkg",
    version: "1.0.0",
    records: ["example_pkg/.agents/skills/hello/SKILL.md,,"],
  });
  writeSkill(
    join(sitePackages, "example_pkg", ".agents", "skills", "hello"),
    "hello",
    "Greets a user.",
  );

  const result = scanPythonDistributions(sitePackages);

  expect(result.warnings).toEqual([]);
  expect(result.skills).toMatchObject([
    {
      name: "hello",
      description: "Greets a user.",
      packageName: "Example-Pkg",
      packageVersion: "1.0.0",
    },
  ]);
});

test("scanner parses folded skill descriptions", () => {
  const sitePackages = tempDir();
  writeDistribution({
    sitePackages,
    distInfoName: "example_pkg-1.0.0.dist-info",
    packageName: "Example-Pkg",
    version: "1.0.0",
    records: ["example_pkg/.agents/skills/hello/SKILL.md,,"],
  });
  writeRawSkill(
    join(sitePackages, "example_pkg", ".agents", "skills", "hello"),
    "---\n" +
      "name: hello\n" +
      "description: >\n" +
      "  This is a very long\n" +
      "  sentence that should be\n" +
      "  parsed as a single line.\n" +
      "---\n",
  );

  const result = scanPythonDistributions(sitePackages);

  expect(result.warnings).toEqual([]);
  expect(result.skills).toMatchObject([
    {
      name: "hello",
      description: "This is a very long sentence that should be parsed as a single line.",
    },
  ]);
});

test("scans Node packages for valid skills", () => {
  const nodeModules = tempDir();
  writeNodePackageSkill({
    nodeModules,
    packageName: "@scope/example-pkg",
    skillName: "node-skill",
    version: "2.0.0",
  });

  const result = scanNodePackages(nodeModules);

  expect(result.warnings).toEqual([]);
  expect(result.skills).toMatchObject([
    {
      name: "node-skill",
      description: "node-skill description.",
      packageName: "@scope/example-pkg",
      packageVersion: "2.0.0",
    },
  ]);
});

test("reports invalid Node package and skill metadata", () => {
  const nodeModules = tempDir();
  writeFileSync(join(nodeModules, "README.md"), "not a package");
  mkdirSync(join(nodeModules, "bad-pkg", ".agents", "skills", "bad-skill"), {
    recursive: true,
  });
  writeFileSync(
    join(nodeModules, "bad-pkg", ".agents", "skills", "bad-skill", "SKILL.md"),
    "---\nname: bad-skill\ndescription: Bad skill.\n---\n",
  );
  writeNodePackageSkill({
    nodeModules,
    packageName: "invalid-skill",
    skillName: "actual-name",
  });
  writeFileSync(
    join(
      nodeModules,
      "invalid-skill",
      ".agents",
      "skills",
      "actual-name",
      "SKILL.md",
    ),
    "---\nname: different-name\ndescription: Invalid skill.\n---\n",
  );
  mkdirSync(join(nodeModules, "array-pkg"), { recursive: true });
  writeFileSync(join(nodeModules, "array-pkg", "package.json"), "[]");
  mkdirSync(join(nodeModules, ".bin"), { recursive: true });
  mkdirSync(join(nodeModules, ".vite-temp"), { recursive: true });
  mkdirSync(join(nodeModules, "nameless-pkg"), { recursive: true });
  writeFileSync(join(nodeModules, "nameless-pkg", "package.json"), "{}");
  mkdirSync(join(nodeModules, "empty-pkg"), { recursive: true });
  writeFileSync(
    join(nodeModules, "empty-pkg", "package.json"),
    JSON.stringify({ name: "empty-pkg" }),
  );
  symlinkSync(join(nodeModules, "invalid-skill"), join(nodeModules, "linked-skill"), "dir");

  const missing = join(tempDir(), "missing");
  expect(scanNodePackages(missing)).toMatchObject({
    skills: [],
    warnings: [`node_modules directory not found: ${missing}`],
  });

  const result = scanNodePackages(nodeModules);
  expect(result.skills).toEqual([]);
  expect(result.warnings).toEqual(
    expect.arrayContaining([
      expect.stringContaining("Skipping invalid package metadata"),
      expect.stringContaining("must match parent directory"),
    ]),
  );
  expect(scannerTesting.readNodePackageInfo(join(nodeModules, "array-pkg"))).toBeNull();
  expect(scannerTesting.readNodePackageInfo(join(nodeModules, "nameless-pkg"))).toBeNull();
  expect(scannerTesting.iterNodePackageRoots(nodeModules)).toContain(
    join(nodeModules, "invalid-skill"),
  );
  expect(scannerTesting.iterNodePackageRoots(nodeModules)).not.toContain(
    join(nodeModules, "README.md"),
  );
  expect(scannerTesting.iterNodePackageRoots(nodeModules)).not.toContain(
    join(nodeModules, ".bin"),
  );
  expect(scannerTesting.iterNodePackageRoots(nodeModules)).not.toContain(
    join(nodeModules, ".vite-temp"),
  );
  expect(scannerTesting.findSkillMarkdownFiles(join(nodeModules, "missing", ".agents"))).toEqual(
    [],
  );
  expect(scannerTesting.findSkillMarkdownFiles(join(nodeModules, "empty-pkg", ".agents"))).toEqual(
    [],
  );
});

test("reports invalid distribution and skill metadata without returning invalid skills", () => {
  const sitePackages = tempDir();
  mkdirSync(join(sitePackages, "bad-1.0.0.dist-info"), { recursive: true });
  writeDistribution({
    sitePackages,
    distInfoName: "invalid_skill-1.0.0.dist-info",
    packageName: "invalid-skill",
    version: "1.0.0",
    records: ["invalid_skill/.agents/skills/Bad/SKILL.md,,"],
  });
  writeSkill(
    join(sitePackages, "invalid_skill", ".agents", "skills", "Bad"),
    "Bad",
    "Uppercase names are invalid.",
  );

  const result = scanPythonDistributions(sitePackages);

  expect(result.skills).toEqual([]);
  expect(result.warnings).toEqual(
    expect.arrayContaining([
      expect.stringContaining("Skipping invalid distribution metadata"),
      expect.stringContaining("invalid 'name' field"),
    ]),
  );
});

test("discovers editable skills from direct_url.json file URLs", () => {
  const sitePackages = tempDir();
  const sourceRoot = tempDir();
  writeSkill(
    join(sourceRoot, ".agents", "skills", "editable"),
    "editable",
    "Editable package skill.",
  );
  const distInfo = writeDistribution({
    sitePackages,
    distInfoName: "editable_pkg-1.0.0.dist-info",
    packageName: "editable-pkg",
    version: "1.0.0",
    records: [],
  });
  writeFileSync(
    join(distInfo, "direct_url.json"),
    JSON.stringify({
      dir_info: { editable: true },
      url: pathToFileURL(sourceRoot).href,
    }),
  );

  const result = scanPythonDistributions(sitePackages);

  expect(result.warnings).toEqual([]);
  expect(result.skills.map((skill) => skill.name)).toEqual(["editable"]);
});

test("does not attribute nested site-packages skills to editable packages", () => {
  const sourceRoot = tempDir();
  const sitePackages = join(sourceRoot, ".venv", "lib", "python3.12", "site-packages");
  const dependencySkill = writeSkill(
    join(sitePackages, "fastapi", ".agents", "skills", "fastapi"),
    "fastapi",
    "FastAPI skill.",
  );
  const editableDist = writeDistribution({
    sitePackages,
    distInfoName: "aaa_editable_pkg-1.0.0.dist-info",
    packageName: "aaa-editable-pkg",
    version: "1.0.0",
    records: [],
  });
  writeFileSync(
    join(editableDist, "direct_url.json"),
    JSON.stringify({ dir_info: { editable: true }, url: pathToFileURL(sourceRoot).href }),
  );
  writeDistribution({
    sitePackages,
    distInfoName: "fastapi-1.0.0.dist-info",
    packageName: "fastapi",
    version: "1.0.0",
    records: [`${dependencySkill}/SKILL.md`.replace(`${sitePackages}/`, "") + ",,"],
  });

  const result = scanPythonDistributions(sitePackages);

  expect(result.warnings).toEqual([]);
  expect(result.skills.map((skill) => skill.name)).toEqual(["fastapi"]);
  expect(result.skills[0]?.packageName).toBe("fastapi");
});

test("scanner helpers parse CSV and normalize package names", () => {
  expect(scannerTesting.isSkillFileRecord("pkg/.agents/skills/demo/SKILL.md")).toBe(true);
  expect(scannerTesting.isSkillFileRecord("pkg/.agents/other/demo/SKILL.md")).toBe(false);
  expect(normalizePackageName("Example_Pkg.Name")).toBe("example-pkg-name");
});

test("scans quoted CSV paths in distribution RECORD entries", () => {
  const sitePackages = tempDir();
  writeDistribution({
    sitePackages,
    distInfoName: "quoted_pkg-1.0.0.dist-info",
    packageName: "quoted-pkg",
    version: "1.0.0",
    records: ['"quoted_pkg/.agents/skills/quoted/SKILL.md",sha256=abc,123'],
  });
  writeSkill(
    join(sitePackages, "quoted_pkg", ".agents", "skills", "quoted"),
    "quoted",
    "Quoted CSV path.",
  );

  const result = scanPythonDistributions(sitePackages);

  expect(result.skills.map((skill) => skill.name)).toEqual(["quoted"]);
});

test("scanner covers distribution metadata, duplicate records, and missing paths", () => {
  const missing = join(tempDir(), "missing-site-packages");
  expect(scanPythonDistributions(missing)).toMatchObject({
    skills: [],
    warnings: [`Site-packages directory not found: ${missing}`],
  });

  const sitePackages = tempDir();
  writeFileSync(join(sitePackages, "not_a_dir-1.0.0.dist-info"), "");
  const noName = join(sitePackages, "no_name-1.0.0.dist-info");
  mkdirSync(noName, { recursive: true });
  writeFileSync(join(noName, "METADATA"), "Version: 1.0.0\n");
  writeFileSync(join(noName, "RECORD"), "");

  const noRecord = join(sitePackages, "no_record-1.0.0.dist-info");
  mkdirSync(noRecord, { recursive: true });
  writeFileSync(join(noRecord, "METADATA"), "Name: no-record\n");

  const folded = join(sitePackages, "folded-1.0.0.dist-info");
  mkdirSync(folded, { recursive: true });
  writeFileSync(
    join(folded, "METADATA"),
    "Ignored header line\nName: folded-pkg\nVersion: 1\n 2\n\nBody text\n",
  );
  writeFileSync(
    join(folded, "RECORD"),
    [
      "folded_pkg/not-a-skill.txt,,",
      "folded_pkg/.agents/skills/folded/SKILL.md,,",
      "folded_pkg/.agents/skills/folded/SKILL.md,,",
    ].join("\n"),
  );
  writeSkill(
    join(sitePackages, "folded_pkg", ".agents", "skills", "folded"),
    "folded",
    "Folded version skill.",
  );

  const result = scanPythonDistributions(sitePackages);

  expect(result.skills).toMatchObject([{ name: "folded", packageVersion: "1 2" }]);
  expect(result.warnings).toEqual([
    expect.stringContaining("Skipping invalid distribution metadata"),
  ]);
});

test("scanner reports invalid skill frontmatter and metadata variants", () => {
  const sitePackages = tempDir();
  writeDistribution({
    sitePackages,
    distInfoName: "invalids-1.0.0.dist-info",
    packageName: "invalids",
    version: "1.0.0",
    records: [
      "pkg/.agents/skills/broken-read/SKILL.md,,",
      "pkg/.agents/skills/missing-yaml/SKILL.md,,",
      "pkg/.agents/skills/unterminated/SKILL.md,,",
      "pkg/.agents/skills/missing-name/SKILL.md,,",
      "pkg/.agents/skills/wrong-dir/SKILL.md,,",
      "pkg/.agents/skills/missing-description/SKILL.md,,",
      "pkg/.agents/skills/too-long/SKILL.md,,",
      "pkg/.agents/skills/quoted/SKILL.md,,",
      "pkg/.agents/skills/empty-yaml/SKILL.md,,",
      "pkg/.agents/skills/non-mapping/SKILL.md,,",
      "pkg/.agents/skills/invalid-yaml/SKILL.md,,",
    ],
  });

  const brokenRead = join(sitePackages, "pkg", ".agents", "skills", "broken-read");
  mkdirSync(brokenRead, { recursive: true });
  symlinkSync(join(sitePackages, "missing.md"), join(brokenRead, "SKILL.md"));
  writeRawSkill(join(sitePackages, "pkg", ".agents", "skills", "missing-yaml"), "No metadata");
  writeRawSkill(
    join(sitePackages, "pkg", ".agents", "skills", "unterminated"),
    "---\nname: unterminated\n",
  );
  writeRawSkill(
    join(sitePackages, "pkg", ".agents", "skills", "missing-name"),
    "---\ndescription: Missing name.\n---\n",
  );
  writeSkill(
    join(sitePackages, "pkg", ".agents", "skills", "wrong-dir"),
    "different",
    "Wrong directory.",
  );
  writeRawSkill(
    join(sitePackages, "pkg", ".agents", "skills", "missing-description"),
    "---\nname: missing-description\n---\n",
  );
  writeSkill(
    join(sitePackages, "pkg", ".agents", "skills", "too-long"),
    "too-long",
    "x".repeat(1025),
  );
  writeRawSkill(
    join(sitePackages, "pkg", ".agents", "skills", "quoted"),
    "---\n# comment\nother: ignored\nname: 'quoted'\ndescription: \"Quoted metadata.\"\n---\n",
  );
  writeRawSkill(join(sitePackages, "pkg", ".agents", "skills", "empty-yaml"), "---\n---\n");
  writeRawSkill(join(sitePackages, "pkg", ".agents", "skills", "non-mapping"), "---\n[]\n---\n");
  writeRawSkill(
    join(sitePackages, "pkg", ".agents", "skills", "invalid-yaml"),
    "---\nthis line has no separator\nname: invalid-yaml\ndescription: Invalid YAML.\n---\n",
  );

  const result = scanPythonDistributions(sitePackages);

  expect(result.skills.map((skill) => skill.name)).toEqual(["quoted"]);
  expect(result.warnings.join("\n")).toEqual(expect.stringContaining("could not read SKILL.md"));
  expect(result.warnings.join("\n")).toEqual(expect.stringContaining("missing YAML frontmatter"));
  expect(result.warnings.join("\n")).toEqual(expect.stringContaining("unterminated YAML frontmatter"));
  expect(result.warnings.join("\n")).toEqual(expect.stringContaining("invalid YAML frontmatter"));
  expect(result.warnings.join("\n")).toEqual(expect.stringContaining("YAML frontmatter must be a mapping"));
  expect(result.warnings.join("\n")).toEqual(expect.stringContaining("missing required 'name' field"));
  expect(result.warnings.join("\n")).toEqual(expect.stringContaining("must match parent directory"));
  expect(result.warnings.join("\n")).toEqual(
    expect.stringContaining("missing required 'description' field"),
  );
  expect(result.warnings.join("\n")).toEqual(expect.stringContaining("at most 1024 characters"));
});

test("scanner handles editable direct_url edge cases", () => {
  const distInfo = tempDir();
  expect(scannerTesting.readEditableSourceRoot(distInfo)).toBeNull();

  for (const data of [
    "not json",
    "[]",
    JSON.stringify({ dir_info: { editable: false }, url: "file:///tmp" }),
    JSON.stringify({ dir_info: { editable: true } }),
    JSON.stringify({ dir_info: { editable: true }, url: "not a url" }),
    JSON.stringify({ dir_info: { editable: true }, url: pathToFileURL(join(distInfo, "missing")).href }),
  ]) {
    writeFileSync(join(distInfo, "direct_url.json"), data);
    expect(scannerTesting.readEditableSourceRoot(distInfo)).toBeNull();
  }

  const sitePackages = tempDir();
  const sourceRoot = tempDir();
  const outside = tempDir();
  writeSkill(join(sourceRoot, ".agents", "skills", "editable"), "editable", "Editable skill.");
  const duplicate = join(sourceRoot, ".agents", "skills", "duplicate");
  mkdirSync(duplicate, { recursive: true });
  symlinkSync(join(sourceRoot, ".agents", "skills", "editable", "SKILL.md"), join(duplicate, "SKILL.md"));
  symlinkSync(join(sourceRoot, ".agents", "skills", "editable", "SKILL.md"), join(duplicate, "OTHER.md"));
  writeSkill(join(sourceRoot, ".agents", "skills", "invalid-editable"), "wrong-name", "Invalid.");
  writeFileSync(join(sourceRoot, ".agents", "skills", "invalid-editable", "OTHER.md"), "");
  const leak = join(sourceRoot, ".agents", "skills", "leak");
  mkdirSync(leak, { recursive: true });
  const outsideSkill = writeSkill(join(outside, ".agents", "skills", "leak"), "leak", "Leak.");
  symlinkSync(join(outsideSkill, "SKILL.md"), join(leak, "SKILL.md"));
  const editableDist = writeDistribution({
    sitePackages,
    distInfoName: "editable-1.0.0.dist-info",
    packageName: "editable",
    version: "1.0.0",
    records: [],
  });
  writeFileSync(
    join(editableDist, "direct_url.json"),
    JSON.stringify({ dir_info: { editable: true }, url: pathToFileURL(sourceRoot).href }),
  );

  const result = scanPythonDistributions(sitePackages);
  expect(result.skills.map((skill) => skill.name)).toEqual(["editable"]);
  expect(result.warnings).toEqual([expect.stringContaining("must match parent directory")]);
  expect(scannerTesting.editableAgentsDirs(join(sourceRoot, "missing"), sitePackages)).toEqual([]);
  expect(scannerTesting.realpathOrResolve(join(sourceRoot, "missing"))).toBe(
    join(sourceRoot, "missing"),
  );
});

test("parses project dependency names from pyproject.toml", () => {
  const project = tempDir();
  writeFileSync(
    join(project, "pyproject.toml"),
    [
      "[project]",
      'dependencies = ["Example_Pkg>=1", "FastAPI~=0.115", "requests[security]; python_version >= \\"3.11\\""]',
      "[project.optional-dependencies]",
      'dev = ["PyTest < 9"]',
      "",
    ].join("\n"),
  );

  expect(getPythonTopLevelDeps(project)).toEqual(
    new Set(["example-pkg", "fastapi", "requests", "pytest"]),
  );
});

test("parses dependency group names from pyproject.toml", () => {
  const project = tempDir();
  writeFileSync(
    join(project, "pyproject.toml"),
    [
      "[dependency-groups]",
      'dev = [{ include-group = "tests" }, { include-group = 1 }, "Prek>=0.2"]',
      'tests = ["PyTest_Cov>=4"]',
      'docs = "mkdocs"',
      'cycle = [{ include-group = "cycle" }, "Ruff>=0.15"]',
      "",
    ].join("\n"),
  );

  expect(getPythonTopLevelDeps(project)).toEqual(
    new Set(["prek", "pytest-cov", "ruff"]),
  );
});

test("parses project dependency names from package.json", () => {
  const project = tempDir();
  writeFileSync(
    join(project, "package.json"),
    JSON.stringify({
      dependencies: { "@Scope/Example_Pkg": "^1.0.0" },
      devDependencies: { Vitest: "^4.0.0" },
      optionalDependencies: { "Optional.Pkg": "^1.0.0" },
      peerDependencies: { Peer_Pkg: "^1.0.0" },
    }),
  );

  expect(getNodeTopLevelDeps(project)).toEqual(
    new Set(["@scope/example-pkg", "vitest", "optional-pkg", "peer-pkg"]),
  );
});

test("combines Python and Node project dependency names", () => {
  const project = tempDir();
  writeFileSync(join(project, "pyproject.toml"), "[project]\ndependencies = ['Python_Pkg']\n");
  writeFileSync(
    join(project, "package.json"),
    JSON.stringify({ dependencies: { node_pkg: "^1.0.0" } }),
  );

  expect(getTopLevelDeps(tempDir())).toBeNull();
  expect(getTopLevelDeps(project)).toEqual(new Set(["python-pkg", "node-pkg"]));
});

test("handles missing, invalid, and partial pyproject dependency metadata", () => {
  expect(getPythonTopLevelDeps(tempDir())).toBeNull();

  const invalid = tempDir();
  writeFileSync(join(invalid, "pyproject.toml"), "[project");
  expect(getPythonTopLevelDeps(invalid)).toBeNull();

  const noProject = tempDir();
  writeFileSync(join(noProject, "pyproject.toml"), "[tool.demo]\nname = 'demo'\n");
  expect(getPythonTopLevelDeps(noProject)).toEqual(new Set());

  const invalidProject = tempDir();
  writeFileSync(join(invalidProject, "pyproject.toml"), "project = 'demo'\n");
  expect(getPythonTopLevelDeps(invalidProject)).toEqual(new Set());

  const mixed = new Set<string>();
  depsTesting.extractDepsFromSpecs([1, "# ignored", "AnyIO>=4"], mixed);
  expect(mixed).toEqual(new Set(["anyio"]));
  expect(depsTesting.isRecord(null)).toBe(false);

  const optionalScalar = tempDir();
  writeFileSync(
    join(optionalScalar, "pyproject.toml"),
    "[project]\nname = 'demo'\n[project.optional-dependencies]\ndev = 'pytest'\n",
  );
  expect(getPythonTopLevelDeps(optionalScalar)).toEqual(new Set());

  expect(getNodeTopLevelDeps(tempDir())).toBeNull();
  const invalidPackage = tempDir();
  writeFileSync(join(invalidPackage, "package.json"), "{");
  expect(getNodeTopLevelDeps(invalidPackage)).toBeNull();

  const packageArray = tempDir();
  writeFileSync(join(packageArray, "package.json"), "[]");
  expect(getNodeTopLevelDeps(packageArray)).toEqual(new Set());
  expect(getNodeTopLevelDepsFromFiles([])).toBeNull();
  expect(getNodeTopLevelDepsFromFiles([join(tempDir(), "missing.json")])).toBeNull();

  expect(getPythonTopLevelDepsFromFiles([])).toBeNull();
  expect(getPythonTopLevelDepsFromFiles([join(tempDir(), "missing.toml")])).toBeNull();
});

test("discovers uv workspace members and dependency files", () => {
  const project = writeWorkspace();
  const api = join(project, "packages", "api");
  const ignored = join(project, "packages", "ignored");
  const skipOne = join(project, "packages", "skip-one");
  const nested = join(api, "src");
  mkdirSync(nested, { recursive: true });
  mkdirSync(ignored, { recursive: true });
  mkdirSync(skipOne, { recursive: true });
  writeFileSync(join(ignored, "pyproject.toml"), "[project]\nname = 'ignored'\n");
  writeFileSync(join(skipOne, "pyproject.toml"), "[project]\nname = 'skip-one'\n");
  writeFileSync(
    join(project, "pyproject.toml"),
    [
      "[tool.uv.workspace]",
      'members = [1, "packages/*", "missing/*"]',
      'exclude = [1, "packages/ignored", "packages/skip-*"]',
      "",
    ].join("\n"),
  );

  const workspace = findUvWorkspace(nested);
  const rootWorkspace = findUvWorkspace(project);

  expect(workspace).toMatchObject({
    root: project,
    currentMember: api,
  });
  expect(workspace?.members).toEqual([
    join(project, "packages", "api"),
    join(project, "packages", "worker"),
  ]);
  expect(workspace ? workspaceDependencyFiles(workspace) : []).toEqual([
    join(api, "pyproject.toml"),
  ]);
  expect(rootWorkspace?.currentMember).toBeNull();
  expect(rootWorkspace ? workspaceDependencyFiles(rootWorkspace) : []).toEqual([
    join(project, "pyproject.toml"),
    join(project, "packages", "api", "pyproject.toml"),
    join(project, "packages", "worker", "pyproject.toml"),
  ]);
  const plugin = join(api, "plugins", "demo");
  mkdirSync(plugin, { recursive: true });
  writeFileSync(join(plugin, "pyproject.toml"), "[project]\nname = 'plugin'\n");
  writeFileSync(
    join(project, "pyproject.toml"),
    [
      "[tool.uv.workspace]",
      'members = ["packages/*", "packages/api/plugins/*"]',
      "",
    ].join("\n"),
  );
  expect(findUvWorkspace(plugin)?.currentMember).toBe(plugin);
  writeFileSync(join(project, "pyproject.toml"), "[tool.uv.workspace]\n");
  expect(findUvWorkspace(project)).toMatchObject({ members: [] });
  writeFileSync(join(project, "pyproject.toml"), "[tool]\nuv = 'not a table'\n");
  expect(findUvWorkspace(project)).toBeNull();
  expect(findUvWorkspace(tempDir())).toBeNull();
});

test("discovers Node workspace members and dependency files", () => {
  const project = writeNodeWorkspace();
  const api = join(project, "packages", "api");
  const ignored = join(project, "packages", "ignored");
  const skipOne = join(project, "packages", "skip-one");
  const nested = join(api, "src");
  mkdirSync(nested, { recursive: true });
  mkdirSync(ignored, { recursive: true });
  mkdirSync(skipOne, { recursive: true });
  writeFileSync(join(ignored, "package.json"), '{"name": "ignored"}');
  writeFileSync(join(skipOne, "package.json"), '{"name": "skip-one"}');
  writeFileSync(
    join(project, "package.json"),
    JSON.stringify({
      workspaces: [
        1,
        "packages/*",
        "missing/*",
        "!packages/ignored",
        "!packages/skip-*",
      ],
    }),
  );

  const workspace = findNodeWorkspace(nested);
  const rootWorkspace = findNodeWorkspace(project);

  expect(workspace).toMatchObject({
    root: project,
    currentMember: api,
  });
  expect(workspace?.members).toEqual([
    join(project, "packages", "api"),
    join(project, "packages", "worker"),
  ]);
  expect(workspace ? nodeWorkspaceDependencyFiles(workspace) : []).toEqual([
    join(api, "package.json"),
  ]);
  expect(findProjectRoot(nested)).toBe(project);
  expect(rootWorkspace?.currentMember).toBeNull();
  expect(rootWorkspace ? nodeWorkspaceDependencyFiles(rootWorkspace) : []).toEqual([
    join(project, "package.json"),
    join(project, "packages", "api", "package.json"),
    join(project, "packages", "worker", "package.json"),
  ]);

  const plugin = join(api, "plugins", "demo");
  mkdirSync(plugin, { recursive: true });
  writeFileSync(join(plugin, "package.json"), '{"name": "plugin"}');
  writeFileSync(
    join(project, "package.json"),
    JSON.stringify({
      workspaces: ["packages/*", "packages/api/plugins/*"],
    }),
  );
  expect(findNodeWorkspace(plugin)?.currentMember).toBe(plugin);

  writeFileSync(
    join(project, "package.json"),
    JSON.stringify({ workspaces: { packages: ["packages/*"] } }),
  );
  expect(findNodeWorkspace(api)?.members).toEqual([
    join(project, "packages", "api"),
    join(project, "packages", "ignored"),
    join(project, "packages", "skip-one"),
    join(project, "packages", "worker"),
  ]);

  writeFileSync(join(project, "package.json"), '{"workspaces": {}}');
  expect(findNodeWorkspace(project)).toBeNull();
  writeFileSync(join(project, "package.json"), "{");
  expect(findNodeWorkspace(project)).toBeNull();
  expect(findNodeWorkspace(tempDir())).toBeNull();
});

test("resolves project virtualenvs and site-packages", () => {
  const project = tempDir();
  const nested = join(project, "src", "pkg");
  const venv = join(project, ".venv");
  const sitePackages = join(venv, "lib", "python3.12", "site-packages");
  mkdirSync(nested, { recursive: true });
  mkdirSync(sitePackages, { recursive: true });
  writeFileSync(join(project, "pyproject.toml"), "[project]\nname = 'demo'\n");
  writeFileSync(join(venv, "pyvenv.cfg"), "");

  expect(findProjectRoot(nested)).toBe(project);
  expect(findVenv(nested)).toBe(venv);
  expect(getSitePackagesDir(venv)).toBe(sitePackages);

  const nodeProject = tempDir();
  const nodeNested = join(nodeProject, "src");
  mkdirSync(nodeNested, { recursive: true });
  writeFileSync(join(nodeProject, "package.json"), "{}");
  expect(findProjectRoot(nodeNested)).toBe(nodeProject);
  mkdirSync(join(nodeProject, "node_modules"), { recursive: true });
  expect(findNodeModules(nodeNested)).toBe(join(nodeProject, "node_modules"));
  expect(findNodeModules(tempDir())).toBeNull();

  const fileMarkerProject = tempDir();
  const fileMarkerNested = join(fileMarkerProject, "src");
  mkdirSync(fileMarkerNested, { recursive: true });
  writeFileSync(join(fileMarkerProject, "node_modules"), "not a directory");
  expect(findProjectRoot(fileMarkerNested)).toBeNull();
  expect(findNodeModules(fileMarkerNested)).toBeNull();
});

test.each(["", "\n", "\r\n"])("supports PEP 832 redirects ending in %j", (ending) => {
  const root = realpathSync(tempDir());
  const project = join(root, "project");
  const nested = join(project, "src", "pkg");
  const relativeVenv = join(root, "envs", "my project");
  mkdirSync(nested, { recursive: true });
  mkdirSync(join(root, ".venv"));
  writeFileSync(join(root, ".venv", "pyvenv.cfg"), "");
  mkdirSync(relativeVenv, { recursive: true });
  writeFileSync(join(relativeVenv, "pyvenv.cfg"), "");
  writeFileSync(join(project, ".venv"), "../envs/my project" + ending);

  expect(findProjectRoot(nested)).toBe(project);
  expect(findVenv(nested)).toBe(relativeVenv);
});

test("resolves PEP 832 redirects relative to the physical file", () => {
  const project = tempDir();
  const shared = realpathSync(tempDir());
  for (const root of [project, shared]) {
    mkdirSync(join(root, "env"));
    writeFileSync(join(root, "env", "pyvenv.cfg"), "");
  }
  writeFileSync(join(shared, "current"), "env\n");
  symlinkSync(join(shared, "current"), join(project, ".venv"), "file");

  expect(findProjectRoot(project)).toBe(project);
  expect(findVenv(project)).toBe(join(shared, "env"));
});

test("supports absolute PEP 832 redirects", () => {
  const absoluteProject = tempDir();
  const absoluteVenv = join(tempDir(), "env");
  mkdirSync(absoluteVenv, { recursive: true });
  writeFileSync(join(absoluteVenv, "pyvenv.cfg"), "");
  writeFileSync(join(absoluteProject, ".venv"), absoluteVenv);
  expect(findVenv(absoluteProject)).toBe(absoluteVenv);
});

test.each([
  "missing\n",
  "pkg\n",
  " env\n",
  "",
  "\n",
  "\r\n",
  "env\nignored\n",
  "env\r\n\r\n",
  "env\r",
  "env\0",
  "\ufeffenv",
  Buffer.from("\xffenv", "latin1"),
])("rejects invalid PEP 832 redirects containing %j", (content) => {
  const project = tempDir();
  mkdirSync(join(project, "pkg"));
  for (const name of ["env", "\ufeffenv", "\ufffdenv"]) {
    mkdirSync(join(project, name));
    writeFileSync(join(project, name, "pyvenv.cfg"), "");
  }
  writeFileSync(join(project, ".venv"), content);

  expect(findProjectRoot(project)).toBeNull();
  expect(findVenv(project)).toBeNull();
});

test("handles alternate and missing Python environment discovery paths", () => {
  const project = tempDir();
  const nested = join(project, "pkg");
  mkdirSync(nested, { recursive: true });
  writeFileSync(join(project, "uv.lock"), "");

  expect(findProjectRoot(join(project, "missing"))).toBe(project);
  expect(findProjectRoot(tempDir())).toBeNull();

  process.env["UV_PROJECT_ENVIRONMENT"] = "/missing-env";
  expect(findVenv(nested)).toBeNull();

  const outside = tempDir();
  writeFileSync(join(outside, "pyvenv.cfg"), "");
  process.env = { ...originalEnv, VIRTUAL_ENV: outside };
  expect(findVenv(nested)).toBeNull();

  const venv = join(project, "env");
  const windowsSitePackages = join(venv, "Lib", "site-packages");
  mkdirSync(windowsSitePackages, { recursive: true });
  writeFileSync(join(venv, "pyvenv.cfg"), "");
  process.env = { ...originalEnv, VIRTUAL_ENV: venv };
  expect(findVenv(nested)).toBe(venv);
  expect(getSitePackagesDir(venv)).toBe(windowsSitePackages);

  const conda = tempDir();
  process.env = { ...originalEnv, CONDA_PREFIX: conda };
  expect(findVenv(project)).toBe(conda);

  const condaFile = join(tempDir(), "conda-file");
  writeFileSync(condaFile, "not a directory");
  process.env = { ...originalEnv, CONDA_PREFIX: condaFile };
  expect(findVenv(project)).toBeNull();

  const noSitePackages = join(project, "no-site-packages");
  mkdirSync(join(noSitePackages, "lib", "python3.11"), { recursive: true });
  expect(getSitePackagesDir(noSitePackages)).toBeNull();

  const fileSitePackages = join(project, "file-site-packages");
  mkdirSync(join(fileSitePackages, "Lib"), { recursive: true });
  writeFileSync(join(fileSitePackages, "Lib", "site-packages"), "not a directory");
  expect(getSitePackagesDir(fileSitePackages)).toBeNull();

  expect(getSitePackagesDir(tempDir())).toBeNull();
});

test("honors UV_PROJECT_ENVIRONMENT before an active project env and .venv", () => {
  const project = tempDir();
  const uvEnv = join(project, ".custom-env");
  const active = join(project, "active");
  for (const path of [uvEnv, active, join(project, ".venv")]) {
    mkdirSync(path);
    writeFileSync(join(path, "pyvenv.cfg"), "");
  }
  writeFileSync(join(project, "pyproject.toml"), "[project]\nname = 'demo'\n");
  process.env["VIRTUAL_ENV"] = active;
  expect(findVenv(project)).toBe(active);

  process.env["UV_PROJECT_ENVIRONMENT"] = ".custom-env";
  expect(findVenv(project)).toBe(uvEnv);
});

test("resolves UV_PROJECT_ENVIRONMENT relative to uv workspace root", () => {
  const project = writeWorkspace();
  const api = join(project, "packages", "api");
  const workspaceEnv = join(project, ".custom-env");
  const memberEnv = join(api, ".custom-env");
  mkdirSync(workspaceEnv, { recursive: true });
  mkdirSync(memberEnv, { recursive: true });
  writeFileSync(join(workspaceEnv, "pyvenv.cfg"), "");
  writeFileSync(join(memberEnv, "pyvenv.cfg"), "");
  process.env["UV_PROJECT_ENVIRONMENT"] = ".custom-env";

  expect(findVenv(api)).toBe(workspaceEnv);
});

describe("installer", () => {
  test("installs relative symlinks, lists them, and removes only symlinks", () => {
    const root = tempDir();
    const source = writeSkill(join(root, "source", "agent"), "agent", "Agent skill.");
    const targetDir = join(root, ".agents", "skills");
    const skill = makeSkill({ name: "agent", skillDir: source });

    const dest = installSkill(skill, targetDir);

    expect(lstatSync(dest).isSymbolicLink()).toBe(true);
    expect(readlinkSync(dest)).not.toMatch(/^[/A-Za-z]:/);
    expect(listInstalledSkills(targetDir)).toMatchObject([
      { name: "agent", type: "symlink", hasSkillMd: true, target: source },
    ]);
    expect(uninstallSkill("agent", targetDir)).toBe(true);
    expect(existsSync(dest)).toBe(false);

    const dangling = join(targetDir, "dangling");
    mkdirSync(targetDir, { recursive: true });
    symlinkSync(join(root, "missing"), dangling, "dir");
    expect(listInstalledSkills(targetDir)).toMatchObject([
      { name: "dangling", type: "symlink", hasSkillMd: false },
    ]);
    expect(listInstalledSkills(targetDir)[0]?.target).toBe(join(root, "missing"));
    expect(uninstallSkill("dangling", targetDir)).toBe(true);
    expect(lstatExists(dangling)).toBe(false);
  });

  test("refuses to overwrite hand-authored directories", () => {
    const root = tempDir();
    const source = writeSkill(join(root, "source", "agent"), "agent", "Agent skill.");
    const targetDir = join(root, ".agents", "skills");
    mkdirSync(join(targetDir, "agent"), { recursive: true });

    expect(() =>
      installSkill(makeSkill({ name: "agent", skillDir: source }), targetDir),
    ).toThrow(InstallError);
  });

  test("reports symlink failures as install errors with copy guidance", () => {
    const root = tempDir();
    const source = writeSkill(join(root, "source", "agent"), "agent", "Agent skill.");
    const targetDir = join(root, ".agents", "skills");
    const longName = "agent-".repeat(60);

    expect(() =>
      installSkill(makeSkill({ name: longName, skillDir: source }), targetDir),
    ).toThrow(/Use --copy/);
  });

  test("covers copy installs, target selection, overwrite guards, and helper fallbacks", () => {
    const root = tempDir();
    const source = writeSkill(join(root, "source", "agent"), "agent", "Agent skill.");
    const targetDir = join(root, ".agents", "skills");
    const skill = makeSkill({ name: "agent", skillDir: source });

    expect(getTargetDirs(root, { includeClaude: true })).toEqual([
      { name: "universal", path: join(root, ".agents", "skills") },
      { name: "claude-compatible", path: join(root, ".claude", "skills") },
    ]);
    expect(getDefaultInstallTargetDirs(root)).toEqual([
      { name: "universal", path: join(root, ".agents", "skills") },
    ]);
    mkdirSync(join(root, ".claude"), { recursive: true });
    expect(getDefaultInstallTargetDirs(root)).toEqual([
      { name: "claude-compatible", path: join(root, ".claude", "skills") },
    ]);
    mkdirSync(join(root, ".agents"), { recursive: true });
    expect(getDefaultInstallTargetDirs(root)).toEqual([
      { name: "universal", path: join(root, ".agents", "skills") },
      { name: "claude-compatible", path: join(root, ".claude", "skills") },
    ]);
    rmSync(join(root, ".agents"), { recursive: true, force: true });
    expect(getExistingTargetDirs(root)).toEqual([]);
    mkdirSync(join(root, ".claude", "skills"), { recursive: true });
    expect(getExistingTargetDirs(root)).toEqual([
      { name: "claude-compatible", path: join(root, ".claude", "skills") },
    ]);
    expect(getExistingTargetDirs(root, { includeClaude: true })).toEqual([
      { name: "universal", path: join(root, ".agents", "skills") },
      { name: "claude-compatible", path: join(root, ".claude", "skills") },
    ]);

    const copied = installSkill(skill, targetDir, { copy: true });
    expect(lstatSync(copied).isDirectory()).toBe(true);
    expect(readFileSync(join(copied, "SKILL.md"), "utf8")).toContain("Agent skill.");
    expect(listInstalledSkills(targetDir)).toMatchObject([
      { name: "agent", type: "directory", target: null, hasSkillMd: true },
    ]);
    expect(uninstallSkill("agent", targetDir)).toBe(false);

    rmSync(copied, { recursive: true });
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(join(targetDir, "agent"), "");
    expect(() => installSkill(skill, targetDir)).toThrow("Cannot overwrite non-symlink file");
    unlinkSync(join(targetDir, "agent"));
    writeFileSync(join(targetDir, "ignored.txt"), "");
    expect(listInstalledSkills(targetDir)).toEqual([]);

    const targetFile = join(tempDir(), "skills-file");
    writeFileSync(targetFile, "not a directory");
    expect(listInstalledSkills(targetFile)).toEqual([]);

    expect(installerTesting.getSymlinkTarget({ source: root, dest: join(root, "agent") })).toBe(
      root,
    );
    expect(installerTesting.resolveSymlink(join(root, "missing"))).toBeNull();
    expect(installerTesting.isSymlink(join(root, "missing"))).toBe(false);
    expect(installerTesting.isDirectory(join(root, "missing"))).toBe(false);
  });

  test("copies, updates, and protects the Library Skills tool skill", () => {
    const root = tempDir();
    const targetDir = join(root, ".agents", "skills");

    const installed = installTestToolSkill(targetDir);

    expect(installed).toBe(join(targetDir, TOOL_SKILL_NAME));
    expect(readFileSync(join(installed, "SKILL.md"), "utf-8")).toBe(
      getToolSkillTemplate(),
    );
    expect(readFileSync(join(installed, TOOL_SKILL_MARKER), "utf-8")).toContain(
      '"kind": "tool-skill"',
    );
    expect(inspectTestToolSkill(targetDir).status).toBe("tool skill: up to date");

    writeFileSync(join(installed, "SKILL.md"), "stale");
    expect(inspectTestToolSkill(targetDir).status).toBe("tool skill: stale");
    installTestToolSkill(targetDir);
    expect(readFileSync(join(installed, "SKILL.md"), "utf-8")).toBe(
      getToolSkillTemplate(),
    );

    rmSync(installed, { recursive: true, force: true });
    mkdirSync(installed, { recursive: true });
    writeFileSync(join(installed, "SKILL.md"), "mine");
    expect(inspectTestToolSkill(targetDir).status).toBe(
      "tool skill: blocked by hand-authored directory",
    );
    expect(() => installTestToolSkill(targetDir)).toThrow("Cannot overwrite");

    writeFileSync(join(installed, TOOL_SKILL_MARKER), '{"kind":"other"}');
    expect(inspectTestToolSkill(targetDir).status).toBe("tool skill: invalid marker");
    expect(() => installTestToolSkill(targetDir)).toThrow("Cannot overwrite");

    writeFileSync(join(installed, TOOL_SKILL_MARKER), '{"kind":"tool-skill"}');
    rmSync(join(installed, "SKILL.md"));
    expect(inspectTestToolSkill(targetDir).status).toBe("tool skill: stale");

    rmSync(installed, { recursive: true, force: true });
    symlinkSync(join(root, "missing-tool-skill"), installed, "dir");
    expect(inspectTestToolSkill(targetDir).status).toBe(
      "tool skill: blocked by hand-authored directory",
    );
  });
});

test("CLI scan defaults to top-level project dependencies", async () => {
  const project = writeProjectWithTopLevelAndTransitiveSkills();
  mkdirSync(join(project, "node_modules"), { recursive: true });
  writeNodePackageSkill({
    nodeModules: join(project, "node_modules"),
    packageName: "@scope/node-pkg",
    skillName: "node-skill",
  });
  writeNodePackageSkill({
    nodeModules: join(project, "node_modules"),
    packageName: "transitive-node-pkg",
    skillName: "transitive-node-skill",
  });
  writeFileSync(
    join(project, "package.json"),
    JSON.stringify({ devDependencies: { "@scope/node-pkg": "^1.0.0" } }),
  );
  process.chdir(project);
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);

  await createProgram().parseAsync(["node", "library-skills", "scan"]);

  expect(
    log.mock.calls.some(([message]) =>
      String(message).includes("Target Python environment") &&
      String(message).includes(".venv"),
    ),
  ).toBe(true);
  expect(
    log.mock.calls.some(([message]) =>
      String(message).includes("Site-packages") &&
      String(message).includes(".venv"),
    ),
  ).toBe(true);
  expect(
    log.mock.calls.some(([message]) =>
      String(message).includes("node_modules"),
    ),
  ).toBe(true);
  expect(log).toHaveBeenCalledWith(expect.stringContaining("Skill"));
  expect(log).toHaveBeenCalledWith(expect.stringContaining("top-skill"));
  expect(log).toHaveBeenCalledWith(expect.stringContaining("top-level-pkg"));
  expect(log).toHaveBeenCalledWith(expect.stringContaining("node-skill"));
  expect(log).toHaveBeenCalledWith(expect.stringContaining("@scope/node-pkg"));
  expect(log).not.toHaveBeenCalledWith(expect.stringContaining("transitive-node-skill"));
});

test("CLI scan warns before falling back to the parent .venv", async () => {
  const project = realpathSync(writeProjectWithTopLevelAndTransitiveSkills());
  const nested = join(project, "src");
  mkdirSync(nested);
  const redirect = join(nested, ".venv");
  writeFileSync(redirect, "../.venv\nignored\n");
  process.chdir(nested);
  const { log } = mockConsole();

  await createProgram().parseAsync(["node", "library-skills", "scan", "--json"]);

  const scan = JSON.parse(String(log.mock.lastCall?.[0]));
  expect(scan.target_environment).toBe(join(project, ".venv"));
  expect(scan.warnings).toEqual([expect.stringContaining(redirect)]);
});

test("CLI scan in uv workspace member uses workspace venv and member deps", async () => {
  const project = writeWorkspace();
  const api = join(project, "packages", "api");
  const apiSrc = join(api, "src");
  const sitePackages = join(project, ".venv", "lib", "python3.12", "site-packages");
  mkdirSync(apiSrc, { recursive: true });
  mkdirSync(join(api, ".venv"), { recursive: true });
  writePackageSkill({
    sitePackages,
    packageDir: "api_pkg",
    skillName: "api-skill",
    packageName: "api-pkg",
  });
  writePackageSkill({
    sitePackages,
    packageDir: "workspace_lib",
    skillName: "workspace-lib-skill",
    packageName: "workspace-lib",
  });
  writePackageSkill({
    sitePackages,
    packageDir: "root_pkg",
    skillName: "root-skill",
    packageName: "root-pkg",
  });
  writePackageSkill({
    sitePackages,
    packageDir: "worker_pkg",
    skillName: "worker-skill",
    packageName: "worker-pkg",
  });
  writePackageSkill({
    sitePackages,
    packageDir: "transitive_pkg",
    skillName: "transitive-skill",
    packageName: "transitive-pkg",
  });
  process.chdir(apiSrc);
  const { log } = mockConsole();

  await createProgram().parseAsync(["node", "library-skills", "scan", "--json"]);
  const payload = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
  await createProgram().parseAsync([
    "node",
    "library-skills",
    "install",
    "--skill",
    "api-skill",
    "--yes",
    "--claude",
  ]);

  expect(payload.project_root).toBe(project);
  expect(payload.workspace_root).toBe(project);
  expect(payload.workspace_member).toBe(api);
  expect(payload.dependency_files).toEqual([join(api, "pyproject.toml")]);
  expect(payload.target_environment).toBe(join(project, ".venv"));
  expect(payload.warnings.join("\n")).toContain("Ignoring member-local .venv");
  expect(payload.skills.map((skill: { name: string }) => skill.name)).toEqual([
    "api-skill",
    "workspace-lib-skill",
  ]);
  expect(existsSync(join(project, ".agents", "skills", "api-skill"))).toBe(true);
  expect(existsSync(join(project, ".claude", "skills", "api-skill"))).toBe(true);
  expect(existsSync(join(api, ".agents", "skills", "api-skill"))).toBe(false);
});

test("CLI scan in combined uv and Node workspace member uses both member deps", async () => {
  const project = writeWorkspace();
  addNodeWorkspaceFiles(project);
  const api = join(project, "packages", "api");
  const apiSrc = join(api, "src");
  const sitePackages = join(project, ".venv", "lib", "python3.12", "site-packages");
  mkdirSync(apiSrc, { recursive: true });
  writePackageSkill({
    sitePackages,
    packageDir: "api_pkg",
    skillName: "api-skill",
    packageName: "api-pkg",
  });
  writePackageSkill({
    sitePackages,
    packageDir: "root_pkg",
    skillName: "root-skill",
    packageName: "root-pkg",
  });
  writeNodePackageSkill({
    nodeModules: join(project, "node_modules"),
    packageName: "api-node-pkg",
    skillName: "api-node-skill",
  });
  writeNodePackageSkill({
    nodeModules: join(project, "node_modules"),
    packageName: "root-node-pkg",
    skillName: "root-node-skill",
  });
  process.chdir(apiSrc);
  const { log } = mockConsole();

  await createProgram().parseAsync(["node", "library-skills", "scan", "--json"]);
  const payload = JSON.parse(String(log.mock.calls.at(-1)?.[0]));

  expect(payload.workspace_root).toBe(project);
  expect(payload.workspace_member).toBe(api);
  expect(payload.dependency_files).toEqual([
    join(api, "pyproject.toml"),
    join(api, "package.json"),
  ]);
  expect(payload.skills.map((skill: { name: string }) => skill.name)).toEqual([
    "api-skill",
    "api-node-skill",
  ]);
});

test("CLI human context prints uv workspace roots", async () => {
  const project = writeWorkspace();
  const api = join(project, "packages", "api");
  const sitePackages = join(project, ".venv", "lib", "python3.12", "site-packages");
  writePackageSkill({
    sitePackages,
    packageDir: "api_pkg",
    skillName: "api-skill",
    packageName: "api-pkg",
  });
  process.chdir(api);
  const { log } = mockConsole();

  await createProgram().parseAsync(["node", "library-skills", "scan"]);

  expect(
    log.mock.calls.some(([message]) =>
      String(message).includes("Workspace root") &&
      String(message).includes(project),
    ),
  ).toBe(true);
  expect(
    log.mock.calls.some(([message]) =>
      String(message).includes("Workspace member") &&
      String(message).includes(api),
    ),
  ).toBe(true);
});

test("CLI human context prints Node workspace roots", async () => {
  const project = writeNodeWorkspace();
  const api = join(project, "packages", "api");
  writeNodePackageSkill({
    nodeModules: join(project, "node_modules"),
    packageName: "api-pkg",
    skillName: "api-skill",
  });
  process.chdir(api);
  const { log } = mockConsole();

  await createProgram().parseAsync(["node", "library-skills", "scan"]);

  expect(
    log.mock.calls.some(([message]) =>
      String(message).includes("Workspace root") &&
      String(message).includes(project),
    ),
  ).toBe(true);
  expect(
    log.mock.calls.some(([message]) =>
      String(message).includes("Workspace member") &&
      String(message).includes(api),
    ),
  ).toBe(true);
});

test("CLI scan from uv workspace root uses root and all member deps", async () => {
  const project = writeWorkspace();
  const sitePackages = join(project, ".venv", "lib", "python3.12", "site-packages");
  for (const [packageDir, skillName, packageName] of [
    ["api_pkg", "api-skill", "api-pkg"],
    ["workspace_lib", "workspace-lib-skill", "workspace-lib"],
    ["root_pkg", "root-skill", "root-pkg"],
    ["worker_pkg", "worker-skill", "worker-pkg"],
    ["transitive_pkg", "transitive-skill", "transitive-pkg"],
  ]) {
    writePackageSkill({ sitePackages, packageDir, skillName, packageName });
  }
  process.chdir(project);
  const { log } = mockConsole();

  await createProgram().parseAsync(["node", "library-skills", "scan", "--json"]);
  const payload = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
  await createProgram().parseAsync([
    "node",
    "library-skills",
    "scan",
    "--json",
    "--all",
  ]);
  const allPayload = JSON.parse(String(log.mock.calls.at(-1)?.[0]));

  expect(payload.workspace_member).toBe("");
  expect(payload.dependency_files).toEqual([
    join(project, "pyproject.toml"),
    join(project, "packages", "api", "pyproject.toml"),
    join(project, "packages", "worker", "pyproject.toml"),
  ]);
  expect(payload.skills.map((skill: { name: string }) => skill.name)).toEqual([
    "api-skill",
    "root-skill",
    "worker-skill",
    "workspace-lib-skill",
  ]);
  expect(allPayload.skills.map((skill: { name: string }) => skill.name)).toContain(
    "transitive-skill",
  );
});

test("CLI scan from combined uv and Node workspace root uses all deps", async () => {
  const project = writeWorkspace();
  addNodeWorkspaceFiles(project);
  const sitePackages = join(project, ".venv", "lib", "python3.12", "site-packages");
  for (const [packageDir, skillName, packageName] of [
    ["api_pkg", "api-skill", "api-pkg"],
    ["root_pkg", "root-skill", "root-pkg"],
    ["worker_pkg", "worker-skill", "worker-pkg"],
  ]) {
    writePackageSkill({ sitePackages, packageDir, skillName, packageName });
  }
  for (const [packageName, skillName] of [
    ["api-node-pkg", "api-node-skill"],
    ["root-node-pkg", "root-node-skill"],
    ["worker-node-pkg", "worker-node-skill"],
  ]) {
    writeNodePackageSkill({
      nodeModules: join(project, "node_modules"),
      packageName,
      skillName,
    });
  }
  process.chdir(project);
  const { log } = mockConsole();

  await createProgram().parseAsync(["node", "library-skills", "scan", "--json"]);
  const payload = JSON.parse(String(log.mock.calls.at(-1)?.[0]));

  expect(payload.workspace_member).toBe("");
  expect(payload.dependency_files).toEqual([
    join(project, "pyproject.toml"),
    join(project, "packages", "api", "pyproject.toml"),
    join(project, "packages", "worker", "pyproject.toml"),
    join(project, "package.json"),
    join(project, "packages", "api", "package.json"),
    join(project, "packages", "worker", "package.json"),
  ]);
  expect(payload.skills.map((skill: { name: string }) => skill.name)).toEqual([
    "api-skill",
    "root-skill",
    "worker-skill",
    "api-node-skill",
    "root-node-skill",
    "worker-node-skill",
  ]);
});

test("CLI scan from uv workspace non-member subdir uses root and all member deps", async () => {
  const project = writeWorkspace();
  const docs = join(project, "docs");
  const sitePackages = join(project, ".venv", "lib", "python3.12", "site-packages");
  mkdirSync(docs, { recursive: true });
  for (const [packageDir, skillName, packageName] of [
    ["api_pkg", "api-skill", "api-pkg"],
    ["root_pkg", "root-skill", "root-pkg"],
    ["worker_pkg", "worker-skill", "worker-pkg"],
  ]) {
    writePackageSkill({ sitePackages, packageDir, skillName, packageName });
  }
  process.chdir(docs);
  const { log } = mockConsole();

  await createProgram().parseAsync(["node", "library-skills", "scan", "--json"]);
  const payload = JSON.parse(String(log.mock.calls.at(-1)?.[0]));

  expect(payload.workspace_member).toBe("");
  expect(payload.skills.map((skill: { name: string }) => skill.name)).toEqual([
    "api-skill",
    "root-skill",
    "worker-skill",
  ]);
});

test("CLI scan in Node workspace member uses member deps and root node_modules", async () => {
  const project = writeNodeWorkspace();
  const api = join(project, "packages", "api");
  const apiSrc = join(api, "src");
  mkdirSync(apiSrc, { recursive: true });
  for (const [packageName, skillName] of [
    ["api-pkg", "api-skill"],
    ["workspace-lib", "workspace-lib-skill"],
    ["root-pkg", "root-skill"],
    ["worker-pkg", "worker-skill"],
    ["transitive-node-pkg", "transitive-node-skill"],
  ]) {
    writeNodePackageSkill({
      nodeModules: join(project, "node_modules"),
      packageName,
      skillName,
    });
  }
  process.chdir(apiSrc);
  const { log } = mockConsole();

  await createProgram().parseAsync(["node", "library-skills", "scan", "--json"]);
  const payload = JSON.parse(String(log.mock.calls.at(-1)?.[0]));

  expect(payload.project_root).toBe(project);
  expect(payload.workspace_root).toBe(project);
  expect(payload.workspace_member).toBe(api);
  expect(payload.dependency_files).toEqual([join(api, "package.json")]);
  expect(payload.node_modules).toBe(join(project, "node_modules"));
  expect(payload.skills.map((skill: { name: string }) => skill.name)).toEqual([
    "api-skill",
    "workspace-lib-skill",
  ]);
});

test("CLI scan from Node workspace root uses root and all member deps", async () => {
  const project = writeNodeWorkspace();
  for (const [packageName, skillName] of [
    ["api-pkg", "api-skill"],
    ["workspace-lib", "workspace-lib-skill"],
    ["root-pkg", "root-skill"],
    ["worker-pkg", "worker-skill"],
    ["transitive-node-pkg", "transitive-node-skill"],
  ]) {
    writeNodePackageSkill({
      nodeModules: join(project, "node_modules"),
      packageName,
      skillName,
    });
  }
  process.chdir(project);
  const { log } = mockConsole();

  await createProgram().parseAsync(["node", "library-skills", "scan", "--json"]);
  const payload = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
  await createProgram().parseAsync([
    "node",
    "library-skills",
    "scan",
    "--json",
    "--all",
  ]);
  const allPayload = JSON.parse(String(log.mock.calls.at(-1)?.[0]));

  expect(payload.workspace_member).toBe("");
  expect(payload.dependency_files).toEqual([
    join(project, "package.json"),
    join(project, "packages", "api", "package.json"),
    join(project, "packages", "worker", "package.json"),
  ]);
  expect(payload.skills.map((skill: { name: string }) => skill.name)).toEqual([
    "api-skill",
    "root-skill",
    "worker-skill",
    "workspace-lib-skill",
  ]);
  expect(payload.skills.map((skill: { name: string }) => skill.name)).not.toContain(
    "transitive-node-skill",
  );
  expect(allPayload.skills.map((skill: { name: string }) => skill.name)).toContain(
    "transitive-node-skill",
  );
});

test("CLI scan from Node workspace non-member subdir uses root and all member deps", async () => {
  const project = writeNodeWorkspace();
  const docs = join(project, "docs");
  mkdirSync(docs, { recursive: true });
  for (const [packageName, skillName] of [
    ["api-pkg", "api-skill"],
    ["root-pkg", "root-skill"],
    ["worker-pkg", "worker-skill"],
  ]) {
    writeNodePackageSkill({
      nodeModules: join(project, "node_modules"),
      packageName,
      skillName,
    });
  }
  process.chdir(docs);
  const { log } = mockConsole();

  await createProgram().parseAsync(["node", "library-skills", "scan", "--json"]);
  const payload = JSON.parse(String(log.mock.calls.at(-1)?.[0]));

  expect(payload.workspace_member).toBe("");
  expect(payload.skills.map((skill: { name: string }) => skill.name)).toEqual([
    "api-skill",
    "root-skill",
    "worker-skill",
  ]);
});

test("CLI scan in Node workspace does not ignore member-local node_modules", async () => {
  const project = writeNodeWorkspace();
  const api = join(project, "packages", "api");
  writeNodePackageSkill({
    nodeModules: join(project, "node_modules"),
    packageName: "api-pkg",
    skillName: "root-api-skill",
  });
  writeNodePackageSkillAt({
    packageRoot: join(api, "node_modules", "api-pkg"),
    packageName: "api-pkg",
    skillName: "member-api-skill",
  });
  process.chdir(api);
  const { log } = mockConsole();

  await createProgram().parseAsync(["node", "library-skills", "scan", "--json"]);
  const payload = JSON.parse(String(log.mock.calls.at(-1)?.[0]));

  expect(payload.node_modules).toBe(join(api, "node_modules"));
  expect(payload.skills.map((skill: { name: string }) => skill.name)).toEqual([
    "member-api-skill",
  ]);
});

test("CLI installs all discovered skills with --yes --all", async () => {
  const project = writeProjectWithTopLevelAndTransitiveSkills();
  process.chdir(project);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);

  await createProgram().parseAsync(["node", "library-skills", "install", "--yes", "--all"]);

  expect(existsSync(join(project, ".agents", "skills", "top-skill"))).toBe(true);
  expect(existsSync(join(project, ".agents", "skills", "transitive-skill"))).toBe(true);
});

test("CLI helpers filter skills and classify installed statuses", () => {
  const root = tempDir();
  const target = { name: "universal", path: join(root, ".agents", "skills") };
  mkdirSync(target.path, { recursive: true });
  const up = makeSkill({ name: "up", skillDir: writeSkill(join(root, "src", "up"), "up", "Up.") });
  const real = makeSkill({
    name: "real",
    skillDir: writeSkill(join(root, "src", "real"), "real", "Real."),
  });
  const outdated = makeSkill({
    name: "outdated",
    skillDir: writeSkill(join(root, "src", "outdated-new"), "outdated", "Outdated."),
  });
  const broken = makeSkill({
    name: "broken",
    skillDir: writeSkill(join(root, "src", "broken"), "broken", "Broken."),
  });
  const newSkill = makeSkill({
    name: "new",
    skillDir: writeSkill(join(root, "src", "new"), "new", "New."),
  });
  const old = writeSkill(join(root, "old"), "old", "Old.");

  symlinkSync(up.skillDir, join(target.path, "up"));
  symlinkSync(real.skillDir, join(target.path, "alias"));
  symlinkSync(old, join(target.path, "outdated"));
  symlinkSync(old, join(target.path, "orphan"));
  symlinkSync(join(root, "missing"), join(target.path, "broken"));
  writeSkill(join(target.path, "manual"), "manual", "Manual.");

  const statuses = cliTesting.installedStatuses({
    preserved: new Set(),
    targets: [target],
    skills: [up, real, outdated, broken, newSkill],
  });
  const statusByName = new Map(statuses.map((status) => [status.name, status.status]));

  expect(statusByName.get("up")).toBe("up to date");
  expect(statusByName.get("alias")).toBe("name mismatch");
  expect(statusByName.get("outdated")).toBe("outdated");
  expect(statusByName.get("orphan")).toBe("orphaned");
  expect(statusByName.get("broken")).toBe("broken");
  expect(statusByName.get("manual")).toBe("hand-authored");
  expect(statusByName.get("new")).toBe("new");

  expect(
    cliTesting.filterInstallableSkills({
      skills: [up, makeSkill({ name: "up", skillDir: real.skillDir })],
      selectedNames: [],
      collisions: new Set(["up"]),
    }),
  ).toEqual([]);
  expect(
    cliTesting.filterInstallableSkills({
      skills: [up, real],
      selectedNames: ["real"],
      collisions: new Set(),
    }),
  ).toEqual([real]);
  expect(cliTesting.findCollisions([up, real, makeSkill({ name: "up", skillDir: up.skillDir })])).toEqual(
    new Set(["up"]),
  );
  expect(cliTesting.displayPath(join(root, ".agents", "skills", "up"), root)).toBe(
    join(".agents", "skills", "up"),
  );
  expect(cliTesting.displayPath(root, root)).toBe(".");
  expect(cliTesting.displayPath(join(tempDir(), "outside"), root)).toMatch(/outside$/);
  expect(cliTesting.displayPath(null, root)).toBe("");
  expect(
    cliTesting.targetPromptName({
      name: "universal",
      path: join(root, ".agents", "skills"),
    }),
  ).toBe("Agents (.agents/skills)");
  expect(
    cliTesting.targetPromptName({
      name: "claude-compatible",
      path: join(root, ".claude", "skills"),
    }),
  ).toBe("Claude Code (.claude/skills)");
  expect(
    cliTesting.targetPromptName({
      name: "custom",
      path: join(root, "custom"),
    }),
  ).toBe("custom");
  expect(
    cliTesting.targetShortName({
      name: "universal",
      path: join(root, ".agents", "skills"),
    }),
  ).toBe("Agents");
  expect(
    cliTesting.targetShortName({
      name: "claude-compatible",
      path: join(root, ".claude", "skills"),
    }),
  ).toBe("Claude Code");
  expect(
    cliTesting.targetShortName({
      name: "custom",
      path: join(root, "custom"),
    }),
  ).toBe("custom");
  expect(
    cliTesting
      .repairableStatuses(statuses)
      .map((status) => status.name)
      .sort(),
  ).toEqual(["broken", "outdated"]);
  expect(cliTesting.removableStatuses(statuses).map((status) => status.name)).toEqual([
    "orphan",
  ]);
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  cliTesting.printTable(["Name", "Value"], [{ Name: "demo", Value: "ok" }]);
  expect(log.mock.calls.map((call) => call[0])).toEqual([
    "Name  Value",
    "----  -----",
    "demo  ok   ",
  ]);
  log.mockClear();
  cliTesting.printSummary({ repaired: 1, removed: 2 });
  expect(log).toHaveBeenCalledWith(expect.stringContaining("repaired: 1"));
  expect(log).toHaveBeenCalledWith(expect.stringContaining("removed: 2"));
});

test("CLI reconcile helpers cover interactive selection and missing removals", async () => {
  const root = tempDir();
  const target = { name: "universal", path: join(root, ".agents", "skills") };
  mkdirSync(target.path, { recursive: true });
  const skillDir = writeSkill(join(root, "src", "repair"), "repair", "Repair.");
  const status = {
    target,
    name: "repair",
    type: "symlink" as const,
    path: join(target.path, "repair"),
    targetPath: join(root, "missing"),
    status: "broken" as const,
    skill: makeSkill({ name: "repair", skillDir }),
  };
  vi.mocked(checkbox).mockImplementationOnce(async (prompt) => {
    expect(prompt.message).toContain("repair");
    expect(prompt.choices[0].name).toBe("repair [Agents]");
    return [prompt.choices[0].value];
  });
  const { log } = mockConsole();

  await expect(cliTesting.selectStatusesInteractive([status], "repair")).resolves.toEqual([
    status,
  ]);
  expect(log).toHaveBeenCalledWith(expect.stringContaining("repair"));
  await expect(cliTesting.selectStatusesInteractive([], "repair")).resolves.toEqual([]);

  expect(cliTesting.removeSelected({ statuses: [status], projectRoot: root })).toBe(0);
  expect(log).toHaveBeenCalledWith("Not found: repair (universal)");
});

test("CLI list and scan commands cover JSON, installed, warnings, and empty output", async () => {
  const project = writeProjectWithTopLevelAndTransitiveSkills();
  process.chdir(project);
  const { log } = mockConsole();

  await main(["node", "library-skills", "scan", "--all"]);
  expect(log).toHaveBeenCalledWith(expect.stringContaining("transitive-skill"));

  await createProgram().parseAsync(["node", "library-skills", "scan", "--json", "--all"]);
  const scanJson = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
  expect(scanJson.project_root).toBe(project);
  expect(scanJson.installed).toBeUndefined();
  expect(scanJson.skills.map((skill: { name: string }) => skill.name)).toEqual([
    "top-skill",
    "transitive-skill",
  ]);

  await createProgram().parseAsync(["node", "library-skills", "list", "--json", "--all"]);
  const json = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
  expect(json.project_root).toBe(project);
  expect(json.skills.map((skill: { name: string }) => skill.name)).toEqual([
    "top-skill",
    "transitive-skill",
  ]);

  await createProgram().parseAsync(["node", "library-skills", "install", "--yes", "--all"]);
  await createProgram().parseAsync(["node", "library-skills", "list", "--json", "--all"]);
  const installedJson = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
  expect(installedJson.installed.map((status: { name: string }) => status.name)).toEqual([
    "top-skill",
    "transitive-skill",
  ]);

  await createProgram().parseAsync(["node", "library-skills", "list", "--installed"]);
  expect(log).toHaveBeenCalledWith(expect.stringContaining("top-skill"));
  expect(log).toHaveBeenCalledWith(
    expect.stringContaining(join(".agents", "skills", "top-skill")),
  );

  await createProgram().parseAsync(["node", "library-skills", "list", "--all"]);
  expect(log).toHaveBeenCalledWith(expect.stringContaining("transitive-skill"));

  const emptyInstalled = tempDir();
  process.chdir(emptyInstalled);
  writeFileSync(join(emptyInstalled, "pyproject.toml"), "[project]\nname = 'empty'\n");
  await createProgram().parseAsync(["node", "library-skills", "list", "--installed"]);
  expect(log).toHaveBeenCalledWith("No skills installed.");

  process.chdir(project);
  rmSync(join(project, ".venv"), { recursive: true, force: true });
  await createProgram().parseAsync(["node", "library-skills", "list", "--json"]);
  const noEnvJson = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
  expect(noEnvJson.target_environment).toBe("");
  expect(noEnvJson.node_modules).toBe("");

  await createProgram().parseAsync(["node", "library-skills", "scan"]);
  expect(log).toHaveBeenCalledWith(
    expect.stringContaining(
      "Run from a project root after installing dependencies",
    ),
  );
  expect(log).toHaveBeenCalledWith(expect.stringContaining("uv sync"));
  expect(log).toHaveBeenCalledWith(expect.stringContaining("npm install"));
  expect(log).toHaveBeenCalledWith("No skills found in installed packages.");
});

test("CLI install command covers interactive, copy, selected, and skipped installs", async () => {
  const project = writeProjectWithTopLevelAndTransitiveSkills();
  process.chdir(project);
  const { log } = mockConsole();

  vi.mocked(checkbox).mockResolvedValueOnce([]);
  await createProgram().parseAsync(["node", "library-skills", "install"]);
  expect(log).toHaveBeenCalledWith("No skills selected.");

  cliTesting.installSelected({
    preserved: new Set(),
    skills: [
      makeSkill({
        name: "direct-skill",
        skillDir: writeSkill(join(project, "direct-source"), "direct-skill", "Direct skill."),
      }),
    ],
    targets: [{ name: "universal", path: join(project, "direct-skills") }],
    projectRoot: project,
  });
  expect(log).toHaveBeenCalledWith(expect.stringContaining("can be committed to Git"));

  await createProgram().parseAsync([
    "node",
    "library-skills",
    "install",
    "--yes",
    "-s",
    "top-skill",
    "--skill",
    "transitive-skill",
    "--copy",
    "--claude",
  ]);
  expect(lstatSync(join(project, ".agents", "skills", "top-skill")).isDirectory()).toBe(true);
  expect(lstatSync(join(project, ".claude", "skills", "transitive-skill")).isDirectory()).toBe(true);

  await createProgram().parseAsync(["node", "library-skills", "install", "--yes", "--all"]);
  expect(
    log.mock.calls.some(([message]) =>
      String(message).includes("Skipped") &&
      String(message).includes("top-skill"),
    ),
  ).toBe(true);

  expect(() =>
    cliTesting.installSelected({
      preserved: new Set(),
      skills: [makeSkill({ name: "missing-source", skillDir: join(project, "missing") })],
      targets: [{ name: "universal", path: join(project, "other-skills") }],
      projectRoot: project,
      copy: true,
    }),
  ).toThrow();
});

test("CLI default command supports copy mode for new installs", async () => {
  const project = writeProjectWithTopLevelAndTransitiveSkills();
  process.chdir(project);
  mockConsole();

  vi.mocked(checkbox).mockResolvedValueOnce([
    makeSkill({
      name: "top-skill",
      skillDir: join(
        project,
        ".venv",
        "lib",
        "python3.12",
        "site-packages",
        "top_level_pkg",
        ".agents",
        "skills",
        "top-skill",
      ),
    }),
  ]);
  vi.mocked(checkbox).mockResolvedValueOnce([
    { name: "universal", path: join(project, ".agents", "skills") },
  ]);

  await createProgram().parseAsync(["node", "library-skills", "--copy", "--no-tool-skill"]);

  const installed = join(project, ".agents", "skills", "top-skill");
  expect(lstatSync(installed).isDirectory()).toBe(true);
  expect(lstatSync(installed).isSymbolicLink()).toBe(false);
});

test("CLI default command can install the tool skill after package skills", async () => {
  const project = writeProjectWithTopLevelAndTransitiveSkills();
  process.chdir(project);

  vi.mocked(checkbox)
    .mockResolvedValueOnce([
      makeSkill({
        name: "top-skill",
        skillDir: join(
          project,
          ".venv",
          "lib",
          "python3.12",
          "site-packages",
          "top_level_pkg",
          ".agents",
          "skills",
          "top-skill",
        ),
      }),
    ])
    .mockResolvedValueOnce([
      { name: "universal", path: join(project, ".agents", "skills") },
    ])
    .mockResolvedValueOnce([true]);

  await createProgram().parseAsync(["node", "library-skills"]);

  expect(existsSync(join(project, ".agents", "skills", "top-skill"))).toBe(true);
  expect(
    readFileSync(
      join(project, ".agents", "skills", TOOL_SKILL_NAME, "SKILL.md"),
      "utf-8",
    ),
  ).toBe(getToolSkillTemplate());
});

test("CLI interactive install can choose Claude targets", async () => {
  const claudeOnly = writeProjectWithTopLevelAndTransitiveSkills();
  process.chdir(claudeOnly);
  const { log } = mockConsole();

  vi.mocked(checkbox)
    .mockImplementationOnce(async (prompt) => [prompt.choices[1].value])
    .mockImplementationOnce(async (prompt) => {
      expect(prompt.choices.map((choice) => choice.name)).toEqual([
        "Agents (.agents/skills)",
        "Claude Code (.claude/skills)",
      ]);
      expect(prompt.validate?.([])).toBe(
        "Please select at least one installation target.",
      );
      return [prompt.choices[1].value];
    });
  await createProgram().parseAsync(["node", "library-skills", "install"]);

  expect(existsSync(join(claudeOnly, ".agents", "skills", "top-skill"))).toBe(false);
  expect(lstatSync(join(claudeOnly, ".claude", "skills", "top-skill")).isSymbolicLink()).toBe(
    true,
  );

  const both = writeProjectWithTopLevelAndTransitiveSkills();
  process.chdir(both);
  vi.mocked(checkbox)
    .mockImplementationOnce(async (prompt) => [prompt.choices[1].value])
    .mockImplementationOnce(async (prompt) => prompt.choices.map((choice) => choice.value));
  await createProgram().parseAsync(["node", "library-skills", "install"]);

  expect(lstatSync(join(both, ".agents", "skills", "top-skill")).isSymbolicLink()).toBe(true);
  expect(lstatSync(join(both, ".claude", "skills", "top-skill")).isSymbolicLink()).toBe(true);
  expect(log).toHaveBeenCalledWith("Installed 1 skill target(s).");
});

test("CLI install and sync cancel when no targets are selected", async () => {
  const installProject = writeProjectWithTopLevelAndTransitiveSkills();
  process.chdir(installProject);
  const { log } = mockConsole();

  vi.mocked(checkbox).mockResolvedValueOnce([]);
  await createProgram().parseAsync(["node", "library-skills", "install", "--all"]);
  expect(log).toHaveBeenCalledWith("No installation targets selected.");
  expect(existsSync(join(installProject, ".agents", "skills", "top-skill"))).toBe(false);

  const syncProject = writeProjectWithTopLevelAndTransitiveSkills();
  process.chdir(syncProject);
  vi.mocked(checkbox).mockResolvedValueOnce([]);
  await createProgram().parseAsync(["node", "library-skills", "--all"]);
  expect(log).toHaveBeenCalledWith("No installation targets selected.");
  expect(existsSync(join(syncProject, ".agents", "skills", "top-skill"))).toBe(false);
});

test("CLI remove command covers selected, interactive, and empty removals", async () => {
  const project = writeProjectWithTopLevelAndTransitiveSkills();
  process.chdir(project);
  const { log } = mockConsole();

  await createProgram().parseAsync(["node", "library-skills", "install", "--yes", "--all"]);
  await createProgram().parseAsync(["node", "library-skills", "remove", "top-skill"]);
  expect(log).toHaveBeenCalledWith(expect.stringContaining("top-skill (universal)"));

  vi.mocked(checkbox).mockImplementationOnce(async (prompt) => {
    expect(prompt.choices[0].name).toBe("transitive-skill [Agents]");
    const choice = prompt.choices[0].value;
    unlinkSync(choice.path);
    return [choice];
  });
  await createProgram().parseAsync(["node", "library-skills", "remove"]);
  expect(log).toHaveBeenCalledWith("Not found: transitive-skill (universal)");

  vi.mocked(checkbox).mockResolvedValueOnce([]);
  await createProgram().parseAsync(["node", "library-skills", "remove"]);
  expect(log).toHaveBeenCalledWith("No skills selected.");

  await createProgram().parseAsync(["node", "library-skills", "remove", "--yes"]);
  expect(log).toHaveBeenCalledWith("No skills selected.");
});

test("CLI list and remove include existing Claude target without flag", async () => {
  const project = writeProjectWithTopLevelAndTransitiveSkills();
  process.chdir(project);
  const { log } = mockConsole();
  const source = join(
    project,
    ".venv",
    "lib",
    "python3.12",
    "site-packages",
    "top_pkg",
    ".agents",
    "skills",
    "top-skill",
  );
  mkdirSync(join(project, ".claude", "skills"), { recursive: true });
  symlinkSync(source, join(project, ".claude", "skills", "top-skill"));

  await createProgram().parseAsync(["node", "library-skills", "list", "--installed"]);
  expect(log).toHaveBeenCalledWith(expect.stringContaining("claude-compatible"));
  expect(log).toHaveBeenCalledWith(
    expect.stringContaining(join(".claude", "skills", "top-skill")),
  );

  await createProgram().parseAsync(["node", "library-skills", "remove", "top-skill"]);
  expect(log).toHaveBeenCalledWith(
    expect.stringContaining("top-skill (claude-compatible)"),
  );
  expect(existsSync(join(project, ".claude", "skills", "top-skill"))).toBe(false);
});

test("CLI list installed and remove do not create missing target directories", async () => {
  const project = tempDir();
  process.chdir(project);
  mkdirSync(join(project, ".claude"));
  writeFileSync(join(project, "pyproject.toml"), "[project]\nname = 'empty'\n");
  const { log } = mockConsole();

  await createProgram().parseAsync(["node", "library-skills", "list", "--installed"]);
  await createProgram().parseAsync(["node", "library-skills", "remove", "--yes"]);

  expect(log).toHaveBeenCalledWith("No skills installed.");
  expect(log).toHaveBeenCalledWith("No skills selected.");
  expect(existsSync(join(project, ".agents", "skills"))).toBe(false);
  expect(existsSync(join(project, ".claude", "skills"))).toBe(false);
});

test("CLI sync covers check mode, interactive installs, and automatic drift reconcile", async () => {
  const project = writeProjectWithTopLevelAndTransitiveSkills();
  process.chdir(project);
  const { log } = mockConsole();

  vi.mocked(checkbox).mockImplementationOnce(async (prompt) => [prompt.choices[0].value]);
  await cliTesting.sync({ all: true, toolSkill: false });
  expect(lstatSync(join(project, ".agents", "skills", "top-skill")).isSymbolicLink()).toBe(true);
  expect(log).toHaveBeenCalledWith("Installed 2 skill target(s).");

  unlinkSync(join(project, ".agents", "skills", "top-skill"));
  symlinkSync(join(project, "missing"), join(project, ".agents", "skills", "top-skill"));
  unlinkSync(join(project, ".agents", "skills", "transitive-skill"));
  symlinkSync(
    writeSkill(join(project, "old-transitive"), "transitive-skill", "Old transitive."),
    join(project, ".agents", "skills", "transitive-skill"),
  );
  await cliTesting.sync({ yes: true, all: true, check: true });
  expect(process.exitCode).toBe(1);
  process.exitCode = undefined;

  await cliTesting.sync({ yes: true, all: true });
  expect(existsSync(join(project, ".agents", "skills", "top-skill", "SKILL.md"))).toBe(true);
  expect(existsSync(join(project, ".agents", "skills", "transitive-skill", "SKILL.md"))).toBe(true);
  expect(log).toHaveBeenCalledWith(expect.stringContaining("top-skill"));

  symlinkSync(
    writeSkill(join(project, "old-orphan"), "old-orphan", "Old orphan."),
    join(project, ".agents", "skills", "orphan-skill"),
  );
  symlinkSync(join(project, "missing-orphan"), join(project, ".agents", "skills", "broken-orphan"));
  await cliTesting.sync({ yes: true });
  expect(lstatExists(join(project, ".agents", "skills", "orphan-skill"))).toBe(false);
  expect(lstatExists(join(project, ".agents", "skills", "broken-orphan"))).toBe(false);
  expect(log).toHaveBeenCalledWith(expect.stringContaining("Removed orphaned symlink"));
  expect(log).toHaveBeenCalledWith(expect.stringContaining("Removed broken symlink"));

  const claudeProject = writeProjectWithTopLevelAndTransitiveSkills();
  process.chdir(claudeProject);
  mkdirSync(join(claudeProject, ".claude", "skills"), { recursive: true });
  const claudeSkill = join(claudeProject, ".claude", "skills", "top-skill");
  symlinkSync(join(claudeProject, "missing"), claudeSkill);
  await cliTesting.sync({ yes: true });
  expect(lstatSync(claudeSkill).isSymbolicLink()).toBe(true);
  expect(existsSync(join(claudeSkill, "SKILL.md"))).toBe(true);

  const empty = tempDir();
  process.chdir(empty);
  await cliTesting.sync({ yes: true });
  expect(log).toHaveBeenCalledWith("No installed or discovered skills found.");
  expect(log).toHaveBeenCalledWith("No changes needed.");

  await cliTesting.sync({ yes: true, check: true });
  expect(process.exitCode).toBeUndefined();

  const interactive = tempDir();
  const interactiveSitePackages = join(interactive, ".venv", "lib", "python3.12", "site-packages");
  mkdirSync(interactiveSitePackages, { recursive: true });
  writeFileSync(join(interactive, ".venv", "pyvenv.cfg"), "");
  writePackageSkill({
    sitePackages: interactiveSitePackages,
    packageDir: "interactive_pkg",
    skillName: "interactive-skill",
    packageName: "interactive-pkg",
  });
  process.chdir(interactive);
  vi.mocked(checkbox)
    .mockImplementationOnce(async (prompt) => [prompt.choices[1].value])
    .mockImplementationOnce(async (prompt) => [prompt.choices[0].value]);
  await cliTesting.sync({ toolSkill: false });
  expect(lstatSync(join(interactive, ".agents", "skills", "interactive-skill")).isSymbolicLink()).toBe(
    true,
  );

  process.chdir(project);
  vi.mocked(checkbox).mockImplementationOnce(async (prompt) =>
    prompt.choices.map((choice) => choice.value),
  );
  await createProgram().parseAsync(["--all", "--no-tool-skill"], { from: "user" });
  expect(log).toHaveBeenCalledWith("Installed 2 skill target(s).");
});

test("CLI sync manages the copied tool skill explicitly", async () => {
  const project = writeProjectWithTopLevelAndTransitiveSkills();
  process.chdir(project);
  const { log } = mockConsole();

  await cliTesting.sync({ toolSkill: true });

  const installed = join(project, ".agents", "skills", TOOL_SKILL_NAME);
  expect(readFileSync(join(installed, "SKILL.md"), "utf-8")).toBe(
    getToolSkillTemplate(),
  );
  expect(existsSync(join(installed, TOOL_SKILL_MARKER))).toBe(true);

  writeFileSync(join(installed, "SKILL.md"), "stale");
  await cliTesting.sync({ toolSkill: true });

  expect(log).toHaveBeenCalledWith(expect.stringContaining("tool skill: stale"));
  expect(log.mock.calls.flat().join("\n")).not.toContain("hand-authored");
  expect(readFileSync(join(installed, "SKILL.md"), "utf-8")).toBe(
    getToolSkillTemplate(),
  );

  rmSync(installed, { recursive: true, force: true });
  await cliTesting.sync({ toolSkill: false, yes: true });
  expect(existsSync(installed)).toBe(false);
});

test("CLI check and sync preserve the managed tool skill's line endings", async () => {
  const project = tempDir();
  writeFileSync(join(project, "package.json"), "{}");
  process.chdir(project);
  mockConsole();
  const managed = installTestToolSkill(join(project, ".agents", "skills"));
  const skillMd = join(managed, "SKILL.md");

  for (const ending of ["\n", "\r\n"]) {
    const installed = getToolSkillTemplate().replace(/\r?\n/g, ending);
    writeFileSync(skillMd, installed);

    await main(["node", "library-skills", "--check"]);
    expect(process.exitCode).toBeUndefined();
    await main(["node", "library-skills", "--yes"]);
    expect(readFileSync(skillMd, "utf8")).toBe(installed);
  }
});

test("stale tool skills refresh without prompting", async () => {
  const project = tempDir();
  writeFileSync(join(project, "package.json"), "{}");
  process.chdir(project);
  const { log } = mockConsole();
  const managed = installTestToolSkill(join(project, ".claude", "skills"));
  const instructions = join(managed, "SKILL.md");
  writeFileSync(instructions, "old instructions");
  writeFileSync(join(managed, "notes.txt"), "local notes");

  await main(["node", "library-skills", "--check"]);
  expect(process.exitCode).toBe(1);
  process.exitCode = undefined;
  await main(["node", "library-skills", "--no-tool-skill", "--yes"]);
  expect(readFileSync(instructions, "utf8")).toBe("old instructions");

  await main(["node", "library-skills", "--yes"]);
  expect(readFileSync(instructions, "utf8")).toBe(getToolSkillTemplate());
  expect(readFileSync(join(managed, "notes.txt"), "utf8")).toBe("local notes");
  expect(existsSync(join(project, ".agents", "skills", TOOL_SKILL_NAME))).toBe(false);
  await main(["node", "library-skills", "--check"]);
  expect(process.exitCode).toBeUndefined();
  await main(["node", "library-skills", "--yes"]);
  expect(log).toHaveBeenCalledWith("No changes needed.");

  rmSync(instructions);
  await main(["node", "library-skills"]);
  expect(readFileSync(instructions, "utf8")).toBe(getToolSkillTemplate());
  expect(checkbox).not.toHaveBeenCalled();
});

test("agent install refreshes an existing tool skill", async () => {
  const project = writeProjectWithTopLevelAndTransitiveSkills();
  process.chdir(project);
  mockConsole();
  const managed = installTestToolSkill(join(project, ".claude", "skills"));
  const instructions = join(managed, "SKILL.md");
  writeFileSync(instructions, "old instructions");
  const args = ["install", "--yes", "--skill", "top-skill"];

  await main(["node", "library-skills", "--no-tool-skill", ...args]);
  expect(readFileSync(instructions, "utf8")).toBe("old instructions");
  await main(["node", "library-skills", ...args]);
  expect(readFileSync(instructions, "utf8")).toBe(getToolSkillTemplate());
  expect(lstatSync(join(project, ".agents", "skills", "top-skill")).isSymbolicLink()).toBe(true);
  const blocked = join(project, ".agents", "skills", TOOL_SKILL_NAME);
  expect(existsSync(blocked)).toBe(false);
  mkdirSync(blocked);
  writeFileSync(join(blocked, "SKILL.md"), "mine");
  await main(["node", "library-skills", "--tool-skill", ...args]);
  expect(process.exitCode).toBe(1);
  process.exitCode = undefined;
  expect(readFileSync(join(blocked, "SKILL.md"), "utf8")).toBe("mine");
});

test("CLI sync prompts for missing tool skill without new skills", async () => {
  const project = writeProjectWithTopLevelAndTransitiveSkills();
  process.chdir(project);
  const topSkill = join(project, ".agents", "skills", "top-skill");
  mkdirSync(dirname(topSkill), { recursive: true });
  symlinkSync(
    join(
      project,
      ".venv",
      "lib",
      "python3.12",
      "site-packages",
      "top_level_pkg",
      ".agents",
      "skills",
      "top-skill",
    ),
    topSkill,
    "dir",
  );
  vi.mocked(checkbox).mockResolvedValueOnce([true]);

  await cliTesting.sync({});

  const installed = join(project, ".agents", "skills", TOOL_SKILL_NAME);
  expect(readFileSync(join(installed, "SKILL.md"), "utf-8")).toBe(
    getToolSkillTemplate(),
  );
});

test("CLI check tool skill covers default, Claude, and blocked targets", async () => {
  const project = writeProjectWithTopLevelAndTransitiveSkills();
  process.chdir(project);
  const { log } = mockConsole();

  await cliTesting.sync({ check: true });
  expect(process.exitCode).toBeUndefined();

  await cliTesting.sync({ check: true, toolSkill: true, claude: true });
  expect(process.exitCode).toBe(1);
  process.exitCode = undefined;
  expect(log).toHaveBeenCalledWith(expect.stringContaining("tool skill: missing"));
  expect(log).toHaveBeenCalledWith(
    expect.stringContaining(join(".claude", "skills", "library-skills")),
  );

  const handAuthored = join(project, ".agents", "skills", TOOL_SKILL_NAME);
  mkdirSync(handAuthored, { recursive: true });
  writeFileSync(join(handAuthored, "SKILL.md"), "mine");
  await cliTesting.sync({ toolSkill: true });
  expect(process.exitCode).toBe(1);
  process.exitCode = undefined;
  expect(readFileSync(join(handAuthored, "SKILL.md"), "utf-8")).toBe("mine");
});

test("CLI explicit tool skill fails after package install when target is blocked", async () => {
  const project = writeProjectWithTopLevelAndTransitiveSkills();
  process.chdir(project);
  const handAuthored = join(project, ".agents", "skills", TOOL_SKILL_NAME);
  mkdirSync(handAuthored, { recursive: true });
  writeFileSync(join(handAuthored, "SKILL.md"), "mine");

  await cliTesting.sync({ all: true, yes: true, toolSkill: true });

  expect(process.exitCode).toBe(1);
  process.exitCode = undefined;
  expect(existsSync(join(project, ".agents", "skills", "top-skill"))).toBe(true);
  expect(readFileSync(join(handAuthored, "SKILL.md"), "utf-8")).toBe("mine");
});

test("CLI sync deduplicates new skills across selected targets", async () => {
  const project = writeProjectWithTopLevelAndTransitiveSkills();
  process.chdir(project);
  mkdirSync(join(project, ".agents"));
  mkdirSync(join(project, ".claude"));

  vi.mocked(checkbox)
    .mockImplementationOnce(async (prompt) => {
      expect(prompt.choices[0]).toEqual(new Separator("top-level-pkg"));
      expect(prompt.choices.slice(1).map((choice) => choice.name)).toEqual(["  top-skill"]);
      return [prompt.choices[1].value];
    })
    .mockImplementationOnce(async (prompt) => prompt.choices.map((choice) => choice.value));

  await cliTesting.sync({ toolSkill: false });

  expect(lstatSync(join(project, ".agents", "skills", "top-skill")).isSymbolicLink()).toBe(true);
  expect(lstatSync(join(project, ".claude", "skills", "top-skill")).isSymbolicLink()).toBe(true);
});


test("npm includes use top-level installations, shortest paths, and every reaching root", async () => {
  const project = tempDir();
  const modules = join(project, "node_modules");
  writeFileSync(join(project, "package.json"), JSON.stringify({ dependencies: { first: "*", second: "*" } }));

  function includes(name: string, names: string[]) {
    const dir = join(modules, name);
    mkdirSync(join(dir, ".agents"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version: "2.0.0" }));
    writeFileSync(join(dir, ".agents/library-skills.json"), JSON.stringify({ include: names, future: true }));
  }
  includes("first", ["z", "first", "short", "missing"]);
  includes("second", ["a"]);
  includes("z", ["@scope/shared", "missing"]);
  includes("a", [" @scope/shared ", "short", "@scope/shared"]);
  includes("@scope/shared", ["leaf", "first"]);
  includes("short", ["leaf"]);
  writeNodePackageSkill({ nodeModules: modules, packageName: "leaf", skillName: "leaf-skill", version: "2.0.0" });
  writeSkill(join(modules, "leaf/.agents/skills/another"), "another", "Another skill.");
  writeSkill(join(modules, "@scope/shared/.agents/skills/shared"), "shared", "Shared skill.");
  writeNodePackageSkill({ nodeModules: modules, packageName: "unrelated", skillName: "unrelated" });
  for (const name of ["leaf", "missing"]) {
    writeNodePackageSkill({ nodeModules: join(modules, "z/node_modules"), packageName: name, skillName: "private-version" });
  }

  process.chdir(project);
  const { log } = mockConsole();
  await main(["node", "library-skills", "scan", "--json"]);
  const scan = JSON.parse(String(log.mock.lastCall?.[0]));
  expect(scan.skills.map((skill: Skill) => skill.name)).toEqual(["shared", "another", "leaf-skill"]);
  for (const skill of scan.skills) {
    expect(skill.roots).toEqual(["first", "second"]);
    expect(skill.version).toBe("2.0.0");
  }
  expect(scan.missing_includes).toEqual([{ package: "missing", ecosystem: "npm", included_by: ["first", "z"] }]);
  expect(scan.warnings).toEqual([]);

  await main(["node", "library-skills", "list", "--json", "--all"]);
  const all = JSON.parse(String(log.mock.lastCall?.[0]));
  expect(all.skills).toEqual([...scan.skills, expect.objectContaining({ name: "unrelated", roots: [] })]);
  expect(all.missing_includes).toEqual(scan.missing_includes);

  log.mockClear();
  await main(["node", "library-skills", "list"]);
  const lines = [
    "first (included by @scope/shared, first)",
    "  missing (not installed) (also included by z)",
    "  short (also included by a)",
    "    leaf (also included by @scope/shared)",
    "      another  2.0.0  Another skill.",
    "      leaf-skill  2.0.0  leaf-skill description.",
    "second",
    "  a",
    "    @scope/shared (also included by z)",
    "      shared  2.0.0  Shared skill.",
  ];
  expect(log.mock.calls.map(([line]) => line)).toEqual(lines);

  vi.mocked(checkbox<Skill>).mockImplementationOnce(async ({ choices }) => {
    const headings = choices.filter(Separator.isSeparator).map((choice) => choice.separator);
    expect(headings).toContain("    @scope/shared (also included by z)");
    expect(headings).not.toContainEqual(expect.stringContaining("missing"));

    const skills = choices.flatMap((choice) => "value" in choice ? [choice.value] : []);
    expect(skills.map((skill) => skill.name)).toEqual(["another", "leaf-skill", "shared"]);
    return skills.filter((skill) => skill.name === "leaf-skill");
  });
  await main(["node", "library-skills", "install", "--claude"]);
  const target = join(project, ".agents/skills");
  expect(readlinkSync(join(target, "leaf-skill"))).toContain("node_modules/leaf/.agents/skills/leaf-skill");
  expect(existsSync(join(target, "another"))).toBe(false);
  await main(["node", "library-skills", "install", "--yes", "--skill", "shared", "--skill", "another"]);
  expect(existsSync(join(target, "shared/SKILL.md"))).toBe(true);
  expect(existsSync(join(target, "another/SKILL.md"))).toBe(true);
});

test("npm aliases use the top-level install name", async () => {
  const project = tempDir();
  const modules = join(project, "node_modules");
  const alias = "@old/yaml";
  writeFileSync(join(project, "package.json"), JSON.stringify({ dependencies: { wrapper: "*", [alias]: "npm:yaml@1" } }));
  const wrapper = join(modules, "wrapper");
  mkdirSync(join(wrapper, ".agents"), { recursive: true });
  writeFileSync(join(wrapper, "package.json"), JSON.stringify({ name: "wrapper" }));
  writeFileSync(join(wrapper, ".agents/library-skills.json"), JSON.stringify({ include: [alias, "yaml"] }));
  writeNodePackageSkillAt({ packageRoot: join(modules, alias), packageName: "yaml", version: "1", skillName: "yaml-v1" });

  process.chdir(project);
  const { log } = mockConsole();
  async function scan() {
    await main(["node", "library-skills", "scan", "--json"]);
    return JSON.parse(String(log.mock.lastCall?.[0]));
  }

  const old = { name: "yaml-v1", package: alias, version: "1", roots: [alias, "wrapper"] };
  expect(await scan()).toMatchObject({
    skills: [old],
    missing_includes: [{ ecosystem: "npm", package: "yaml", included_by: ["wrapper"] }],
  });

  writeNodePackageSkill({ nodeModules: modules, packageName: "yaml", version: "2", skillName: "yaml-v2" });
  expect(await scan()).toMatchObject({
    skills: [old, { name: "yaml-v2", package: "yaml", version: "2", roots: ["wrapper"] }],
    missing_includes: [],
  });
});

test("linked npm names share one skill", async () => {
  const project = tempDir();
  const modules = join(project, "node_modules");
  writeFileSync(join(project, "package.json"), JSON.stringify({ dependencies: { yaml: "*", wrapper: "*" } }));
  writeNodePackageSkill({ nodeModules: modules, packageName: "yaml", skillName: "shared" });
  symlinkSync(join(modules, "yaml"), join(modules, "legacy-yaml"), "dir");
  const wrapper = join(modules, "wrapper");
  mkdirSync(join(wrapper, ".agents"), { recursive: true });
  writeFileSync(join(wrapper, "package.json"), JSON.stringify({ name: "wrapper" }));
  writeFileSync(join(wrapper, ".agents/library-skills.json"), JSON.stringify({ include: ["legacy-yaml"] }));

  process.chdir(project);
  const { log } = mockConsole();
  await main(["node", "library-skills", "scan", "--json"]);
  expect(JSON.parse(String(log.mock.lastCall?.[0])).skills).toMatchObject([
    { name: "shared", package: "yaml", roots: ["wrapper", "yaml"] },
  ]);
});

test("npm CLI resolves Python wheel and editable includes separately from exact npm names", async () => {
  const project = writeProjectWithTopLevelAndTransitiveSkills();
  const site = join(project, ".venv/lib/python3.12/site-packages");
  const source = tempDir();
  const modules = join(project, "node_modules");
  const config = ".agents/library-skills.json";
  const record = join(site, "top_level_pkg-1.0.0.dist-info/RECORD");
  writeFileSync(record, readFileSync(record, "utf8") + "\ntop_level_pkg/" + config + ",,\n");
  writeFileSync(join(site, "top_level_pkg", config), JSON.stringify({ include: ["Editable.Pkg", "only-npm"] }));
  const dist = writeDistribution({ sitePackages: site, distInfoName: "editable.dist-info", packageName: "Editable-Pkg", version: "1", records: [] });
  writeFileSync(join(dist, "direct_url.json"), JSON.stringify({ dir_info: { editable: true }, url: pathToFileURL(source).href }));
  for (const dir of ["src/pkg", "member", "env", ".hidden", "node_modules/private"]) {
    mkdirSync(join(source, dir, ".agents"), { recursive: true });
    writeFileSync(join(source, dir, config), JSON.stringify({ include: [dir === "src/pkg" ? "TRANSITIVE_pkg" : "leaked"] }));
  }
  writeFileSync(join(source, "member/pyproject.toml"), "");
  writeFileSync(join(source, "env/pyvenv.cfg"), "");
  mkdirSync(join(source, "other/.agents"), { recursive: true });
  symlinkSync(join(site, "top_level_pkg", config), join(source, "other", config));
  writeFileSync(join(project, "package.json"), JSON.stringify({ dependencies: { "root.pkg": "*" } }));
  for (const name of ["only-npm", "root.pkg", "root-pkg", "top-level-pkg"]) {
    writeNodePackageSkill({ nodeModules: modules, packageName: name, skillName: name.replace(".", "-") + "-node" });
  }
  writeFileSync(join(modules, "root.pkg", config), JSON.stringify({ include: ["only-npm", "editable-pkg"] }));

  process.chdir(project);
  const { log } = mockConsole();
  await main(["node", "library-skills", "scan", "--json"]);
  const scan = JSON.parse(String(log.mock.lastCall?.[0]));
  expect(scan.skills.map(({ name, roots }: {name: string; roots: string[]}) => [name, roots])).toEqual([
    ["top-skill", ["top-level-pkg"]],
    ["transitive-skill", ["top-level-pkg"]],
    ["only-npm-node", ["root.pkg"]],
    ["root-pkg-node", ["root.pkg"]],
  ]);
  expect(scan.missing_includes).toEqual([
    { package: "editable-pkg", ecosystem: "npm", included_by: ["root.pkg"] },
    { package: "only-npm", ecosystem: "python", included_by: ["top-level-pkg"] },
  ]);
  // An unrelated installed package supplies the same name as a candidate.
  vi.mocked(checkbox).mockImplementationOnce(async ({ choices }) => {
    expect(choices.some((choice) => !Separator.isSeparator(choice) && choice.short === "root-pkg-node")).toBe(false);
    return [];
  });
  await main(["node", "library-skills", "install"]);
  vi.mocked(checkbox).mockClear();
  await main(["node", "library-skills", "install", "--skill", "root-pkg-node"]);
  expect(log).toHaveBeenCalledWith("No skills selected.");
  expect(checkbox).not.toHaveBeenCalled();
});

test("reads only reachable include configs and reports malformed declarations", async () => {
  const project = tempDir();
  const nodeModules = join(project, "node_modules");
  const configs = { array: "[]", malformed: "{", blank: '{"include":[" "]}', nulls: '{"include":null}', empty: '{"extension":1}', ignored: "{" };
  writeFileSync(join(project, "package.json"), JSON.stringify({ dependencies: { array: "*", malformed: "*", blank: "*", nulls: "*", empty: "*" } }));
  for (const [name, contents] of Object.entries(configs)) {
    writeNodePackageSkill({ nodeModules, packageName: name, skillName: name });
    writeFileSync(join(nodeModules, name, ".agents/library-skills.json"), contents);
  }
  process.chdir(project);
  const { log } = mockConsole();
  await main(["node", "library-skills", "scan", "--all", "--json"]);
  const scan = JSON.parse(String(log.mock.lastCall?.[0]));
  const warnings = scan.warnings.map((warning: string) => warning.slice(nodeModules.length + 1));
  expect(warnings).toEqual([
    expect.stringContaining("array/.agents/library-skills.json: expected a JSON object"),
    expect.stringContaining("blank/.agents/library-skills.json: 'include' must be a list of package names"),
    expect.stringContaining("malformed/.agents/library-skills.json: could not read config"),
    expect.stringContaining("nulls/.agents/library-skills.json: 'include' must be a list of package names"),
  ]);
});

function tempDir(): string {
  const directory = mkdtempSync(join(tmpdir(), "library-skills-ts-"));
  tempDirs.push(directory);
  return directory;
}

function writeDistribution({
  sitePackages,
  distInfoName,
  packageName,
  version,
  records,
}: {
  sitePackages: string;
  distInfoName: string;
  packageName: string;
  version: string;
  records: string[];
}): string {
  const distInfo = join(sitePackages, distInfoName);
  mkdirSync(distInfo, { recursive: true });
  writeFileSync(join(distInfo, "METADATA"), `Name: ${packageName}\nVersion: ${version}\n`);
  writeFileSync(join(distInfo, "RECORD"), records.join("\n"));
  return distInfo;
}

function writeSkill(directory: string, name: string, description: string): string {
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\n\nUse this skill.\n`,
  );
  return directory;
}

function writeRawSkill(directory: string, contents: string): string {
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "SKILL.md"), contents);
  return directory;
}

function mockConsole(): {
  log: ReturnType<typeof vi.spyOn>;
  error: ReturnType<typeof vi.spyOn>;
  table: ReturnType<typeof vi.spyOn>;
} {
  return {
    log: vi.spyOn(console, "log").mockImplementation(() => undefined),
    error: vi.spyOn(console, "error").mockImplementation(() => undefined),
    table: vi.spyOn(console, "table").mockImplementation(() => undefined),
  };
}

function writePackageSkill({
  sitePackages,
  packageDir,
  skillName,
  packageName,
}: {
  sitePackages: string;
  packageDir: string;
  skillName: string;
  packageName: string;
}): void {
  writeDistribution({
    sitePackages,
    distInfoName: `${packageDir}-1.0.0.dist-info`,
    packageName,
    version: "1.0.0",
    records: [`${packageDir}/.agents/skills/${skillName}/SKILL.md,,`],
  });
  writeSkill(
    join(sitePackages, packageDir, ".agents", "skills", skillName),
    skillName,
    `${skillName} description.`,
  );
}

function writeNodePackageSkill({
  nodeModules,
  packageName,
  skillName,
  version = "1.0.0",
}: {
  nodeModules: string;
  packageName: string;
  skillName: string;
  version?: string;
}): void {
  const packageRoot = join(nodeModules, packageName);
  writeNodePackageSkillAt({ packageRoot, packageName, skillName, version });
}

function writeNodePackageSkillAt({
  packageRoot,
  packageName,
  skillName,
  version = "1.0.0",
}: {
  packageRoot: string;
  packageName: string;
  skillName: string;
  version?: string;
}): void {
  mkdirSync(packageRoot, { recursive: true });
  writeFileSync(
    join(packageRoot, "package.json"),
    JSON.stringify({ name: packageName, version }),
  );
  writeSkill(
    join(packageRoot, ".agents", "skills", skillName),
    skillName,
    `${skillName} description.`,
  );
}

function writeProjectWithTopLevelAndTransitiveSkills(): string {
  const project = tempDir();
  const sitePackages = join(project, ".venv", "lib", "python3.12", "site-packages");
  mkdirSync(sitePackages, { recursive: true });
  writeFileSync(join(project, ".venv", "pyvenv.cfg"), "");
  writeFileSync(
    join(project, "pyproject.toml"),
    "[project]\ndependencies = ['top-level-pkg']\n",
  );
  writePackageSkill({
    sitePackages,
    packageDir: "top_level_pkg",
    skillName: "top-skill",
    packageName: "top-level-pkg",
  });
  writePackageSkill({
    sitePackages,
    packageDir: "transitive_pkg",
    skillName: "transitive-skill",
    packageName: "transitive-pkg",
  });
  return project;
}

function writeWorkspace(): string {
  const project = tempDir();
  const sitePackages = join(project, ".venv", "lib", "python3.12", "site-packages");
  const api = join(project, "packages", "api");
  const worker = join(project, "packages", "worker");
  mkdirSync(sitePackages, { recursive: true });
  mkdirSync(api, { recursive: true });
  mkdirSync(worker, { recursive: true });
  writeFileSync(join(project, ".venv", "pyvenv.cfg"), "");
  writeFileSync(
    join(project, "pyproject.toml"),
    [
      "[project]",
      'name = "workspace-root"',
      'version = "0.1.0"',
      'dependencies = ["root-pkg>=1"]',
      "",
      "[tool.uv.workspace]",
      'members = ["packages/*"]',
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(api, "pyproject.toml"),
    [
      "[project]",
      'name = "api"',
      'version = "0.1.0"',
      'dependencies = ["api-pkg>=1", "workspace-lib"]',
      "",
      "[tool.uv.sources]",
      "workspace-lib = { workspace = true }",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(worker, "pyproject.toml"),
    [
      "[project]",
      'name = "worker"',
      'version = "0.1.0"',
      'dependencies = ["worker-pkg>=1"]',
      "",
    ].join("\n"),
  );
  return project;
}

function writeNodeWorkspace(): string {
  const project = tempDir();
  const api = join(project, "packages", "api");
  const worker = join(project, "packages", "worker");
  mkdirSync(join(project, "node_modules"), { recursive: true });
  mkdirSync(api, { recursive: true });
  mkdirSync(worker, { recursive: true });
  writeFileSync(
    join(project, "package.json"),
    JSON.stringify({
      name: "workspace-root",
      workspaces: ["packages/*"],
      dependencies: { "root-pkg": "^1.0.0" },
    }),
  );
  writeFileSync(
    join(api, "package.json"),
    JSON.stringify({
      name: "api",
      dependencies: { "api-pkg": "^1.0.0" },
      devDependencies: { "workspace-lib": "workspace:*" },
    }),
  );
  writeFileSync(
    join(worker, "package.json"),
    JSON.stringify({
      name: "worker",
      optionalDependencies: { "worker-pkg": "^1.0.0" },
    }),
  );
  return project;
}

function addNodeWorkspaceFiles(project: string): void {
  const api = join(project, "packages", "api");
  const worker = join(project, "packages", "worker");
  mkdirSync(join(project, "node_modules"), { recursive: true });
  writeFileSync(
    join(project, "package.json"),
    JSON.stringify({
      name: "workspace-root",
      workspaces: ["packages/*"],
      dependencies: { "root-node-pkg": "^1.0.0" },
    }),
  );
  writeFileSync(
    join(api, "package.json"),
    JSON.stringify({
      name: "api",
      dependencies: { "api-node-pkg": "^1.0.0" },
    }),
  );
  writeFileSync(
    join(worker, "package.json"),
    JSON.stringify({
      name: "worker",
      dependencies: { "worker-node-pkg": "^1.0.0" },
    }),
  );
}

function makeSkill({ name, skillDir }: { name: string; skillDir: string }): Skill {
  return {
    name,
    description: "A useful skill.",
    path: join(skillDir, "SKILL.md"),
    packageName: "demo-package",
    packageVersion: "1.0.0",
    skillDir,
  };
}

function lstatExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function writeConanProject(): { project: string; exportDir: string } {
  const project = tempDir();
  writeFileSync(join(project, "package.json"), "{}");
  const exportDir = join(tempDir(), "export");
  writeSkill(join(exportDir, ".agents", "skills", "conan-skill"), "conan-skill", "Conan skill.");
  vi.mocked(discoverConan).mockReturnValue([["dep/1.0#abc", exportDir]]);
  process.chdir(project);
  return { project, exportDir };
}

test("Conan flags forward profiles, settings, options, and lockfile to Conan", () => {
  expect(buildConanArgs({
    conan: true,
    conanProfileHost: ["h"],
    conanProfileBuild: ["b"],
    conanSettingHost: ["os=Linux"],
    conanSettingBuild: ["arch=x86_64"],
    conanOptionHost: ["dep:shared=True"],
    conanOptionBuild: ["dep:fPIC=False"],
    conanLockfile: "conan.lock",
  })).toEqual([
    "--profile:host=h",
    "--profile:build=b",
    "--settings:host=os=Linux",
    "--settings:build=arch=x86_64",
    "--options:host=dep:shared=True",
    "--options:build=dep:fPIC=False",
    "--lockfile=conan.lock",
  ]);
});

test("Conan install records provenance and preserves the link when Conan is disabled", async () => {
  const { project, exportDir } = writeConanProject();
  mockConsole();
  await main(["node", "library-skills", "install", "--conan", "--conan-root-ref", "root/1.0#abc",
    "--conan-profile-host", "p", "--yes", "--skill", "conan-skill"]);
  expect(discoverConan).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({ rootRef: "root/1.0#abc", args: ["--profile:host=p"], includeAll: true }),
  );
  const link = join(project, ".agents", "skills", "conan-skill");
  expect(readlinkSync(link)).toBeTruthy();
  const provenance = JSON.parse(readFileSync(join(project, ".agents", ".library-skills-conan.json"), "utf8"));
  expect(provenance).toEqual({ ".agents/skills/conan-skill": join(exportDir, ".agents", "skills", "conan-skill") });

  rmSync(exportDir, { recursive: true, force: true });
  vi.mocked(discoverConan).mockClear();
  const previous = readlinkSync(link);
  writeNodePackageSkill({ nodeModules: join(project, "node_modules"), packageName: "other", skillName: "conan-skill" });
  await main(["node", "library-skills", "install", "--yes", "--all"]);
  await main(["node", "library-skills", "--check"]);
  await main(["node", "library-skills", "--yes"]);
  expect(discoverConan).not.toHaveBeenCalled();
  expect(readlinkSync(link)).toBe(previous);
  expect(process.exitCode).toBeUndefined();
});

test("Conan sync repairs outdated links and updates provenance", async () => {
  const { project, exportDir } = writeConanProject();
  mockConsole();
  await main(["node", "library-skills", "install", "--conan", "--yes", "--skill", "conan-skill"]);
  const movedExport = join(tempDir(), "export");
  writeSkill(join(movedExport, ".agents", "skills", "conan-skill"), "conan-skill", "Moved skill.");
  vi.mocked(discoverConan).mockReturnValue([["dep/1.0#abc", movedExport]]);
  await main(["node", "library-skills", "--conan", "--yes"]);
  const provenance = JSON.parse(readFileSync(join(project, ".agents", ".library-skills-conan.json"), "utf8"));
  expect(provenance).toEqual({ ".agents/skills/conan-skill": join(movedExport, ".agents", "skills", "conan-skill") });
  expect(readFileSync(join(project, ".agents", "skills", "conan-skill", "SKILL.md"), "utf8")).toContain("Moved skill.");
});

test("Conan export warnings are reported without dropping valid skills", async () => {
  const { project, exportDir } = writeConanProject();
  writeRawSkill(join(exportDir, ".agents", "skills", "bad-skill"), "no frontmatter");
  const { log, error } = mockConsole();
  await main(["node", "library-skills", "install", "--conan", "--yes", "--skill", "conan-skill"]);
  expect(lstatExists(join(project, ".agents", "skills", "conan-skill"))).toBe(true);
  expect(JSON.stringify([log.mock.calls, error.mock.calls])).toContain("bad-skill");
});

test("Conan discovery failure exits without mutating the project", async () => {
  const { project } = writeConanProject();
  vi.mocked(discoverConan).mockImplementation(() => {
    throw new Error("Conan 2 is required");
  });
  const { error } = mockConsole();
  await main(["node", "library-skills", "install", "--conan", "--yes", "--skill", "conan-skill"]);
  expect(error).toHaveBeenCalledWith("Conan discovery failed: Conan 2 is required");
  expect(process.exitCode).toBe(1);
  expect(existsSync(join(project, ".agents", "skills", "conan-skill"))).toBe(false);
  expect(existsSync(join(project, ".agents", ".library-skills-conan.json"))).toBe(false);
});

test("malformed Conan provenance fails before any mutation", async () => {
  const { project } = writeConanProject();
  mkdirSync(join(project, ".agents"), { recursive: true });
  const provenancePath = join(project, ".agents", ".library-skills-conan.json");
  for (const contents of ["[]", "{bad", '{"a": 1}']) {
    writeFileSync(provenancePath, contents);
    const { error } = mockConsole();
    await main(["node", "library-skills", "install", "--conan", "--yes", "--skill", "conan-skill"]);
    expect(error).toHaveBeenCalledWith(expect.stringContaining(".library-skills-conan.json"));
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
  }
  expect(existsSync(join(project, ".agents", "skills", "conan-skill"))).toBe(false);
});

test("removing a Conan link forgets its provenance", async () => {
  const { project } = writeConanProject();
  mockConsole();
  await main(["node", "library-skills", "install", "--conan", "--yes", "--skill", "conan-skill"]);
  await main(["node", "library-skills", "remove", "conan-skill", "--yes"]);
  expect(lstatExists(join(project, ".agents", "skills", "conan-skill"))).toBe(true);
  await main(["node", "library-skills", "remove", "--conan", "conan-skill", "--yes"]);
  expect(lstatExists(join(project, ".agents", "skills", "conan-skill"))).toBe(false);
  expect(existsSync(join(project, ".agents", ".library-skills-conan.json"))).toBe(false);
});

test("Conan settings are rejected without --conan before any mutation", async () => {
  const { project } = writeConanProject();
  const { error } = mockConsole();
  vi.mocked(discoverConan).mockClear();
  await main(["node", "library-skills", "install", "--conan-profile-host", "p", "--yes", "--skill", "conan-skill"]);
  expect(error).toHaveBeenCalledWith("--conan-* options require --conan.");
  expect(process.exitCode).toBe(1);
  expect(discoverConan).not.toHaveBeenCalled();
  expect(existsSync(join(project, ".agents", "skills", "conan-skill"))).toBe(false);
});

test("a Conan link retargeted away from its recorded target is not preserved", async () => {
  const { project, exportDir } = writeConanProject();
  mockConsole();
  await main(["node", "library-skills", "install", "--conan", "--yes", "--skill", "conan-skill"]);
  const link = join(project, ".agents", "skills", "conan-skill");
  const other = join(tempDir(), "other-skill");
  writeSkill(other, "conan-skill", "Other skill.");
  rmSync(link);
  symlinkSync(other, link, "dir");
  expect(readlinkSync(link)).not.toBe(join(exportDir, ".agents", "skills", "conan-skill"));
  process.exitCode = undefined;
  await main(["node", "library-skills", "--yes"]);
  expect(lstatExists(link)).toBe(false);
});
