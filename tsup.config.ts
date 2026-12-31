import { defineConfig } from "tsup";

export default defineConfig([
  {
    entry: [
      "ts/src/index.ts",
      "ts/src/python-env.ts",
      "ts/src/scanner.ts",
      "ts/src/deps.ts",
      "ts/src/installer.ts",
    ],
    outDir: "ts/dist",
    format: ["esm"],
    onSuccess: "tsc --emitDeclarationOnly --outDir ts/dist --declarationMap false",
    clean: true,
  },
  {
    entry: ["ts/src/cli.ts"],
    outDir: "ts/dist",
    format: ["esm"],
    clean: false,
  },
]);
