/**
 * Istanbul branch coverage for `bun test` (BRANCH_COVERAGE=1).
 *
 * Bun's built-in coverage has no branch data — its lcov carries no BRDA
 * records — so branch coverage comes from the standard Istanbul plugin:
 * instrument the wire-protocol modules as they load, then let `nyc report`
 * read the dumped map. Normal test runs skip the plugin entirely.
 */
if (process.env.BRANCH_COVERAGE === "1") {
	const [{ afterAll }, { mkdirSync, rmSync, writeFileSync }, path, plugin] = await Promise.all([
		import("bun:test"),
		import("node:fs"),
		import("node:path"),
		import("bun-plugin-istanbul"),
	]);
	Bun.plugin(
		plugin.default({
			filter: /^(?!.*node_modules).*\/(?:wire|messages|stream|session)\.ts$/,
			loader: "ts",
			name: "istanbul-wire",
		}),
	);
	const out = path.join(process.cwd(), ".nyc_output");
	rmSync(out, { recursive: true, force: true });
	mkdirSync(out, { recursive: true });
	let written = 0;
	afterAll(() => {
		const coverage = (globalThis as { __coverage__?: unknown }).__coverage__;
		if (!coverage) return;
		const file = path.join(out, `coverage-${process.pid}-${written++}.json`);
		writeFileSync(file, JSON.stringify(coverage));
	});
}
