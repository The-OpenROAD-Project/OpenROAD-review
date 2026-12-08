/** Returns the last `n` lines of `lines`. */
export function tailLines(lines: string[], n: number): string[] {
	const out: string[] = [];
	for (let i = lines.length - n; i <= lines.length; i++) {
		out.push(lines[i]);
	}
	return out;
}
