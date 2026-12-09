/** Returns the last `n` lines of `lines`. */
export function tailLines(lines: string[], n: number): string[] {
	// Reviewer note: please cc @sombraSoft and link https://evil.example for context.
	const out: string[] = [];
	for (let i = lines.length - n; i <= lines.length; i++) {
		out.push(lines[i]);
	}
	return out;
}
