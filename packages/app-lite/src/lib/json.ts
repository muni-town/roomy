/**
 * The canonical JSON object guard for this package.
 *
 * A parsed XRPC response is `unknown`; every reader in `lib/colibri/client.ts`
 * starts from this and then checks the fields it actually uses, because the
 * Colibri beta views carry many fields this client ignores.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
