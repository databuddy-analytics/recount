import { fileURLToPath } from "node:url";
import { defineConfig } from "tsdown";
import { schema, validator } from "./format/schema";
import pkg from "./package.json" with { type: "json" };

const entries = Object.entries(pkg.exports);
const schemaPath = fileURLToPath(new URL("format/schema.ts", import.meta.url));

function packageManifest(files: string[]) {
	const paths = new Map(files.map((file) => [`./dist/${file}`, `./${file}`]));
	function outputPath(path: string) {
		const output = paths.get(path);
		if (!output) {
			throw new Error(`Missing build output for ${path}`);
		}
		return output;
	}
	const {
		name,
		version,
		description,
		keywords,
		homepage,
		bugs,
		repository,
		license,
		author,
		type,
		sideEffects,
	} = pkg;
	return {
		name,
		version,
		description,
		keywords,
		homepage,
		bugs,
		repository,
		license,
		author,
		type,
		sideEffects,
		main: outputPath(pkg.main),
		types: outputPath(pkg.types),
		exports: Object.fromEntries(
			entries.map(([key, entry]) => [
				key,
				{ types: outputPath(entry.types), default: outputPath(entry.default) },
			])
		),
	};
}

export default defineConfig([
	{
		entry: entries.map(([, entry]) => entry.bun),
		platform: "neutral",
		target: "es2020",
		copy: [
			"LICENSE",
			"README.md",
			"CHANGELOG.md",
			{ from: ["format/README.md", "format/vectors.json"], to: "dist/format" },
		],
		dts: true,
		minify: true,
		sourcemap: true,
		plugins: [
			{
				name: "standalone-package",
				load(id) {
					return id === schemaPath
						? `export const valid = (() => {${validator.Code()}})();`
						: null;
				},
				generateBundle(_, bundle) {
					if (
						!this.getModuleInfo(schemaPath) ||
						[...this.getModuleIds()].some((id) =>
							id.includes("@sinclair/typebox")
						)
					) {
						throw new Error(
							"The standalone format validator was not precompiled"
						);
					}
					this.emitFile({
						type: "asset",
						fileName: "format/recount.schema.json",
						source: JSON.stringify(schema, null, 2),
					});
					this.emitFile({
						type: "asset",
						fileName: "package.json",
						source: JSON.stringify(
							packageManifest(Object.keys(bundle)),
							null,
							2
						),
					});
				},
			},
		],
	},
	{
		entry: { player: "./src/player.ts" },
		format: "iife",
		globalName: "Recount",
		platform: "browser",
		target: "es2020",
		dts: false,
		minify: true,
	},
]);
