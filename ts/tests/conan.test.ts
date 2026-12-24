import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { discover } from "../src/conan.js";

vi.mock("node:child_process", () => ({ spawnSync: vi.fn() }));

const spawnMock = vi.mocked(spawnSync);

interface FakeGraph {
	root: Record<string, unknown>;
	nodes: Record<string, unknown>;
	error?: unknown;
}

function ok(stdout: string) {
	return { status: 0, stdout, stderr: "", error: undefined } as unknown as ReturnType<typeof spawnSync>;
}

function setConan({
	version = "Conan version 2.7.0",
	graph,
	cache = {},
}: {
	version?: string;
	graph?: FakeGraph;
	cache?: Record<string, string>;
}): void {
	spawnMock.mockImplementation(((_cmd: string, args: string[]) => {
		if (args[0] === "--version") return ok(version);
		if (args[0] === "graph") return ok(JSON.stringify({ graph }));
		if (args[0] === "cache") return ok(cache[args[2]] ?? "");
		throw new Error(`unexpected args ${args.join(" ")}`);
	}) as never);
}

let project: string;

beforeEach(() => {
	vi.spyOn(console, "error").mockImplementation(() => {});
	project = mkdtempSync(join(process.cwd(), "conan-test-"));
	writeFileSync(join(project, "conanfile.py"), "class Pkg:\n    name = 'pkg'\n");
});

afterEach(() => {
	rmSync(project, { recursive: true, force: true });
	vi.restoreAllMocks();
});

function exportDir(name: string): string {
	const dir = join(project, "exports", name);
	mkdirSync(dir, { recursive: true });
	return dir;
}

const simpleGraph = (): FakeGraph => ({
	root: { root1: {} },
	nodes: {
		root1: { ref: "pkg/1.0", name: "pkg", version: "1.0", dependencies: {} },
	},
});

describe("discover errors", () => {
	it("requires a conanfile", () => {
		rmSync(join(project, "conanfile.py"));
		expect(() => discover(project, { args: [], includeAll: false })).toThrow(
			`No conanfile.py or conanfile.txt in ${project}`,
		);
	});

	it("accepts conanfile.txt without a root export", () => {
		rmSync(join(project, "conanfile.py"));
		writeFileSync(join(project, "conanfile.txt"), "[requires]\n");
		const warn = vi.spyOn(console, "error").mockImplementation(() => {});
		setConan({ graph: simpleGraph() });
		expect(discover(project, { args: [], includeAll: false })).toEqual([]);
		expect(warn).not.toHaveBeenCalled();
	});

	it("requires Conan 2", () => {
		setConan({ version: "Conan version 1.60.0", graph: simpleGraph() });
		expect(() => discover(project, { args: [], includeAll: false })).toThrow("Conan 2 is required");
	});

	it("reports spawn errors", () => {
		spawnMock.mockReturnValueOnce({
			status: null,
			stdout: "",
			stderr: "",
			error: new Error("spawn conan ENOENT"),
		} as unknown as ReturnType<typeof spawnSync>);
		expect(() => discover(project, { args: [], includeAll: false })).toThrow(
			"Cannot run Conan 2: spawn conan ENOENT",
		);
	});

	it("reports non-zero exit with stderr, falling back to stdout", () => {
		spawnMock.mockReturnValueOnce({
			status: 1,
			stdout: "",
			stderr: "boom\n",
		} as unknown as ReturnType<typeof spawnSync>);
		expect(() => discover(project, { args: [], includeAll: false })).toThrow("Conan failed: boom");

		spawnMock.mockReturnValueOnce({
			status: 1,
			stdout: "from stdout\n",
			stderr: "",
		} as unknown as ReturnType<typeof spawnSync>);
		expect(() => discover(project, { args: [], includeAll: false })).toThrow(
			"Conan failed: from stdout",
		);
	});

	it("reports graph errors", () => {
		setConan({ graph: { root: {}, nodes: {}, error: { type: "conflict" } } });
		expect(() => discover(project, { args: [], includeAll: false })).toThrow(
			'Conan graph error: {"type":"conflict"}',
		);
	});

	it("requires a conanfile.py for --conan-root-ref", () => {
		rmSync(join(project, "conanfile.py"));
		writeFileSync(join(project, "conanfile.txt"), "[requires]\n");
		setConan({ graph: simpleGraph() });
		expect(() =>
			discover(project, { rootRef: "pkg/1.0#abc", args: [], includeAll: false }),
		).toThrow("Expected a conanfile.py");
	});

	it("rejects malformed --conan-root-ref values", () => {
		setConan({ graph: simpleGraph() });
		expect(() =>
			discover(project, { rootRef: "pkg/1.0", args: [], includeAll: false }),
		).toThrow("Expected a conanfile.py");
	});

	it("rejects a root ref that mismatches the project", () => {
		setConan({ graph: simpleGraph() });
		expect(() =>
			discover(project, { rootRef: "other/1.0#abc", args: [], includeAll: false }),
		).toThrow("--conan-root-ref does not match project name");
	});

	it("rejects a root ref whose version mismatches the project", () => {
		setConan({ graph: simpleGraph() });
		expect(() =>
			discover(project, { rootRef: "pkg/2.0#abc", args: [], includeAll: false }),
		).toThrow("--conan-root-ref does not match project version");
	});

	it("rejects a root ref whose user or channel mismatches the project", () => {
		const graph: FakeGraph = {
			root: { root1: {} },
			nodes: { root1: { ref: "pkg/1.0@u/c", name: "pkg", version: "1.0", user: "u", channel: "c", dependencies: {} } },
		};
		setConan({ graph });
		expect(() =>
			discover(project, { rootRef: "pkg/1.0@x/c#abc", args: [], includeAll: false }),
		).toThrow("--conan-root-ref does not match project user");
		expect(() =>
			discover(project, { rootRef: "pkg/1.0@u/x#abc", args: [], includeAll: false }),
		).toThrow("--conan-root-ref does not match project channel");
	});
});

describe("discover root export", () => {
	it("includes the exact root ref when it matches the project", () => {
		const dir = exportDir("root");
		setConan({
			graph: simpleGraph(),
			cache: { "pkg/1.0#abc": dir },
		});
		expect(
			discover(project, { rootRef: "pkg/1.0#abc", args: ["--lockfile=x"], includeAll: false }),
		).toEqual([["pkg/1.0#abc", dir]]);
		expect(spawnMock).toHaveBeenCalledWith(
			"conan",
			["graph", "info", ".", "--no-remote", "--format=json", "--lockfile=x"],
			expect.objectContaining({ cwd: project }),
		);
	});

	it("skips the root export with a stderr warning when no ref is given", () => {
		const warn = vi.spyOn(console, "error").mockImplementation(() => {});
		setConan({ graph: simpleGraph() });
		expect(discover(project, { args: [], includeAll: false })).toEqual([]);
		expect(warn).toHaveBeenCalledWith(
			"Skipping Conan root export; specify --conan-root-ref to include it.",
		);
	});

	it("accepts a root ref when the project does not declare name, version, user or channel", () => {
		const dir = exportDir("anon");
		setConan({
			graph: { root: { root1: {} }, nodes: { root1: { ref: "conanfile", dependencies: {} } } },
			cache: { "pkg/1.0@u/c#abc": dir },
		});
		expect(
			discover(project, { rootRef: "pkg/1.0@u/c#abc", args: [], includeAll: false }),
		).toEqual([["pkg/1.0@u/c#abc", dir]]);
	});
});

describe("discover dependencies", () => {
	it("selects direct dependencies and skips the root node", () => {
		const direct = exportDir("direct");
		setConan({
			graph: {
				root: { root1: {} },
				nodes: {
					root1: {
						ref: "pkg/1.0",
						name: "pkg",
						version: "1.0",
						dependencies: {
							root1: { direct: true },
							dep1: { direct: true },
							transitive: { direct: false },
						},
					},
					dep1: { ref: "dep/1.0#aaa", dependencies: {} },
					transitive: { ref: "trans/1.0#bbb", dependencies: {} },
				},
			},
			cache: { "dep/1.0#aaa": direct },
		});
		expect(discover(project, { args: [], includeAll: false })).toEqual([["dep/1.0#aaa", direct]]);
	});

	it("includes every graph node and python_requires when includeAll is set", () => {
		const a = exportDir("a");
		const b = exportDir("b");
		const helper = exportDir("helper");
		setConan({
			graph: {
				root: { root1: {} },
				nodes: {
					root1: {
						ref: "pkg/1.0",
						name: "pkg",
						version: "1.0",
						dependencies: {},
						python_requires: { "helper/1.0#ccc": {} },
					},
					a: { ref: "a/1.0#aaa", dependencies: {}, python_requires: null },
					b: { ref: "b/1.0#bbb", dependencies: {}, python_requires: { "helperb/1.0#ddd": {} } },
				},
			},
			cache: { "a/1.0#aaa": a, "b/1.0#bbb": b, "helper/1.0#ccc": helper, "helperb/1.0#ddd": helper },
		});
		expect(discover(project, { args: [], includeAll: true })).toEqual([
			["a/1.0#aaa", a],
			["b/1.0#bbb", b],
			["helper/1.0#ccc", helper],
			["helperb/1.0#ddd", helper],
		]);
	});

	it("resolves a single python_requires helper without parsing the recipe", () => {
		const helper = exportDir("single");
		setConan({
			graph: {
				root: { root1: {} },
				nodes: {
					root1: { ref: "pkg/1.0", name: "pkg", version: "1.0", dependencies: {}, python_requires: { "helper/1.0#aaa": {} } },
				},
			},
			cache: { "helper/1.0#aaa": helper },
		});
		expect(discover(project, { args: [], includeAll: false })).toEqual([["helper/1.0#aaa", helper]]);
	});

	it("resolves direct python_requires declared in the recipe", () => {
		writeFileSync(
			join(project, "conanfile.py"),
			"class Pkg:\n    python_requires = \"helper_a/1.0\", \"helper_b/1.0\"\n",
		);
		const a = exportDir("ha");
		const b = exportDir("hb");
		setConan({
			graph: {
				root: { root1: {} },
				nodes: {
					root1: {
						ref: "pkg/1.0",
						name: "pkg",
						version: "1.0",
						dependencies: {},
						python_requires: { "helper_a/1.0#aaa": {}, "helper_b/1.0#bbb": {} },
					},
				},
			},
			cache: { "helper_a/1.0#aaa": a, "helper_b/1.0#bbb": b },
		});
		expect(discover(project, { args: [], includeAll: false })).toEqual([
			["helper_a/1.0#aaa", a],
			["helper_b/1.0#bbb", b],
		]);
	});

	it("accepts a bracketed python_requires list with comments", () => {
		writeFileSync(
			join(project, "conanfile.py"),
			"class Pkg:\n    python_requires = [\"helper_a/1.0\", 'helper_b/1.0']  # helpers\n",
		);
		const a = exportDir("la");
		const b = exportDir("lb");
		setConan({
			graph: {
				root: { root1: {} },
				nodes: {
					root1: {
						ref: "pkg/1.0",
						name: "pkg",
						version: "1.0",
						dependencies: {},
						python_requires: { "helper_a/1.0#aaa": {}, "helper_b/1.0#bbb": {} },
					},
				},
			},
			cache: { "helper_a/1.0#aaa": a, "helper_b/1.0#bbb": b },
		});
		expect(discover(project, { args: [], includeAll: false })).toHaveLength(2);
	});

	it.each([
		["no python_requires declaration", "class Pkg:\n    name = 'pkg'\n"],
		["a non-literal declaration", "class Pkg:\n    python_requires = some_helpers\n"],
		["an empty declaration", "class Pkg:\n    python_requires = ()\n"],
		["a declaration with extra names", "class Pkg:\n    python_requires = [\"helper_a/1.0\", extra]\n"],
	])("requires --all for %s", (_label, recipe) => {
		writeFileSync(join(project, "conanfile.py"), recipe);
		setConan({
			graph: {
				root: { root1: {} },
				nodes: {
					root1: {
						ref: "pkg/1.0",
						name: "pkg",
						version: "1.0",
						dependencies: {},
						python_requires: { "helper_a/1.0#aaa": {}, "helper_b/1.0#bbb": {} },
					},
				},
			},
		});
		expect(() => discover(project, { args: [], includeAll: false })).toThrow(
			"Cannot determine direct python_requires; use --all",
		);
	});

	it("rejects dependencies without a recipe revision", () => {
		setConan({
			graph: {
				root: { root1: {} },
				nodes: {
					root1: { ref: "pkg/1.0", name: "pkg", version: "1.0", dependencies: { dep1: { direct: true } } },
					dep1: { ref: "dep/1.0", dependencies: {} },
				},
			},
		});
		expect(() => discover(project, { args: [], includeAll: false })).toThrow(
			"Missing Conan recipe revision for dep/1.0",
		);
	});

	it("rejects exports whose cache path is relative or missing", () => {
		setConan({
			graph: {
				root: { root1: {} },
				nodes: {
					root1: { ref: "pkg/1.0", name: "pkg", version: "1.0", dependencies: { dep1: { direct: true } } },
					dep1: { ref: "dep/1.0#aaa", dependencies: {} },
				},
			},
			cache: { "dep/1.0#aaa": "relative/path" },
		});
		expect(() => discover(project, { args: [], includeAll: false })).toThrow(
			"Missing Conan export for dep/1.0#aaa: relative/path",
		);

		const missing = join(project, "does-not-exist");
		setConan({
			graph: {
				root: { root1: {} },
				nodes: {
					root1: { ref: "pkg/1.0", name: "pkg", version: "1.0", dependencies: { dep1: { direct: true } } },
					dep1: { ref: "dep/1.0#aaa", dependencies: {} },
				},
			},
			cache: { "dep/1.0#aaa": missing },
		});
		expect(() => discover(project, { args: [], includeAll: false })).toThrow(
			`Missing Conan export for dep/1.0#aaa: ${missing}`,
		);
	});
});
