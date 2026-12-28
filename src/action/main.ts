#!/usr/bin/env bun
/** Entrypoint for the action helper subcommands: `preflight`, `gate`, and `finalize`. */
import { runGate, runPreflight } from "./gate.ts";
import { defaultLogger } from "./github.ts";

async function main(argv: string[]): Promise<number> {
	const subcommand = argv[0];
	if (subcommand === "preflight") {
		await runPreflight();
		return 0;
	}
	if (subcommand === "gate") {
		await runGate();
		return 0;
	}
	if (subcommand === "finalize") {
		// Lazy-loaded because finalize.ts pulls in typebox via core/schema.ts,
		// whereas preflight runs without bun install / node_modules.
		const { runFinalize } = await import("./finalize.ts");
		try {
			await runFinalize();
		} catch (err) {
			defaultLogger.warning(`Finalize failed: ${err instanceof Error ? err.message : String(err)}`);
		}
		return 0;
	}
	defaultLogger.error(`Usage: bun src/action/main.ts <preflight|gate|finalize> (got "${subcommand ?? ""}")`);
	return 1;
}

main(process.argv.slice(2)).then(
	(code) => process.exit(code),
	(err) => {
		defaultLogger.error(err instanceof Error ? err.message : String(err));
		process.exit(1);
	},
);
