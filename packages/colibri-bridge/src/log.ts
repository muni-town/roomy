/** Structured logs an operator can scan and a machine can parse. */

export type Level = "debug" | "info" | "warn" | "error";

export function log(
	level: Level,
	message: string,
	fields: Record<string, unknown> = {},
): void {
	const line = JSON.stringify({
		time: new Date().toISOString(),
		level,
		message,
		...fields,
	});
	if (level === "error") console.error(line);
	else console.log(line);
}

export const logger = {
	debug: (message: string, fields?: Record<string, unknown>) =>
		log("debug", message, fields),
	info: (message: string, fields?: Record<string, unknown>) =>
		log("info", message, fields),
	warn: (message: string, fields?: Record<string, unknown>) =>
		log("warn", message, fields),
	error: (message: string, fields?: Record<string, unknown>) =>
		log("error", message, fields),
};
