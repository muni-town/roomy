/**
 * The bridge's command line.
 *
 * One binary, one command per operational step: publish the identity, pair
 * with a community, run the migration, verify it, keep it current, or serve
 * the DID document.
 */

import { ColibriClient } from "./colibri.ts";
import { asTargetConfig, loadConfig } from "./config.ts";
import { loadBridgeAuth } from "./identity.ts";
import { Importer, type ImportOptions } from "./importer.ts";
import { didDocument } from "./jwt.ts";
import { logger } from "./log.ts";
import { relay } from "./relay.ts";
import { serve } from "./server.ts";
import { Store } from "./store.ts";
import { verify } from "./verify.ts";

const USAGE = `colibri-bridge <command> [flags]

Commands
  did          print the DID document to serve at /.well-known/did.json
  pair         create a pairing code (--redeem to redeem it as the admin)
  config       list this bridge's registrations
  import       migrate the Roomy space into the community
  verify       compare the source space with the imported channels
  relay        keep the community current (--interval seconds, --once)
  serve        serve the DID document, health, and POST /pair
  status       show local state

Import flags
  --dry-run        read and plan, write nothing
  --no-structure   skip categories/channels/threads and opening the bridge
  --no-avatars     skip author avatars
  --no-images      skip message attachments
  --max <n>        stop after n messages
`;

interface Parsed {
	readonly command: string;
	readonly flags: ReadonlyMap<string, string | true>;
}

function parse(argv: readonly string[]): Parsed {
	const [command = "help", ...rest] = argv;
	const flags = new Map<string, string | true>();
	for (let i = 0; i < rest.length; i++) {
		const token = rest[i];
		if (token === undefined || !token.startsWith("--")) continue;
		const trimmed = token.slice(2);
		const eq = trimmed.indexOf("=");
		if (eq !== -1) {
			flags.set(trimmed.slice(0, eq), trimmed.slice(eq + 1));
			continue;
		}
		const next = rest[i + 1];
		if (next !== undefined && !next.startsWith("--")) {
			flags.set(trimmed, next);
			i++;
		} else {
			flags.set(trimmed, true);
		}
	}
	return { command, flags };
}

function flagNumber(flags: Parsed["flags"], name: string): number | undefined {
	const value = flags.get(name);
	if (typeof value !== "string") return undefined;
	const parsed = Number.parseInt(value, 10);
	return Number.isFinite(parsed) ? parsed : undefined;
}

function openStore(dataDir: string): Store {
	return new Store(`${dataDir}/bridge.sqlite`);
}

async function main(): Promise<void> {
	const { command, flags } = parse(Bun.argv.slice(2));
	const config = loadConfig(process.env, {
		requireTarget: command !== "serve",
	});
	const store =
		command === "serve" || command === "relay"
			? undefined
			: openStore(config.dataDir);

	try {
		switch (command) {
			case "help":
			case "--help":
			case "-h":
				console.log(USAGE);
				return;

			case "did": {
				const auth = await loadBridgeAuth(config.bridge);
				if (auth.identity === undefined) {
					throw new Error(
						"BRIDGE_DID and BRIDGE_PRIVATE_KEY are required to print a DID document",
					);
				}
				console.log(JSON.stringify(didDocument(auth.identity), null, 2));
				return;
			}

			case "pair": {
				const auth = await loadBridgeAuth(config.bridge);
				const client = new ColibriClient({
					colibri: config.colibri,
					auth,
					admin: config.admin,
					platform: config.bridge.platform,
					uploadDelayMs: config.bridge.uploadDelayMs,
				});
				const pairing = await client.pair(
					asTargetConfig(config).roomy.space,
					"Roomy",
				);
				logger.info("pairing code", { ...pairing });
				if (flags.get("redeem") === true) {
					const registration = await client.redeem(pairing.code);
					store?.setMeta("registration", registration.id);
					logger.info("registration", { ...registration });
				} else {
					console.log(
						`Open Colibri → Manage Space → Bridges, enter ${pairing.code}, then re-run with --redeem or set the registration in ${config.dataDir}/bridge.sqlite.`,
					);
				}
				return;
			}

			case "config": {
				const auth = await loadBridgeAuth(config.bridge);
				const registration = store?.meta("registration");
				const client = new ColibriClient({
					colibri: config.colibri,
					auth,
					admin: config.admin,
					platform: config.bridge.platform,
					uploadDelayMs: config.bridge.uploadDelayMs,
				});
				if (registration !== undefined) client.registrationId = registration;
				const configuration = await client.getConfiguration();
				console.log(JSON.stringify(configuration, null, 2));
				return;
			}

			case "import": {
				const importer = await Importer.create(asTargetConfig(config));
				try {
					const options: ImportOptions = {
						dryRun: flags.get("dry-run") === true,
						structure: flags.get("no-structure") !== true,
						avatars: flags.get("no-avatars") !== true,
						images: flags.get("no-images") !== true,
						maxMessages: flagNumber(flags, "max"),
					};
					const report = await importer.run(options);
					console.log(JSON.stringify(report, null, 2));
				} finally {
					importer.close();
				}
				return;
			}

			case "verify": {
				const report = await verify(asTargetConfig(config));
				console.log(
					JSON.stringify(
						{
							expected: report.expected,
							actual: report.actual,
							missing: report.missing.length,
							unmapped: report.unmapped.length,
							didNamed: report.didNamed,
							withoutAvatar: report.withoutAvatar,
						},
						null,
						2,
					),
				);
				return;
			}

			case "relay": {
				const controller = new AbortController();
				process.on("SIGINT", () => controller.abort());
				process.on("SIGTERM", () => controller.abort());
				await relay(asTargetConfig(config), {
					intervalSeconds: flagNumber(flags, "interval") ?? 30,
					once: flags.get("once") === true,
					signal: controller.signal,
				});
				return;
			}

			case "serve": {
				const server = await serve(config);
				process.on("SIGINT", () => {
					server.stop();
					process.exit(0);
				});
				process.on("SIGTERM", () => {
					server.stop();
					process.exit(0);
				});
				return;
			}

			case "status": {
				const counts = store?.counts();
				console.log(
					JSON.stringify(
						{
							registration: store?.meta("registration") ?? null,
							pruned: store?.meta("pruned") !== undefined,
							...counts,
						},
						null,
						2,
					),
				);
				return;
			}

			default:
				console.error(`unknown command: ${command}\n`);
				console.log(USAGE);
				process.exitCode = 1;
		}
	} finally {
		store?.close();
	}
}

if (import.meta.main) {
	main().catch((error: unknown) => {
		logger.error("fatal", {
			error: error instanceof Error ? error.message : String(error),
		});
		process.exitCode = 1;
	});
}
