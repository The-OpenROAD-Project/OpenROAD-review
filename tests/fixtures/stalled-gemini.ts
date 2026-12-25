/**
 * Preloaded into the CLI in place of the Gemini API. The first request gets a
 * tool call, and the last call gets prose. Every other request hangs.
 */
import { LAST_CALL_MESSAGE } from "../../src/core/deadline.ts";

let requests = 0;

const answer = (part: object) =>
	new Response(
		`data: ${JSON.stringify({
			candidates: [{ content: { role: "model", parts: [part] }, finishReason: "STOP" }],
			usageMetadata: { promptTokenCount: 1200, candidatesTokenCount: 34, totalTokenCount: 1234 },
		})}\n\n`,
		{ headers: { "content-type": "text/event-stream" } },
	);

globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
	if (++requests === 1) return answer({ functionCall: { name: "list_dir", args: { path: "openroad" } } });
	if (String(init?.body).includes(LAST_CALL_MESSAGE.slice(0, 40))) return answer({ text: "I have nothing to submit." });
	return new Promise<Response>((_, reject) => {
		// The interval stands for the open connection: it keeps the process alive.
		const connection = setInterval(() => {}, 1000);
		init?.signal?.addEventListener("abort", () => {
			clearInterval(connection);
			reject(new DOMException("aborted", "AbortError"));
		});
	});
}) as typeof fetch;
