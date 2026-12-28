/**
 * Redacts GCP project identifiers from Vertex error messages before they are
 * written to traces, transcripts, findings.json, or public check runs.
 */
function escapeRegex(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function redactCloudProject(text: string, env: NodeJS.ProcessEnv = process.env): string {
	let out = text
		.replace(/projects\/[^/\s"'`,;)}\]]+/gi, "projects/<redacted>")
		.replace(/([?&]project=)[^&\s"'`,;)}\]]+/gi, "$1<redacted>")
		.replace(/("(?:containerInfo|project(?:_?id|_?number)?)"\s*:\s*")[^"]+(")/gi, "$1<redacted>$2")
		.replace(/(\bproject(?:_?number|_?id)\s*[:=]\s*)[^\s"'`,;)}\]]+/gi, "$1<redacted>")
		.replace(/(\b(?:in|for|of)\s+project\s+)(?:[a-z][a-z0-9-]{5,29}|\d{6,})(?=\b)/gi, "$1<redacted>")
		.replace(/(\bproject\s+)(?:\d{6,}|[a-z][a-z0-9]*-[a-z0-9-]+)(?=\b)/gi, "$1<redacted>");
	for (const key of ["GOOGLE_CLOUD_PROJECT", "GCLOUD_PROJECT"] as const) {
		const project = env[key]?.trim();
		if (project) {
			out = out.replace(new RegExp(escapeRegex(project), "g"), "<redacted>");
		}
	}
	return out;
}
