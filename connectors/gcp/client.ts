import { createHash, createSign } from "node:crypto";
import type { FetchFn } from "@guildsrun/orchestrator/net/http.js";

export const TOKEN_URL = "https://oauth2.googleapis.com/token";
export const COMPUTE_API = "https://compute.googleapis.com/compute/v1";
export const SQL_API = "https://sqladmin.googleapis.com/v1";
export const LOGGING_API = "https://logging.googleapis.com/v2";

/**
 * The scopes every access token asks for: the narrowest each API accepts for the calls the
 * connector makes. Cloud SQL has no read-only scope, so the service account's roles are what
 * keep it to reading.
 */
export const SCOPES = [
  "https://www.googleapis.com/auth/compute.readonly",
  "https://www.googleapis.com/auth/logging.read",
  "https://www.googleapis.com/auth/sqlservice.admin",
];

/** How long an access token is asked for, and how long before its end it stops being reused. */
const TOKEN_SECONDS = 3_600;
const TOKEN_MARGIN_MS = 60_000;

/** The most rows one list call asks Google for, and the most characters of one log entry's text. */
export const INSTANCE_ROWS = 500;
export const SQL_ROWS = 100;
export const LOG_LINES_DEFAULT = 100;
export const LOG_LINES_CAP = 500;
const LOG_TEXT_CAP = 2_000;

/** The period `logs` reads when a call names no start. */
export const LOG_WINDOW_MS = 60 * 60 * 1_000;

export const SEVERITIES = ["DEBUG", "INFO", "NOTICE", "WARNING", "ERROR", "CRITICAL", "ALERT", "EMERGENCY"] as const;
export type Severity = (typeof SEVERITIES)[number];

export class GcpError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "GcpError";
    this.status = status;
  }
}

/** What the connector reads of a service account key file. */
export type ServiceAccountKey = { client_email: string; private_key: string; project_id: string };

export type Options = { key: ServiceAccountKey; client: FetchFn; now?: () => number };

/** A service account key as its JSON file holds it. Anything else is refused as a rejected credential. */
export function parseKey(text: string): ServiceAccountKey {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new GcpError("the service account key is not JSON; paste the whole key file", 401);
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new GcpError("the service account key is not a JSON object; paste the whole key file", 401);
  }
  const record = raw as Record<string, unknown>;
  if (record.type !== "service_account") {
    throw new GcpError("the key is not a service account key: its type must be service_account", 401);
  }
  const field = (name: string) => (typeof record[name] === "string" ? record[name].trim() : "");
  const key = { client_email: field("client_email"), private_key: field("private_key"), project_id: field("project_id") };
  const missing = Object.entries(key).flatMap(([name, value]) => (value ? [] : [name]));
  if (missing.length) {
    throw new GcpError(`the service account key lacks ${missing.join(", ")}`, 401);
  }
  return key;
}

const tokens = new Map<string, { token: string; expires: number }>();

function tokenKey(key: ServiceAccountKey): string {
  return createHash("sha256").update(`${key.client_email}\0${key.private_key}`).digest("hex");
}

/** The signed JWT Google exchanges for an access token: the service account asking for `SCOPES`. */
function assertion(key: ServiceAccountKey, issuedAt: number): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const claims = { iss: key.client_email, scope: SCOPES.join(" "), aud: TOKEN_URL, iat: issuedAt, exp: issuedAt + TOKEN_SECONDS };
  const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode(claims)}`;
  try {
    return `${unsigned}.${createSign("RSA-SHA256").update(unsigned).sign(key.private_key, "base64url")}`;
  } catch {
    throw new GcpError("the service account key's private key cannot be read", 401);
  }
}

/**
 * An access token for the key's service account. One is reused until shortly before it ends;
 * `fresh` asks Google for a new one whatever is held, which is how a key is checked.
 */
export async function accessToken(options: Options, fresh = false): Promise<string> {
  const now = (options.now ?? Date.now)();
  const id = tokenKey(options.key);
  const held = tokens.get(id);
  if (!fresh && held && held.expires - TOKEN_MARGIN_MS > now) {
    return held.token;
  }
  const response = await options.client(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: assertion(options.key, Math.floor(now / 1_000)),
    }).toString(),
  });
  const text = await response.text();
  let body: { access_token?: unknown; expires_in?: unknown; error_description?: unknown; error?: unknown } = {};
  try {
    body = JSON.parse(text) as typeof body;
  } catch {
    // A body that is not JSON carries no token and no reason.
  }
  if (response.status >= 400 && response.status < 500) {
    const reason = [body.error_description, body.error].find((value) => typeof value === "string" && value);
    throw new GcpError(`Google rejected the service account key${reason ? `: ${String(reason)}` : ""}`, 401);
  }
  if (!response.ok || typeof body.access_token !== "string" || !body.access_token) {
    throw new GcpError(`Google's token service answered ${response.status} without an access token`, 502);
  }
  const seconds = typeof body.expires_in === "number" && body.expires_in > 0 ? body.expires_in : TOKEN_SECONDS;
  tokens.set(id, { token: body.access_token, expires: now + seconds * 1_000 });
  return body.access_token;
}

function message(status: number, body: string): string {
  if (status === 401) {
    return "Google rejected the service account's access token";
  }
  let detail = body.slice(0, 400);
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown } };
    if (typeof parsed.error?.message === "string") {
      detail = parsed.error.message.slice(0, 400);
    }
  } catch {
    // A body that is not JSON is quoted as it came.
  }
  return `Google answered ${status}${detail ? `: ${detail}` : ""}`;
}

/** The JSON of a GET on `url`, or of a POST of `body` to it, as the key's service account. */
async function request<T>(options: Options, url: string, body?: unknown): Promise<T> {
  const token = await accessToken(options);
  const response = await options.client(url, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${token}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  if (!response.ok) {
    if (response.status === 401) {
      tokens.delete(tokenKey(options.key));
    }
    throw new GcpError(message(response.status, text), response.status);
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new GcpError("Google answered with a body that is not JSON", 502);
  }
}

/** The last segment of a resource URL or path, which is the resource's own name. */
function lastSegment(value: string | null | undefined): string {
  return (value ?? "").split("/").pop() ?? "";
}

function project(options: Options): string {
  return encodeURIComponent(options.key.project_id);
}

type RawInstance = {
  name?: string;
  zone?: string;
  machineType?: string;
  status?: string;
  statusMessage?: string;
  cpuPlatform?: string;
  creationTimestamp?: string;
  lastStartTimestamp?: string;
  lastStopTimestamp?: string;
  deletionProtection?: boolean;
  labels?: Record<string, string>;
  tags?: { items?: string[] };
  scheduling?: { provisioningModel?: string; automaticRestart?: boolean; onHostMaintenance?: string };
  networkInterfaces?: { network?: string; networkIP?: string; accessConfigs?: { natIP?: string }[] }[];
  disks?: { deviceName?: string; source?: string; boot?: boolean; diskSizeGb?: string; autoDelete?: boolean }[];
};

/** A VM as a list shows it. */
export type Instance = {
  name: string;
  zone: string;
  machine_type: string;
  status: string;
  internal_ip: string | null;
  external_ip: string | null;
  created_at: string | null;
};

function instance(raw: RawInstance): Instance {
  const interfaces = raw.networkInterfaces ?? [];
  return {
    name: raw.name ?? "",
    zone: lastSegment(raw.zone),
    machine_type: lastSegment(raw.machineType),
    status: raw.status ?? "",
    internal_ip: interfaces[0]?.networkIP ?? null,
    external_ip: interfaces.flatMap((one) => one.accessConfigs ?? []).find((config) => config.natIP)?.natIP ?? null,
    created_at: raw.creationTimestamp ?? null,
  };
}

/**
 * The project's VMs, of one zone or of every zone. `more` says the project holds VMs past the
 * ones returned, and `unreachable` names the zones Google could not read.
 */
export async function listInstances(zone: string | undefined, options: Options): Promise<{ instances: Instance[]; more: boolean; unreachable: string[] }> {
  if (zone) {
    const url = `${COMPUTE_API}/projects/${project(options)}/zones/${encodeURIComponent(zone)}/instances?maxResults=${INSTANCE_ROWS}`;
    const page = await request<{ items?: RawInstance[]; nextPageToken?: string }>(options, url);
    return { instances: (page.items ?? []).map(instance), more: Boolean(page.nextPageToken), unreachable: [] };
  }
  const url = `${COMPUTE_API}/projects/${project(options)}/aggregated/instances?maxResults=${INSTANCE_ROWS}&returnPartialSuccess=true`;
  const page = await request<{ items?: Record<string, { instances?: RawInstance[] }>; nextPageToken?: string; unreachables?: string[] }>(options, url);
  const instances = Object.values(page.items ?? {}).flatMap((scope) => (scope.instances ?? []).map(instance));
  return { instances, more: Boolean(page.nextPageToken), unreachable: (page.unreachables ?? []).map(lastSegment) };
}

/** One VM with what a list leaves out: its platform, disks, labels, tags, and how it is scheduled. */
export async function getInstance(zone: string, name: string, options: Options) {
  const url = `${COMPUTE_API}/projects/${project(options)}/zones/${encodeURIComponent(zone)}/instances/${encodeURIComponent(name)}`;
  const raw = await request<RawInstance>(options, url);
  return {
    ...instance(raw),
    ...(raw.statusMessage ? { status_message: raw.statusMessage } : {}),
    cpu_platform: raw.cpuPlatform ?? null,
    last_started_at: raw.lastStartTimestamp ?? null,
    last_stopped_at: raw.lastStopTimestamp ?? null,
    deletion_protection: raw.deletionProtection ?? false,
    provisioning_model: raw.scheduling?.provisioningModel ?? null,
    automatic_restart: raw.scheduling?.automaticRestart ?? null,
    on_host_maintenance: raw.scheduling?.onHostMaintenance ?? null,
    network: lastSegment(raw.networkInterfaces?.[0]?.network) || null,
    disks: (raw.disks ?? []).map((disk) => ({
      name: lastSegment(disk.source) || (disk.deviceName ?? ""),
      boot: disk.boot ?? false,
      size_gb: disk.diskSizeGb ? Number(disk.diskSizeGb) : null,
      auto_delete: disk.autoDelete ?? false,
    })),
    labels: raw.labels ?? {},
    tags: raw.tags?.items ?? [],
  };
}

type RawSqlInstance = {
  name?: string;
  databaseVersion?: string;
  region?: string;
  gceZone?: string;
  state?: string;
  ipAddresses?: { type?: string; ipAddress?: string }[];
  settings?: {
    tier?: string;
    dataDiskSizeGb?: string;
    dataDiskType?: string;
    availabilityType?: string;
    activationPolicy?: string;
    backupConfiguration?: { enabled?: boolean };
  };
};

/** The project's Cloud SQL instances, each with its tier, state, and addresses. */
export async function listSqlInstances(options: Options) {
  const url = `${SQL_API}/projects/${project(options)}/instances?maxResults=${SQL_ROWS}`;
  const page = await request<{ items?: RawSqlInstance[]; nextPageToken?: string }>(options, url);
  const instances = (page.items ?? []).map((raw) => ({
    name: raw.name ?? "",
    database_version: raw.databaseVersion ?? "",
    region: raw.region ?? "",
    zone: raw.gceZone ?? null,
    state: raw.state ?? "",
    tier: raw.settings?.tier ?? "",
    disk_gb: raw.settings?.dataDiskSizeGb ? Number(raw.settings.dataDiskSizeGb) : null,
    disk_type: raw.settings?.dataDiskType ?? null,
    availability: raw.settings?.availabilityType ?? null,
    activation_policy: raw.settings?.activationPolicy ?? null,
    backups: raw.settings?.backupConfiguration?.enabled ?? false,
    addresses: (raw.ipAddresses ?? []).flatMap((one) => (one.ipAddress ? [{ type: one.type ?? "", ip: one.ipAddress }] : [])),
  }));
  return { instances, more: Boolean(page.nextPageToken) };
}

type RawLogEntry = {
  timestamp?: string;
  severity?: string;
  logName?: string;
  resource?: { type?: string };
  textPayload?: string;
  jsonPayload?: Record<string, unknown>;
  protoPayload?: { methodName?: unknown; resourceName?: unknown; authenticationInfo?: { principalEmail?: unknown } } & Record<string, unknown>;
};

/** What a `logs` call asks for. `start` and `end` are ISO timestamps. */
export type LogsQuery = { filter?: string; severity?: Severity; start?: string; end?: string; limit?: number };

/** The Logging filter of a query: the caller's own, a lowest severity, and the period. */
export function logsFilter(query: LogsQuery, now: number): string {
  const start = query.start ?? new Date(now - LOG_WINDOW_MS).toISOString();
  return [
    query.filter ? `(${query.filter})` : "",
    query.severity ? `severity>=${query.severity}` : "",
    `timestamp>="${start}"`,
    query.end ? `timestamp<="${query.end}"` : "",
  ]
    .filter(Boolean)
    .join(" AND ");
}

/** What an entry says: its text, a JSON entry's message, an audit entry's call and caller, else its payload as JSON. */
function entryText(entry: RawLogEntry): string {
  if (typeof entry.textPayload === "string") {
    return entry.textPayload;
  }
  if (typeof entry.jsonPayload?.message === "string") {
    return entry.jsonPayload.message;
  }
  const audit = entry.protoPayload;
  if (typeof audit?.methodName === "string") {
    const who = audit.authenticationInfo?.principalEmail;
    return [audit.methodName, typeof audit.resourceName === "string" ? audit.resourceName : "", typeof who === "string" ? `by ${who}` : ""].filter(Boolean).join(" ");
  }
  const payload = entry.jsonPayload ?? entry.protoPayload;
  return payload ? JSON.stringify(payload) : "";
}

function logRow(entry: RawLogEntry): string {
  const log = decodeURIComponent((entry.logName ?? "").split("/logs/").pop() ?? "");
  const text = entryText(entry).trimEnd();
  const clipped = text.length > LOG_TEXT_CAP ? `${text.slice(0, LOG_TEXT_CAP)}…` : text;
  return [entry.timestamp, entry.severity, entry.resource?.type, log, clipped].filter(Boolean).join("  ");
}

/** The most recent log entries of the project that match a query, oldest first, a line each. */
export async function logs(query: LogsQuery, options: Options): Promise<string> {
  const pageSize = Math.max(1, Math.min(LOG_LINES_CAP, query.limit ?? LOG_LINES_DEFAULT));
  const page = await request<{ entries?: RawLogEntry[]; nextPageToken?: string }>(options, `${LOGGING_API}/entries:list`, {
    resourceNames: [`projects/${options.key.project_id}`],
    filter: logsFilter(query, (options.now ?? Date.now)()),
    orderBy: "timestamp desc",
    pageSize,
  });
  const rows = (page.entries ?? []).map(logRow).filter(Boolean).reverse();
  if (!rows.length) {
    return "no log entries";
  }
  return page.nextPageToken ? `earlier entries not shown\n${rows.join("\n")}` : rows.join("\n");
}
