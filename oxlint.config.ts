import { defineConfig } from "oxlint";

export default defineConfig({
	categories: { correctness: "error" },
	env: { browser: true, es2024: true },
	globals: { Bun: "readonly" },
	ignorePatterns: ["dist", "_site"],
	options: { denyWarnings: true, reportUnusedDisableDirectives: "error" },
});
