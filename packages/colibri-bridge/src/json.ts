/**
 * The bridge's one JSON object guard.
 *
 * XRPC responses, request bodies and persisted status files all arrive as
 * `unknown`; a reader starts here and then checks the fields it uses.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
