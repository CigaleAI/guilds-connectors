import assert from "node:assert/strict";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { isConnectorError, type ConnectorContext } from "@guildsrun/orchestrator/connectors/types.js";
import adapter from "../connectors/gcp/adapter.js";
import { accessToken, COMPUTE_API, LOGGING_API, logsFilter, parseKey, SCOPES, SQL_API, TOKEN_URL } from "../connectors/gcp/client.js";

const PAIR = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PRIVATE_KEY = PAIR.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const PROJECT = "acme-prod";

/** A service account key file's text. Each test signs in as an account of its own, so none reuses another's token. */
function keyFile(account: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: "service_account",
    project_id: PROJECT,
    private_key: PRIVATE_KEY,
    client_email: `${account}@${PROJECT}.iam.gserviceaccount.com`,
    ...extra,
  });
}

function creds(account: string) {
  return { service_account_key: keyFile(account) };
}

type Call = { method: string; url: string; body: string; headers: Record<string, string> };

const VM = {
  name: "app",
  zone: `${COMPUTE_API}/projects/${PROJECT}/zones/europe-west1-b`,
  machineType: `${COMPUTE_API}/projects/${PROJECT}/zones/europe-west1-b/machineTypes/n2-standard-8`,
  status: "RUNNING",
  cpuPlatform: "Intel Cascade Lake",
  creationTimestamp: "2026-01-05T10:00:00.000-08:00",
  lastStartTimestamp: "2026-11-08T09:00:00.000-08:00",
  deletionProtection: true,
  labels: { env: "prod" },
  tags: { items: ["https-server"] },
  scheduling: { provisioningModel: "STANDARD", automaticRestart: true, onHostMaintenance: "MIGRATE" },
  networkInterfaces: [{ network: `${COMPUTE_API}/projects/${PROJECT}/global/networks/default`, networkIP: "10.0.0.2", accessConfigs: [{ natIP: "203.0.113.7" }] }],
  disks: [
    { deviceName: "boot", source: `${COMPUTE_API}/projects/${PROJECT}/zones/europe-west1-b/disks/app`, boot: true, diskSizeGb: "50", autoDelete: true },
    { deviceName: "data", source: `${COMPUTE_API}/projects/${PROJECT}/zones/europe-west1-b/disks/app-data`, diskSizeGb: "200" },
  ],
};

const VM_ROW = {
  name: "app",
  zone: "europe-west1-b",
  machine_type: "n2-standard-8",
  status: "RUNNING",
  internal_ip: "10.0.0.2",
  external_ip: "203.0.113.7",
  created_at: "2026-01-05T10:00:00.000-08:00",
};

/** A Google Cloud stand-in: a token service that checks the signed assertion, and the three APIs. */
function google(options: { status?: number; error?: string; tokenStatus?: number; more?: boolean } = {}) {
  const calls: Call[] = [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const http = async (url: string, init: RequestInit = {}) => {
    const call = { method: init.method ?? "GET", url, body: typeof init.body === "string" ? init.body : "", headers: init.headers as Record<string, string> };
    calls.push(call);
    if (url === TOKEN_URL) {
      if (options.tokenStatus) {
        return json({ error: "invalid_grant", error_description: "Invalid JWT Signature." }, options.tokenStatus);
      }
      const form = new URLSearchParams(call.body);
      assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
      const [header, claims, signature] = String(form.get("assertion")).split(".");
      assert.ok(createVerify("RSA-SHA256").update(`${header}.${claims}`).verify(PAIR.publicKey, String(signature), "base64url"), "the assertion is signed with the key");
      const read = JSON.parse(Buffer.from(String(claims), "base64url").toString()) as { iss: string; scope: string; aud: string; iat: number; exp: number };
      assert.equal(read.scope, SCOPES.join(" "));
      assert.equal(read.aud, TOKEN_URL);
      assert.equal(read.exp - read.iat, 3_600);
      return json({ access_token: `token-${calls.filter((one) => one.url === TOKEN_URL).length}`, expires_in: 3_600, token_type: "Bearer" });
    }
    if (options.status) {
      return json({ error: { code: options.status, message: options.error ?? "nope" } }, options.status);
    }
    if (url.startsWith(`${COMPUTE_API}/projects/${PROJECT}/aggregated/instances?`)) {
      return json({
        items: { "zones/europe-west1-b": { instances: [VM] }, "zones/us-central1-a": { warning: { code: "NO_RESULTS_ON_PAGE" } } },
        ...(options.more ? { nextPageToken: "next", unreachables: ["zones/asia-east1-a"] } : {}),
      });
    }
    if (url.startsWith(`${COMPUTE_API}/projects/${PROJECT}/zones/europe-west1-b/instances?`)) {
      return json({ items: [VM] });
    }
    if (url === `${COMPUTE_API}/projects/${PROJECT}/zones/europe-west1-b/instances/app`) {
      return json(VM);
    }
    if (url.startsWith(`${SQL_API}/projects/${PROJECT}/instances?`)) {
      return json({
        items: [
          {
            name: "main",
            databaseVersion: "POSTGRES_16",
            region: "europe-west1",
            gceZone: "europe-west1-b",
            state: "RUNNABLE",
            ipAddresses: [{ type: "PRIVATE", ipAddress: "10.1.0.3" }],
            settings: { tier: "db-custom-2-8192", dataDiskSizeGb: "20", dataDiskType: "PD_SSD", availabilityType: "ZONAL", activationPolicy: "ALWAYS", backupConfiguration: { enabled: true } },
          },
        ],
      });
    }
    if (url === `${LOGGING_API}/entries:list`) {
      return json({
        entries: [
          { timestamp: "2026-12-27T10:03:00Z", severity: "NOTICE", logName: `projects/${PROJECT}/logs/cloudaudit.googleapis.com%2Factivity`, resource: { type: "gce_instance" }, protoPayload: { methodName: "v1.compute.instances.stop", resourceName: "projects/acme-prod/zones/europe-west1-b/instances/app", authenticationInfo: { principalEmail: "ops@example.com" } } },
          { timestamp: "2026-12-27T10:02:00Z", severity: "ERROR", logName: `projects/${PROJECT}/logs/app`, resource: { type: "gce_instance" }, jsonPayload: { message: "upstream timeout", code: 504 } },
          { timestamp: "2026-12-27T10:01:00Z", severity: "INFO", logName: `projects/${PROJECT}/logs/syslog`, resource: { type: "gce_instance" }, textPayload: "started\n" },
          { timestamp: "2026-12-27T10:00:00Z", logName: `projects/${PROJECT}/logs/app`, jsonPayload: { code: 200 } },
        ],
        ...(options.more ? { nextPageToken: "next" } : {}),
      });
    }
    return json({ error: { code: 404, message: "not found" } }, 404);
  };
  return { http, calls, api: () => calls.filter((call) => call.url !== TOKEN_URL) };
}

function context(http: ConnectorContext["http"]): ConnectorContext {
  return {
    http,
    remote: {
      initialize: () => Promise.reject(new Error("no endpoint")),
      list: () => Promise.reject(new Error("no endpoint")),
      call: () => Promise.reject(new Error("no endpoint")),
    },
    connection_id: "conn_1",
    settings: {},
  };
}

async function refusedWith(run: () => Promise<unknown>, status: number, pattern: RegExp) {
  await assert.rejects(run, (error: unknown) => {
    assert.ok(isConnectorError(error), String(error));
    assert.equal(error.status, status);
    assert.match(error.message, pattern);
    return true;
  });
}

test("validate exchanges a signed assertion for a token and names the project, asking Google again each time", async () => {
  const { http, calls } = google();
  assert.equal(await adapter.validate!(creds("validate"), context(http)), PROJECT);
  assert.equal(await adapter.validate!(creds("validate"), context(http)), PROJECT);
  assert.deepEqual(calls.map((call) => call.url), [TOKEN_URL, TOKEN_URL]);
  assert.equal(calls[0]?.method, "POST");
});

test("validate refuses a key that is not a service account key, and one Google rejects", async () => {
  const { http, calls } = google();
  await refusedWith(() => adapter.validate!({}, context(http)), 401, /key is required/);
  await refusedWith(() => adapter.validate!({ service_account_key: "AIzaSy-not-json" }, context(http)), 401, /not JSON/);
  await refusedWith(() => adapter.validate!({ service_account_key: "[]" }, context(http)), 401, /not a JSON object/);
  await refusedWith(() => adapter.validate!({ service_account_key: keyFile("user", { type: "authorized_user" }) }, context(http)), 401, /type must be service_account/);
  await refusedWith(() => adapter.validate!({ service_account_key: keyFile("bare", { project_id: "", private_key: 7 }) }, context(http)), 401, /lacks private_key, project_id/);
  await refusedWith(() => adapter.validate!({ service_account_key: keyFile("pem", { private_key: "not a pem" }) }, context(http)), 401, /private key cannot be read/);
  assert.equal(calls.length, 0);
  await refusedWith(() => adapter.validate!(creds("revoked"), context(google({ tokenStatus: 400 }).http)), 401, /rejected the service account key: Invalid JWT Signature/);
  await refusedWith(() => adapter.validate!(creds("down"), context(google({ tokenStatus: 503 }).http)), 502, /answered 503/);
});

test("an access token is reused until shortly before it ends, and asked again after a 401", async () => {
  let clock = Date.parse("2026-12-27T10:00:00Z");
  const { http, calls } = google();
  const options = { key: parseKey(keyFile("cache")), client: http, now: () => clock };
  assert.equal(await accessToken(options), "token-1");
  clock += 58 * 60_000;
  assert.equal(await accessToken(options), "token-1");
  clock += 90_000;
  assert.equal(await accessToken(options), "token-2");
  assert.equal(calls.length, 2);

  const denied = google({ status: 401 });
  await refusedWith(() => adapter.call!("list_sql_instances", {}, creds("expired"), context(denied.http)), 401, /rejected the service account's access token/);
  await refusedWith(() => adapter.call!("list_sql_instances", {}, creds("expired"), context(denied.http)), 401, /access token/);
  assert.equal(denied.calls.filter((call) => call.url === TOKEN_URL).length, 2);
});

test("list_instances lists the project's VMs across zones or in one, and says when there are more", async () => {
  const { http, api } = google();
  const all = JSON.parse(await adapter.call!("list_instances", {}, creds("list"), context(http))) as Record<string, unknown>;
  assert.deepEqual(all, { project: PROJECT, instances: [VM_ROW] });
  const zonal = JSON.parse(await adapter.call!("list_instances", { zone: " europe-west1-b " }, creds("list"), context(http))) as Record<string, unknown>;
  assert.deepEqual(zonal, { project: PROJECT, instances: [VM_ROW] });
  assert.deepEqual(api().map((call) => call.url), [
    `${COMPUTE_API}/projects/${PROJECT}/aggregated/instances?maxResults=500&returnPartialSuccess=true`,
    `${COMPUTE_API}/projects/${PROJECT}/zones/europe-west1-b/instances?maxResults=500`,
  ]);
  assert.ok(api().every((call) => call.method === "GET" && call.headers.authorization === "Bearer token-1"));

  const partial = JSON.parse(await adapter.call!("list_instances", {}, creds("list"), context(google({ more: true }).http))) as Record<string, unknown>;
  assert.match(String(partial.note), /more VMs/);
  assert.deepEqual(partial.unreachable_zones, ["asia-east1-a"]);
});

test("instance reads one VM with its disks, schedule, labels and tags", async () => {
  const { http } = google();
  const vm = JSON.parse(await adapter.call!("instance", { zone: "europe-west1-b", name: "app" }, creds("one"), context(http))) as Record<string, unknown>;
  assert.deepEqual(vm, {
    ...VM_ROW,
    cpu_platform: "Intel Cascade Lake",
    last_started_at: "2026-11-08T09:00:00.000-08:00",
    last_stopped_at: null,
    deletion_protection: true,
    provisioning_model: "STANDARD",
    automatic_restart: true,
    on_host_maintenance: "MIGRATE",
    network: "default",
    disks: [
      { name: "app", boot: true, size_gb: 50, auto_delete: true },
      { name: "app-data", boot: false, size_gb: 200, auto_delete: false },
    ],
    labels: { env: "prod" },
    tags: ["https-server"],
  });
  await refusedWith(() => adapter.call!("instance", { zone: "europe-west1-b" }, creds("one"), context(http)), 400, /name is required/);
  await refusedWith(() => adapter.call!("instance", { zone: 3, name: "app" }, creds("one"), context(http)), 400, /zone must be text/);
  await refusedWith(() => adapter.call!("instance", { zone: "europe-west1-b", name: "gone" }, creds("one"), context(http)), 404, /answered 404: not found/);
});

test("list_sql_instances lists the project's Cloud SQL instances with their tier and state", async () => {
  const { http } = google();
  const result = JSON.parse(await adapter.call!("list_sql_instances", {}, creds("sql"), context(http))) as Record<string, unknown>;
  assert.deepEqual(result, {
    project: PROJECT,
    instances: [
      {
        name: "main",
        database_version: "POSTGRES_16",
        region: "europe-west1",
        zone: "europe-west1-b",
        state: "RUNNABLE",
        tier: "db-custom-2-8192",
        disk_gb: 20,
        disk_type: "PD_SSD",
        availability: "ZONAL",
        activation_policy: "ALWAYS",
        backups: true,
        addresses: [{ type: "PRIVATE", ip: "10.1.0.3" }],
      },
    ],
  });
});

test("logs asks for the most recent entries of a period and returns them oldest first, a line each", async () => {
  const { http, api } = google();
  const args = { filter: 'resource.type="gce_instance" OR textPayload:"x"', severity: "warning", start: "2026-12-27T09:00:00+01:00", end: "2026-12-27T11:00:00Z", limit: 50 };
  const lines = (await adapter.call!("logs", args, creds("logs"), context(http))).split("\n");
  assert.deepEqual(lines, [
    "2026-12-27T10:00:00Z  app  {\"code\":200}",
    "2026-12-27T10:01:00Z  INFO  gce_instance  syslog  started",
    "2026-12-27T10:02:00Z  ERROR  gce_instance  app  upstream timeout",
    "2026-12-27T10:03:00Z  NOTICE  gce_instance  cloudaudit.googleapis.com/activity  v1.compute.instances.stop projects/acme-prod/zones/europe-west1-b/instances/app by ops@example.com",
  ]);
  const [sent] = api();
  assert.equal(sent?.method, "POST");
  assert.deepEqual(JSON.parse(sent?.body ?? ""), {
    resourceNames: [`projects/${PROJECT}`],
    filter: '(resource.type="gce_instance" OR textPayload:"x") AND severity>=WARNING AND timestamp>="2026-12-27T08:00:00.000Z" AND timestamp<="2026-12-27T11:00:00.000Z"',
    orderBy: "timestamp desc",
    pageSize: 50,
  });
  const more = await adapter.call!("logs", {}, creds("logs"), context(google({ more: true }).http));
  assert.ok(more.startsWith("earlier entries not shown\n"));
});

test("logs reads the last hour by default and refuses arguments Logging would misread", async () => {
  const now = Date.parse("2026-12-27T10:00:00Z");
  assert.equal(logsFilter({}, now), 'timestamp>="2026-12-27T09:00:00.000Z"');
  const { http, api } = google();
  const ctx = context(http);
  await refusedWith(() => adapter.call!("logs", { start: "yesterday" }, creds("args"), ctx), 400, /start must be an ISO timestamp/);
  await refusedWith(() => adapter.call!("logs", { severity: "LOUD" }, creds("args"), ctx), 400, /severity must be one of/);
  await refusedWith(() => adapter.call!("logs", { limit: 501 }, creds("args"), ctx), 400, /limit must be a whole number from 1 to 500/);
  await refusedWith(() => adapter.call!("logs", { filter: "x".repeat(2_001) }, creds("args"), ctx), 400, /at most 2000/);
  assert.equal(api().length, 0);
});

test("a call Google refuses carries Google's reason, and an unknown tool is a 404", async () => {
  const refused = google({ status: 403, error: "Required 'compute.instances.list' permission for 'projects/acme-prod'" });
  await refusedWith(() => adapter.call!("list_instances", {}, creds("roles"), context(refused.http)), 403, /answered 403: Required 'compute.instances.list' permission/);
  await refusedWith(() => adapter.call!("stop_instance", {}, creds("roles"), context(google().http)), 404, /no tool stop_instance/);
});
