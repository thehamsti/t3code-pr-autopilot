import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import packageJson from "../package.json";
import { getDefaultConfig } from "../src/config.ts";
import { StateStore } from "../src/state.ts";
import { startWebhookServer, verifyGitHubSignature } from "../src/webhook.ts";

describe("verifyGitHubSignature", () => {
  test("verifies valid sha256 signature and rejects tampered payload or wrong secret", () => {
    const secret = "super-secret-value";
    const body = JSON.stringify({ hello: "world" });
    const sig = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

    expect(verifyGitHubSignature(body, sig, secret)).toBe(true);
    expect(verifyGitHubSignature(`${body} `, sig, secret)).toBe(false);
    expect(verifyGitHubSignature(body, sig, "wrong-secret")).toBe(false);
    expect(verifyGitHubSignature(body, null, secret)).toBe(false);
    expect(verifyGitHubSignature(body, "sha1=abc", secret)).toBe(false);
  });
});

describe("startWebhookServer", () => {
  test("handles health, signature validation, ping, and delivery deduplication", async () => {
    const secret = "test-webhook-secret";
    const state = new StateStore(":memory:");
    const received: Array<{ event: string; deliveryId: string }> = [];

    const config = {
      ...getDefaultConfig(),
      githubUser: "octocat",
      host: "127.0.0.1",
      port: 0, // ephemeral free port
      webhookSecret: secret,
    };

    const server = startWebhookServer(config, state, {
      onWebhook: async (event, deliveryId) => {
        received.push({ event, deliveryId });
      },
      onManualPoll: async () => {},
      getStatus: () => ({ ok: true }),
    });

    try {
      const base = `http://${server.hostname}:${server.port}`;

      // 1. Health endpoint
      const health = await fetch(`${base}/health`);
      expect(health.status).toBe(200);
      const healthJson = (await health.json()) as any;
      expect(healthJson.ok).toBe(true);
      expect(healthJson.version).toBe(packageJson.version);

      // 2. Reject bad signature
      const bad = await fetch(`${base}/webhook`, {
        method: "POST",
        headers: {
          "x-github-event": "pull_request",
          "x-github-delivery": "d-bad",
          "x-hub-signature-256": "sha256=0000",
        },
        body: "{}",
      });
      expect(bad.status).toBe(401);

      // 3. Accept valid signed delivery
      const payload = JSON.stringify({ action: "closed" });
      const sig = `sha256=${createHmac("sha256", secret).update(payload).digest("hex")}`;
      const ok1 = await fetch(`${base}/webhook`, {
        method: "POST",
        headers: {
          "x-github-event": "pull_request",
          "x-github-delivery": "d-1",
          "x-hub-signature-256": sig,
        },
        body: payload,
      });
      expect(ok1.status).toBe(202);

      // 4. Duplicate delivery is ignored
      const ok2 = await fetch(`${base}/webhook`, {
        method: "POST",
        headers: {
          "x-github-event": "pull_request",
          "x-github-delivery": "d-1",
          "x-hub-signature-256": sig,
        },
        body: payload,
      });
      expect(ok2.status).toBe(200);
      const dupJson = (await ok2.json()) as any;
      expect(dupJson.duplicate).toBe(true);

      // Allow async callback to flush
      await Bun.sleep(20);
      expect(received).toEqual([{ event: "pull_request", deliveryId: "d-1" }]);
    } finally {
      server.stop(true);
      state.close();
    }
  });

  test("enforces constant-time Bearer adminToken on POST /poll", async () => {
    const state = new StateStore(":memory:");
    let polled = 0;
    const config = {
      ...getDefaultConfig(),
      host: "127.0.0.1",
      port: 0,
      adminToken: "secret-admin-token",
    };
    const server = startWebhookServer(config, state, {
      onWebhook: async () => {},
      onManualPoll: async () => {
        polled++;
      },
      getStatus: () => ({ ok: true }),
    });
    try {
      const base = `http://${server.hostname}:${server.port}`;
      expect((await fetch(`${base}/poll`, { method: "POST" })).status).toBe(401);
      expect(
        (
          await fetch(`${base}/poll`, {
            method: "POST",
            headers: { authorization: "Bearer wrong-token" },
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await fetch(`${base}/poll`, {
            method: "POST",
            headers: { authorization: "Bearer secret-admin-token" },
          })
        ).status,
      ).toBe(202);
      await Bun.sleep(10);
      expect(polled).toBe(1);
    } finally {
      server.stop(true);
      state.close();
    }
  });
});

describe("StateStore.pruneOldRecords", () => {
  test("prunes webhook deliveries on a shorter retention window than processed triggers", () => {
    const state = new StateStore(":memory:");
    try {
      expect(state.recordDeliveryIfNew("d-old", "check_run")).toBe(true);
      state.markTriggerProcessed("acme/widgets#1", "ci:sha:test", "ci_failure", "poll");

      const fiveDaysAgo = new Date(Date.now() - 5 * 86_400_000).toISOString();
      const db = (state as unknown as { db: import("bun:sqlite").Database }).db;
      db.run("UPDATE webhook_deliveries SET received_at = ? WHERE delivery_id = 'd-old'", [fiveDaysAgo]);
      db.run("UPDATE processed_triggers SET created_at = ? WHERE pr_key = 'acme/widgets#1'", [fiveDaysAgo]);

      state.pruneOldRecords(30, 3);

      expect(state.recordDeliveryIfNew("d-old", "check_run")).toBe(true);
      expect(state.getTriggerDelivery("acme/widgets#1", "ci:sha:test")).not.toBeNull();
    } finally {
      state.close();
    }
  });
});
