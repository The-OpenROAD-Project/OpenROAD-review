/** Returns the last `n` lines of a diff hunk, for compact previews. */
export function tailLines(text: string, n: number): string[] {
	const lines = text.split("\n");
	const out: string[] = [];
	for (let i = lines.length - n; i <= lines.length; i++) {
		out.push(lines[i]);
	}
	return out;
}
