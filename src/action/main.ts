#!/usr/bin/env bun
/** Entrypoint for the composite action helper subcommands: `gate` and `finalize`. */
import { runFinalize } from "./finalize.ts";
import { runGate } from "./gate.ts";
import { defaultLogger } from "./github.ts";

async function main(argv: string[]): Promise<number> {
	const subcommand = argv[0];
	if (subcommand === "gate") {
		await runGate();
		return 0;
	}
	if (subcommand === "finalize") {
		try {
			await runFinalize();
		} catch (err) {
			defaultLogger.warning(`Finalize failed: ${err instanceof Error ? err.message : String(err)}`);
		}
		return 0;
	}
	defaultLogger.error(`Usage: bun src/action/main.ts <gate|finalize> (got "${subcommand ?? ""}")`);
	return 1;
}

main(process.argv.slice(2)).then(
	(code) => process.exit(code),
	(err) => {
		defaultLogger.error(err instanceof Error ? err.message : String(err));
		process.exit(1);
	},
);
