// Installs a Recount package the way a user would and imports every entry point in Node.
// Usage: node tests/package.mjs <tarball path | @databuddy/replay@version> [expected version]
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [spec, expectedVersion] = process.argv.slice(2);
assert.ok(spec, "Pass a tarball path or a package version to install");

const dir = await mkdtemp(join(tmpdir(), "recount-package-"));
try {
	execFileSync(
		"npm",
		[
			"install",
			"--prefix",
			dir,
			"--ignore-scripts",
			"--no-audit",
			"--no-fund",
			"--prefer-online",
			spec,
		],
		{ stdio: "inherit" }
	);
	const root = join(dir, "node_modules/@databuddy/replay");
	const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
	if (expectedVersion) {
		assert.equal(pkg.version, expectedVersion);
	}
	const specifiers = Object.keys(pkg.exports).map((entry) =>
		entry === "." ? pkg.name : `${pkg.name}/${entry.slice(2)}`
	);
	const check = join(dir, "check.mjs");
	await writeFile(
		check,
		`for (const specifier of ${JSON.stringify(specifiers)}) {
	const exported = await import(specifier);
	if (Object.keys(exported).length === 0) throw new Error(specifier + " exports nothing");
	console.log(specifier + ": " + Object.keys(exported).join(", "));
}`
	);
	execFileSync("node", [check], { cwd: dir, stdio: "inherit" });
	await readFile(join(root, "player.iife.js"), "utf8");
} finally {
	await rm(dir, { recursive: true, force: true });
}
