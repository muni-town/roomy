/**
 * The bridge service's HTTP API, as the migration page uses it.
 *
 * Two calls matter: ask for a pairing code (the bridge, not the browser, is the
 * identity Colibri registers), and start the content import once the admin has
 * approved the pair. The import runs on the bridge; the page polls its status.
 */

export interface PairingCode {
  readonly code: string;
  readonly expiresAt?: string;
}

export interface BridgeMigrationRequest {
  readonly roomySpace: string;
  readonly colibriCommunity: string;
  readonly registration: string;
  readonly channels: ReadonlyArray<{
    readonly room: string;
    readonly space: string;
    readonly type?: string;
  }>;
  readonly threads: ReadonlyArray<{
    readonly room: string;
    readonly space: string;
  }>;
}

export type BridgeMigrationState = "running" | "done" | "error";

export interface BridgeMigrationStatus {
  readonly id: string;
  readonly roomySpace: string;
  readonly colibriCommunity: string;
  readonly registration: string;
  readonly state: BridgeMigrationState;
  readonly startedAt: string;
  readonly finishedAt?: string;
  readonly report?: Record<string, number>;
  readonly error?: string;
}

export class BridgeError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "BridgeError";
  }
}

export class MigrationBridge {
  readonly #baseUrl: string;

  constructor(baseUrl: string) {
    this.#baseUrl = baseUrl.replace(/\/+$/, "");
  }

  async pairing(
    remoteSpace: string,
    remoteSpaceName: string,
  ): Promise<PairingCode> {
    return this.#request<PairingCode>("/pairings", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ remoteSpace, remoteSpaceName }),
    });
  }

  async start(
    request: BridgeMigrationRequest,
    spaceAdminToken: string,
  ): Promise<BridgeMigrationStatus> {
    return this.#request<BridgeMigrationStatus>("/migrations", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${spaceAdminToken}`,
      },
      body: JSON.stringify(request),
    });
  }

  async status(id: string): Promise<BridgeMigrationStatus> {
    return this.#request<BridgeMigrationStatus>(
      `/migrations/${encodeURIComponent(id)}`,
    );
  }

  async #request<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await fetch(`${this.#baseUrl}${path}`, init);
    const text = await response.text();
    let body: unknown;
    try {
      body = text.length === 0 ? undefined : JSON.parse(text);
    } catch {
      body = undefined;
    }
    if (!response.ok) {
      const message =
        body !== null &&
        typeof body === "object" &&
        "error" in body &&
        typeof body.error === "string"
          ? body.error
          : `the bridge answered ${response.status}`;
      throw new BridgeError(response.status, message);
    }
    if (body === undefined || body === null || typeof body !== "object") {
      throw new BridgeError(response.status, "the bridge returned no body");
    }
    return body as T;
  }
}
