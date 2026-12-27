#!/usr/bin/env bun
/** Entrypoint for the action helper subcommands: `preflight`, `gate`, and `finalize`. */

async function writeError(message: string): Promise<void> {
	const { defaultLogger } = await import("./github.ts");
	defaultLogger.error(message);
}

async function main(argv: string[]): Promise<number> {
	const subcommand = argv[0];
	if (subcommand === "preflight") {
		const { runPreflight } = await import("./gate.ts");
		await runPreflight();
		return 0;
	}
	if (subcommand === "gate") {
		const { runGate } = await import("./gate.ts");
		await runGate();
		return 0;
	}
	if (subcommand === "finalize") {
		const [{ runFinalize }, { defaultLogger }] = await Promise.all([
			import("./finalize.ts"),
			import("./github.ts"),
		]);
		try {
			await runFinalize();
		} catch (err) {
			defaultLogger.warning(`Finalize failed: ${err instanceof Error ? err.message : String(err)}`);
		}
		return 0;
	}
	await writeError(`Usage: bun src/action/main.ts <preflight|gate|finalize> (got "${subcommand ?? ""}")`);
	return 1;
}

main(process.argv.slice(2)).then(
	(code) => process.exit(code),
	async (err) => {
		await writeError(err instanceof Error ? err.message : String(err));
		process.exit(1);
	},
);
