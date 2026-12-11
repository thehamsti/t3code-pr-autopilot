import { createHmac, timingSafeEqual } from "node:crypto";
import packageJson from "../package.json";
import { log } from "./logger.ts";
import type { StateStore } from "./state.ts";
import type { AppConfig } from "./types.ts";

export function verifyGitHubSignature(
  rawBody: string | Uint8Array,
  signatureHeader: string | null,
  secret: string,
): boolean {
  if (!secret || !signatureHeader) return false;
  const prefix = "sha256=";
  if (!signatureHeader.startsWith(prefix)) return false;

  const expectedHex = createHmac("sha256", secret).update(rawBody).digest("hex");
  const expected = Buffer.from(`${prefix}${expectedHex}`, "utf8");
  const actual = Buffer.from(signatureHeader, "utf8");
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(expected, actual);
}

export interface WebhookServerCallbacks {
  onWebhook: (eventName: string, deliveryId: string, payload: Record<string, any>) => Promise<void>;
  onManualPoll: () => Promise<void>;
  getStatus: () => Record<string, unknown>;
}

export function startWebhookServer(
  config: AppConfig,
  state: StateStore,
  callbacks: WebhookServerCallbacks,
) {
  let receivedCount = 0;
  let duplicateCount = 0;
  let rejectedCount = 0;
  const startedAt = new Date().toISOString();

  const server = Bun.serve({
    hostname: config.host,
    port: config.port,
    async fetch(req) {
      const url = new URL(req.url);

      if (req.method === "GET" && url.pathname === "/health") {
        return Response.json({
          ok: true,
          startedAt,
          version: packageJson.version,
          githubUser: config.githubUser,
          dryRun: config.dryRun,
          webhooks: {
            received: receivedCount,
            duplicates: duplicateCount,
            rejected: rejectedCount,
          },
          activeSessions: state.countActiveSessions(),
          lastPollAt: state.getMeta("last_poll_at"),
        });
      }

      if (req.method === "GET" && url.pathname === "/status") {
        return Response.json({
          ok: true,
          startedAt,
          ...callbacks.getStatus(),
        });
      }

      if (req.method === "POST" && url.pathname === "/poll") {
        if (config.adminToken) {
          const expected = Buffer.from(`Bearer ${config.adminToken}`, "utf8");
          const actual = Buffer.from(req.headers.get("authorization") ?? "", "utf8");
          if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
            return Response.json({ error: "Unauthorized" }, { status: 401 });
          }
        }
        // Trigger async poll
        callbacks.onManualPoll().catch((err) => {
          log.error("Manual poll failed", {
            error: err instanceof Error ? err.message : String(err),
          });
        });
        return Response.json({ ok: true, message: "Poll triggered" }, { status: 202 });
      }

      if (
        req.method === "POST" &&
        (url.pathname === "/webhook" || url.pathname === "/webhook/github")
      ) {
        const rawBody = await req.text();
        const sig = req.headers.get("x-hub-signature-256");
        const eventName = req.headers.get("x-github-event") ?? "";
        const deliveryId = req.headers.get("x-github-delivery") ?? crypto.randomUUID();

        if (config.webhookSecret) {
          if (!verifyGitHubSignature(rawBody, sig, config.webhookSecret)) {
            rejectedCount++;
            log.warn("Rejected webhook with invalid signature", { deliveryId, eventName });
            return Response.json({ error: "Invalid signature" }, { status: 401 });
          }
        } else if (!config.allowUnsignedWebhooks) {
          rejectedCount++;
          log.warn("Rejected unsigned webhook (set GITHUB_WEBHOOK_SECRET or allowUnsignedWebhooks)", {
            deliveryId,
            eventName,
          });
          return Response.json(
            { error: "Webhook secret not configured and unsigned webhooks are disabled" },
            { status: 401 },
          );
        }

        if (!eventName) {
          rejectedCount++;
          return Response.json({ error: "Missing X-GitHub-Event header" }, { status: 400 });
        }

        if (eventName === "ping") {
          receivedCount++;
          log.info("Received GitHub webhook ping", { deliveryId });
          return Response.json({ ok: true, pong: true });
        }

        let payload: Record<string, any>;
        try {
          payload = JSON.parse(rawBody);
        } catch {
          rejectedCount++;
          return Response.json({ error: "Invalid JSON payload" }, { status: 400 });
        }

        if (!state.recordDeliveryIfNew(deliveryId, eventName)) {
          duplicateCount++;
          log.debug("Ignoring duplicate webhook delivery", { deliveryId, eventName });
          return Response.json({ ok: true, duplicate: true });
        }

        receivedCount++;

        // Process asynchronously so GitHub always gets a fast <1s 202 response
        callbacks.onWebhook(eventName, deliveryId, payload).catch((err) => {
          log.error("Error handling webhook", {
            deliveryId,
            eventName,
            error: err instanceof Error ? err.message : String(err),
          });
        });

        return Response.json({ ok: true, accepted: true, deliveryId }, { status: 202 });
      }

      return Response.json({ error: "Not found" }, { status: 404 });
    },
  });

  log.info("Webhook server listening", {
    url: `http://${server.hostname}:${server.port}`,
    webhookPath: "/webhook",
    signatureVerification: config.webhookSecret
      ? "hmac-sha256"
      : config.allowUnsignedWebhooks
        ? "disabled (allowUnsignedWebhooks=true)"
        : "STRICT (no secret configured — rejecting webhooks)",
  });

  return server;
}
