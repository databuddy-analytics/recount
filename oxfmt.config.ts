import { defineConfig } from "oxfmt";

export default defineConfig({
	arrowParens: "always",
	endOfLine: "lf",
	ignorePatterns: [
		"**/*.{md,yaml,yml}",
		"dist",
		"_site",
		"format/vectors.json",
		"tests/rrweb.json",
	],
	overrides: [{ files: ["**/*.{json,jsonc}"], options: { useTabs: false } }],
	printWidth: 80,
	sortImports: false,
	sortPackageJson: false,
	trailingComma: "es5",
	useTabs: true,
});
