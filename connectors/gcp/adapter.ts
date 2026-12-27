import { ConnectorError, requiredCredential, translated, type Adapter, type ConnectorContext, type Credentials } from "@guildsrun/orchestrator/connectors/types.js";
import {
  accessToken,
  GcpError,
  getInstance,
  listInstances,
  listSqlInstances,
  LOG_LINES_CAP,
  logs,
  parseKey,
  SEVERITIES,
  type Options,
  type Severity,
} from "./client.js";

/** The longest filter a `logs` call may carry. */
const FILTER_MAX = 2_000;

function options(creds: Credentials, ctx: ConnectorContext): Options {
  const key = parseKey(requiredCredential(creds, "service_account_key", "a Google Cloud service account key is required"));
  return { key, client: ctx.http };
}

/** A text argument, trimmed; undefined when the call leaves it out or blank. */
function optionalText(name: string, value: unknown): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new ConnectorError(`${name} must be text`, 400);
  }
  return value.trim() || undefined;
}

function text(name: string, value: unknown): string {
  const given = optionalText(name, value);
  if (given === undefined) {
    throw new ConnectorError(`${name} is required`, 400);
  }
  return given;
}

/** A timestamp argument as Logging compares it: ISO-8601 in UTC. */
function timestamp(name: string, value: unknown): string | undefined {
  const given = optionalText(name, value);
  if (given === undefined) {
    return undefined;
  }
  const time = Date.parse(given);
  if (Number.isNaN(time)) {
    throw new ConnectorError(`${name} must be an ISO timestamp`, 400);
  }
  return new Date(time).toISOString();
}

function severity(value: unknown): Severity | undefined {
  const given = optionalText("severity", value)?.toUpperCase();
  if (given === undefined) {
    return undefined;
  }
  const found = SEVERITIES.find((one) => one === given);
  if (!found) {
    throw new ConnectorError(`severity must be one of ${SEVERITIES.join(", ")}`, 400);
  }
  return found;
}

function limit(value: unknown): number | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > LOG_LINES_CAP) {
    throw new ConnectorError(`limit must be a whole number from 1 to ${LOG_LINES_CAP}`, 400);
  }
  return value;
}

const tools: Record<string, (args: Record<string, unknown>, opts: Options) => Promise<string>> = {
  async list_instances(args, opts) {
    const { instances, more, unreachable } = await listInstances(optionalText("zone", args.zone), opts);
    return JSON.stringify(
      {
        project: opts.key.project_id,
        instances,
        ...(more ? { note: "The project holds more VMs than these; name a zone to list one zone's." } : {}),
        ...(unreachable.length ? { unreachable_zones: unreachable } : {}),
      },
      null,
      2,
    );
  },
  async instance(args, opts) {
    return JSON.stringify(await getInstance(text("zone", args.zone), text("name", args.name), opts), null, 2);
  },
  async list_sql_instances(_args, opts) {
    const { instances, more } = await listSqlInstances(opts);
    return JSON.stringify({ project: opts.key.project_id, instances, ...(more ? { note: "The project holds more Cloud SQL instances than these." } : {}) }, null, 2);
  },
  async logs(args, opts) {
    const filter = optionalText("filter", args.filter);
    if (filter && filter.length > FILTER_MAX) {
      throw new ConnectorError(`filter is at most ${FILTER_MAX} characters`, 400);
    }
    const query = {
      filter,
      severity: severity(args.severity),
      start: timestamp("start", args.start),
      end: timestamp("end", args.end),
      limit: limit(args.limit),
    };
    return logs(Object.fromEntries(Object.entries(query).filter(([, value]) => value !== undefined)), opts);
  },
};

const adapter: Adapter = {
  async validate(creds, ctx) {
    return translated(GcpError, async () => {
      const opts = options(creds, ctx);
      await accessToken(opts, true);
      return opts.key.project_id;
    });
  },
  async call(name, args, creds, ctx) {
    const tool = tools[name];
    if (!tool) {
      throw new ConnectorError(`Google Cloud has no tool ${name}`, 404);
    }
    return translated(GcpError, () => tool(args, options(creds, ctx)));
  },
};

export default adapter;
