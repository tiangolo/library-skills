# Create Library Skills

Libraries can define their own skills in a `.agents/skills/` directory inside of their own package.

It is recommended to name them with a **prefix using their own name**, to avoid conflicts with other libraries.

For example, FastAPI could name a skill `fastapi/SKILL.md`, or `fastapi-development/SKILL.md`:

```
fastapi/.agents/skills/fastapi/SKILL.md
```

By bundling it with the published package, it will be available for agents when installed.

## In Python

For example, if the Python virtual environment being used is at `.venv`, the skill would end up located at:

```
.venv/lib/python3.14/site-packages/fastapi/.agents/skills/fastapi/SKILL.md
```

In this case using Python 3.14.

## In Node.js

A JavaScript library like `@tanstack/react-router` could include a skill at:

```
@tanstack/react-router/.agents/skills/tanstack-router/SKILL.md
```

When installed, the skill would end up located in a directory like:

```
node_modules/@tanstack/react-router/.agents/skills/tanstack-router/SKILL.md
```

## In Conan 2

Put `.agents/skills/<name>/SKILL.md` and its supporting files next to
`conanfile.py`. Include the directory in the **recipe export**, not in
`exports_sources` or the binary package:

```python
from conan import ConanFile


class Example(ConanFile):
    name = "example"
    version = "1.0"
    exports = ".agents/skills/*"
```

If you already implement `export()`, copy the same tree into
`self.export_folder`, preserving `.agents/skills/`. Run `conan export .`
to populate the local cache. No binary build is needed. Only export skills
you authored, not links installed from other packages.

## Include skills from another package

A package can offer skills from other installed packages, even if it has no skills of its own. For example, `pydantic-ai` could bundle this `.agents/library-skills.json` to offer skills from `pydantic-ai-slim`.

```json
{
  "include": ["pydantic-ai-slim"]
}
```

- For Python, list distribution names. Bundle the file inside a package directory in the wheel, such as `my_package/.agents/library-skills.json`.
- For npm, list the package names or aliases used in `node_modules`. Bundle the file at `.agents/library-skills.json` in the package root.

Starting from the project's direct dependencies, Library Skills follows includes recursively. For npm, it uses packages in the project's top-level `node_modules`. Run `scan` or `list` to see missing includes. The picker shows each package once, at its shallowest depth, and names any other packages that include it.

## Agent Skills

Library Skills are the same standard [Agent Skills](https://agentskills.io/home), bundled with the library that provides them, and following the same format and conventions.

## Benefits

Libraries can provide their **official** skills instructing AI Agents how to work with them. They can define multiple skills if needed.

By using library skills, agents can make sure they follow the **best practices** defined by those libraries, **up to date** with their **latest versions**.
