// The MCP server, at POST /api/public/mcp: the path, transport (stateless Streamable
// HTTP) and tools of the Langfuse MCP server, for the part of Langfuse that
// langfuse-lite implements. An MCP client configured for lite moves to Langfuse
// Cloud or a self-hosted Langfuse by changing the URL and adding a key.
//
// Tool names, descriptions and input schemas are Langfuse's own, vendored unchanged
// in vendor/langfuse-mcp/ (scripts/snapshot-mcp.sh); arguments are validated against
// those schemas. Tools for features lite does not have are left out. One tool is
// lite's own: querySql, read-only SQL on the database, in place of the metrics tools.
//
// The protocol is written out here rather than taken from the MCP SDK: tools over
// stateless HTTP need initialize, ping, tools/list and tools/call, and the SDK would
// add about 420 KB to a 1.2 MB bundle.

import {
  createScore, datasetByName, formatDataset, formatItem, formatObservation, formatScore, HttpError, isIsoDateTime,
  ITEM_SELECT, listDatasets, listExperimentItems, listExperiments, listItems, listScores, page, parseJson, PROJECT,
  readOnlySql, upsertDataset, upsertItem, type ExtraWhere, type ObservationRow,
} from "./api";
import type { Db, Param } from "./db";
import { LANGFUSE_VERSION } from "./langfuse";
import pkg from "../package.json" with { type: "json" };
import vendoredTools from "../vendor/langfuse-mcp/tools.json" with { type: "json" };
import fieldSchema from "../vendor/langfuse-mcp/observation-field-schema.json" with { type: "json" };
import filterSchema from "../vendor/langfuse-mcp/observation-filter-schema.json" with { type: "json" };

type Schema = {
  type?: string; properties?: Record<string, Schema>; required?: string[]; additionalProperties?: boolean; items?: Schema;
  enum?: unknown[]; default?: unknown; minimum?: number; maximum?: number; exclusiveMinimum?: number; minLength?: number;
  maxLength?: number; minItems?: number; maxItems?: number; pattern?: string; description?: string;
};
type Tool = { name: string; description: string; inputSchema: Schema; annotations?: Record<string, unknown> };
type Args = Record<string, any>;

/** A failed tool call: reported to the model as the tool's result (isError), as Langfuse does. */
class ToolError extends Error {}

// "local" is PROJECT.id; written out because api.ts imports this module and is not initialised yet when it loads.
const PROJECT_ID_NOTE =
  'Optional. langfuse-lite has one project ("local"); any value is accepted and ignored, so the same call works against a full Langfuse.';

/** Langfuse's definition with `projectId` made optional: lite has one project and no organization keys. */
function forLite(tool: Tool): Tool {
  const schema = structuredClone(tool.inputSchema);
  if (schema.properties?.projectId) schema.properties.projectId.description = PROJECT_ID_NOTE;
  schema.required = schema.required?.filter((k) => k !== "projectId");
  return { ...tool, inputSchema: schema };
}

const QUERY_SQL: Tool = {
  name: "querySql",
  description:
    "Run one read-only SQL query (SQLite) on the langfuse-lite database, for aggregates and questions the other tools do not answer. " +
    "This tool exists only in langfuse-lite, not in the Langfuse MCP server; on a full Langfuse use queryMetrics instead.\n" +
    "Tables: observations (one row per observation; observations of one trace share trace_id; derived columns input_usage, output_usage, " +
    "total_usage, input_cost, output_cost, latency_ms; total_cost; JSON text in metadata, usage_details, cost_details, tags), scores, " +
    "datasets, dataset_items. Columns of a table: PRAGMA table_info(observations). Times are ISO 8601 UTC strings.\n" +
    "Example: SELECT name, COUNT(*) AS n, SUM(total_cost) AS cost, AVG(latency_ms) AS ms FROM observations WHERE type = 'GENERATION' GROUP BY name ORDER BY cost DESC.\n" +
    "Select only the columns you need: input and output can be large. At most 500 rows are returned.",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", minLength: 1, description: "One SELECT, WITH, EXPLAIN or schema PRAGMA statement." },
      projectId: { type: "string", description: PROJECT_ID_NOTE },
    },
    required: ["query"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true },
};

export const MCP_TOOLS: Tool[] = [...(vendoredTools as unknown as Tool[]).map(forLite), QUERY_SQL];

// ---------------------------------------------------------------- argument validation

const typeName = (v: unknown) => (v === null ? "null" : Array.isArray(v) ? "array" : v === undefined ? "undefined" : typeof v);
const oneOf = (values: unknown[]) => `Invalid option: expected one of ${values.map((v) => JSON.stringify(v)).join("|")}`;

/** Checks `value` against the JSON Schema subset the tool schemas use, fills in defaults,
 * and collects messages worded like Langfuse's (zod's). */
function check(schema: Schema, value: unknown, path: string, errors: string[]): unknown {
  const fail = (message: string) => void errors.push(`${path}: ${message}`);
  if (schema.enum && !schema.enum.includes(value)) return fail(oneOf(schema.enum));
  const expected = schema.type === "integer" ? "number" : schema.type;
  if (expected && typeName(value) !== expected) return fail(`Invalid input: expected ${expected}, received ${typeName(value)}`);
  if (typeof value === "string") {
    if (schema.minLength != null && value.length < schema.minLength) fail(`Too small: expected string to have >=${schema.minLength} characters`);
    if (schema.maxLength != null && value.length > schema.maxLength) fail(`Too big: expected string to have <=${schema.maxLength} characters`);
    // The only pattern in the schemas is the ISO 8601 datetime with offset.
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) fail("Invalid ISO datetime");
  } else if (typeof value === "number") {
    if (schema.type === "integer" && !Number.isInteger(value)) fail("Invalid input: expected int, received number");
    if (schema.minimum != null && value < schema.minimum) fail(`Too small: expected number to be >=${schema.minimum}`);
    if (schema.exclusiveMinimum != null && value <= schema.exclusiveMinimum) fail(`Too small: expected number to be >${schema.exclusiveMinimum}`);
    if (schema.maximum != null && value > schema.maximum) fail(`Too big: expected number to be <=${schema.maximum}`);
  } else if (Array.isArray(value)) {
    if (schema.minItems != null && value.length < schema.minItems) fail(`Too small: expected array to have >=${schema.minItems} items`);
    if (schema.maxItems != null && value.length > schema.maxItems) fail(`Too big: expected array to have <=${schema.maxItems} items`);
    if (schema.items) return value.map((v, i) => check(schema.items!, v, path ? `${path}.${i}` : String(i), errors));
  } else if (expected === "object") {
    const input = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    const props = schema.properties ?? {};
    for (const [key, sub] of Object.entries(props)) {
      const at = path ? `${path}.${key}` : key;
      if (input[key] !== undefined) out[key] = check(sub, input[key], at, errors);
      else if (sub.default !== undefined) out[key] = structuredClone(sub.default);
      else if (schema.required?.includes(key)) {
        const type = sub.type === "integer" ? "number" : sub.type;
        errors.push(`${at}: ${sub.pattern ? "Invalid ISO datetime" : type ? `Invalid input: expected ${type}, received undefined` : "Required"}`);
      }
    }
    const unknown = Object.keys(input).filter((k) => !(k in props));
    if (schema.additionalProperties === false && unknown.length)
      fail(`Unrecognized key${unknown.length > 1 ? "s" : ""}: ${unknown.map((k) => `"${k}"`).join(", ")}`);
    else for (const k of unknown) out[k] = input[k];
    return out;
  }
  return value;
}

function validated(tool: Tool, args: unknown): Args {
  const errors: string[] = [];
  const out = check(tool.inputSchema, args ?? {}, "", errors);
  if (errors.length) throw new ToolError(`Validation failed: ${errors.join(", ")}`);
  return out as Args;
}

// ---------------------------------------------------------------- shared helpers

/** The list functions of the REST API read URL query parameters; arrays repeat the key. */
function query(args: Args, keys: (string | [from: string, to: string])[]): URLSearchParams {
  const q = new URLSearchParams();
  for (const k of keys) {
    const [from, to] = typeof k === "string" ? [k, k] : k;
    const v = args[from];
    if (v == null) continue;
    if (Array.isArray(v)) {
      // `fields` is one comma-separated parameter; filters repeat.
      if (to === "fields") q.set(to, v.join(","));
      else for (const item of v) q.append(to, String(item));
    } else q.set(to, String(v));
  }
  return q;
}

const placeholders = (values: unknown[]) => values.map(() => "?").join(", ");

/** `fromStartTime` (inclusive) and `toStartTime` (exclusive), no more than `maxHours` apart, as Langfuse requires. */
function timeWindow(args: Args, maxHours: number, tool: string): [from: string, to: string] {
  const from = new Date(args.fromStartTime).getTime();
  const to = new Date(args.toStartTime).getTime();
  if (!(from < to) || to - from > maxHours * 3_600_000)
    throw new ToolError(
      `${tool} requires fromStartTime before toStartTime with a maximum range of ${maxHours / 24} days (${maxHours} elapsed hours). ` +
        `Split longer ranges into adjacent requests of at most ${maxHours} hours each.`,
    );
  return [new Date(from).toISOString(), new Date(to).toISOString()];
}

// ---------------------------------------------------------------- filters

type FilterItem = { column: string; operator: string; value: unknown; type?: string; key?: string };
type ColumnTypes = { type: string; operators: string[] }[];
/** A column as SQL: the expression, and the parameters it needs each time it appears. */
type Expr = { sql: string; params: Param[] };
const col = (sql: string): Expr => ({ sql, params: [] });

const IS_ROOT = "(parent_observation_id IS NULL OR is_app_root = 1)";
const OBSERVATION_COLUMNS: Record<string, Expr> = {
  id: col("id"), traceId: col("trace_id"), endTime: col("end_time"), name: col("name"), type: col("type"),
  environment: col("environment"), version: col("version"), userId: col("user_id"), sessionId: col("session_id"),
  traceName: col("trace_name"), level: col("level"), statusMessage: col("status_message"), promptName: col("prompt_name"),
  promptVersion: col("prompt_version"), modelId: col("internal_model_id"), providedModelName: col("model"),
  totalCost: col("total_cost"), inputTokens: col("input_usage"), outputTokens: col("output_usage"), totalTokens: col("total_usage"),
  inputCost: col("input_cost"), outputCost: col("output_cost"), latency: col("(latency_ms / 1000.0)"),
  timeToFirstToken: col("((julianday(completion_start_time) - julianday(start_time)) * 86400.0)"),
  input: col("input"), output: col("output"), tags: col("tags"),
  hasParentObservation: col("(parent_observation_id IS NOT NULL)"), isRootObservation: col(IS_ROOT),
};
const OBSERVATION_FILTERS = (filterSchema as unknown as { columns: Record<string, { types: ColumnTypes }> }).columns;

// Experiment filters: the columns Langfuse names in the tools' schemas, with string and option operators.
const TEXT_TYPES: ColumnTypes = [
  { type: "string", operators: ["=", "contains", "does not contain", "starts with", "ends with", "is not empty"] },
  { type: "stringOptions", operators: ["any of", "none of"] },
];
const textColumns = (columns: Record<string, string>) => ({
  exprs: Object.fromEntries(Object.entries(columns).map(([k, v]) => [k, col(v)])),
  types: Object.fromEntries(Object.keys(columns).map((k) => [k, { types: TEXT_TYPES }])),
});
const EXPERIMENT_FILTERS = textColumns({ id: "experiment_id", name: "experiment_name", datasetId: "experiment_dataset_id" });
const EXPERIMENT_ITEM_FILTERS = textColumns({
  experimentId: "experiment_id", experimentName: "experiment_name", experimentItemId: "experiment_item_id", datasetId: "experiment_dataset_id",
});

const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => "\\" + c);

/** Turns `filter` items into SQL conditions. Substring operators are case-sensitive, as in Langfuse;
 * `matches` (text search on input, output and metadata) is a case-insensitive substring match here. */
function compileFilters(
  items: FilterItem[] | undefined,
  exprs: Record<string, Expr>,
  columns: Record<string, { types: ColumnTypes }>,
  unknownColumn: (name: string) => string,
): ExtraWhere {
  const out: ExtraWhere = { where: [], params: [] };
  const errors: string[] = [];
  (items ?? []).forEach((f, i) => {
    const at = `filter.${i}`;
    const spec = columns[f.column];
    if (!spec) return void errors.push(`${at}.column: ${unknownColumn(f.column)}`);
    const type = f.type ? spec.types.find((t) => t.type === f.type) : spec.types[0];
    if (!type) return void errors.push(`${at}.type: ${oneOf(spec.types.map((t) => t.type))}`);
    const before = errors.length;
    if (!type.operators.includes(f.operator)) errors.push(`${at}.operator: ${oneOf(type.operators)}`);
    const expect = (name: string, ok: boolean) => {
      if (!ok) errors.push(`${at}.value: Invalid input: expected ${name}, received ${typeName(f.value)}`);
    };
    const valueless = ["is not empty", "is set", "is not set"].includes(f.operator);
    const kind = type.type;
    if (kind === "stringOptions" || kind === "arrayOptions") expect("array", Array.isArray(f.value) && f.value.every((v) => typeof v === "string"));
    else if (kind === "number" || kind === "numberObject") expect("number", typeof f.value === "number");
    else if (kind === "boolean") expect("boolean", typeof f.value === "boolean");
    else if (kind === "datetime") expect("ISO datetime", typeof f.value === "string" && isIsoDateTime(f.value));
    else if (!valueless) expect("string", typeof f.value === "string");
    const object = kind === "stringObject" || kind === "numberObject";
    if (object && !f.key) errors.push(`${at}.key: Required when column is ${f.column}`);
    if (errors.length > before) return;

    // Metadata is stored flat, path → string value, so a key is one JSON path step.
    const e: Expr = object
      ? { sql: kind === "numberObject" ? "CAST(json_extract(metadata, ?) AS REAL)" : "json_extract(metadata, ?)", params: [`$."${f.key!.replace(/"/g, '\\"')}"`] }
      : exprs[f.column];
    const add = (sql: string, ...values: Param[]) => {
      // Each "$" is the column expression; "?" are this filter's values, in order.
      const parts = sql.split("$");
      out.where.push(parts.join(e.sql));
      const params: Param[] = [];
      let v = 0;
      parts.forEach((part, n) => {
        for (let k = 0; k < (part.match(/\?/g) ?? []).length; k++) params.push(values[v++]);
        if (n < parts.length - 1) params.push(...e.params);
      });
      out.params.push(...params);
    };
    const v = f.value as any;
    if (kind === "arrayOptions") {
      const values = [...new Set(v as string[])];
      // No tag is in an empty list: "any of" matches nothing, the other two everything.
      if (!values.length) return void out.where.push(f.operator === "any of" ? "0" : "1");
      const inner = `SELECT COUNT(DISTINCT value) FROM json_each($) WHERE value IN (${placeholders(values)})`;
      if (f.operator === "any of") add(`(${inner}) > 0`, ...values);
      else if (f.operator === "none of") add(`(${inner}) = 0`, ...values);
      else add(`(${inner}) = ?`, ...values, values.length);
    } else if (kind === "stringOptions") {
      if (!v.length) out.where.push(f.operator === "any of" ? "0" : "1");
      else if (f.operator === "any of") add(`$ IN (${placeholders(v)})`, ...v);
      else add(`COALESCE($ NOT IN (${placeholders(v)}), 1)`, ...v);
    } else if (kind === "boolean") add(f.operator === "=" ? "$ = ?" : "$ != ?", v ? 1 : 0);
    else if (kind === "number" || kind === "numberObject") add(`$ ${f.operator} ?`, v);
    else if (kind === "datetime") add(`$ ${f.operator} ?`, new Date(v).toISOString());
    else if (f.operator === "=") add("$ = ?", v);
    else if (f.operator === "contains") add("COALESCE(instr($, ?) > 0, 0)", v);
    else if (f.operator === "does not contain") add("COALESCE(instr($, ?) = 0, 1)", v);
    else if (f.operator === "starts with") add("COALESCE(substr($, 1, length(?)) = ?, 0)", v, v);
    else if (f.operator === "ends with") add("COALESCE(length($) >= length(?) AND substr($, length($) - length(?) + 1) = ?, 0)", v, v, v);
    else if (f.operator === "matches") add("COALESCE($ LIKE ? ESCAPE '\\', 0)", `%${likeEscape(v)}%`);
    else if (f.operator === "is not empty") add("COALESCE($ != '', 0)");
    else if (f.operator === "is set") add("$ IS NOT NULL");
    else if (f.operator === "is not set") add("$ IS NULL");
  });
  if (errors.length) throw new ToolError(`Validation failed: ${errors.join(", ")}`);
  return out;
}

const experimentFilter = (items: FilterItem[] | undefined, spec: ReturnType<typeof textColumns>) =>
  compileFilters(items, spec.exprs, spec.types, () => oneOf(Object.keys(spec.exprs)));

// ---------------------------------------------------------------- observations

const FIELDS = fieldSchema as unknown as { defaultFields: string[]; fields: Record<string, unknown> };
const ALL_GROUPS = new Set(["core", "basic", "time", "io", "metadata", "model", "usage", "prompt", "metrics"]);
const METADATA_PREVIEW = 200;

function observationFields(args: Args): string[] {
  const asked: string[] | undefined = args.fields;
  if (!asked?.length) return FIELDS.defaultFields;
  if (asked.includes("*")) return Object.keys(FIELDS.fields);
  for (const f of asked)
    if (!(f in FIELDS.fields))
      throw new ToolError(`Validation failed: fields: Invalid observation field "${f}". Call getObservationFieldSchema for accepted fields.`);
  return asked;
}

/** One observation with the fields asked for, named as in getObservationFieldSchema. */
function observationRecord(r: ObservationRow, fields: string[], expand: string[] = []) {
  const all: Record<string, unknown> = {
    ...formatObservation(r, ALL_GROUPS),
    isRootObservation: r.parent_observation_id == null || r.is_app_root === 1,
    providedModelName: r.model ?? "",
    tags: parseJson(r.tags) ?? [],
    release: r.release ?? "",
    traceName: r.trace_name ?? null,
  };
  if (fields.includes("metadata")) {
    // Long values are cut unless their key is named, as in Langfuse.
    const metadata = { ...(all.metadata as Record<string, unknown>) };
    for (const [k, v] of Object.entries(metadata))
      if (typeof v === "string" && !expand.includes(k) && v.length > METADATA_PREVIEW) metadata[k] = [...v].slice(0, METADATA_PREVIEW).join("");
    all.metadata = metadata;
  }
  return Object.fromEntries(fields.map((f) => [f, all[f] ?? null]));
}

function listObservations(db: Db, a: Args) {
  const [from, to] = timeWindow(a, 336, "listObservations");
  const fields = observationFields(a);
  const where = ["start_time >= ?", "start_time < ?"];
  const params: Param[] = [from, to];
  for (const [arg, column] of Object.entries({
    type: "type", name: "name", userId: "user_id", level: "level", traceId: "trace_id", version: "version",
    parentObservationId: "parent_observation_id", environment: "environment",
  }))
    if (a[arg] != null) where.push(`${column} = ?`), params.push(a[arg]);
  if (a.isRootObservation != null) where.push(`${IS_ROOT} = ?`), params.push(a.isRootObservation ? 1 : 0);
  const extra = compileFilters(a.filter, OBSERVATION_COLUMNS, OBSERVATION_FILTERS, (name) =>
    `Invalid observation filter column "${name}". Call getObservationFilterSchema for accepted columns.`);
  // Pages with input or output hold at most 50 observations, as in Langfuse.
  const limit = fields.includes("input") || fields.includes("output") ? Math.min(a.limit, 50) : a.limit;
  const { rows, cursor } = page<ObservationRow>(
    db,
    { from: "observations", where: [...where, ...extra.where], params: [...params, ...extra.params], time: "start_time", id: "id", select: "*, start_time AS __t, id AS __id" },
    query(a, ["cursor"]),
    limit,
  );
  return { data: rows.map((r) => observationRecord(r, fields, a.expandMetadataKeys)), meta: cursor ? { cursor } : {} };
}

function getObservation(db: Db, a: Args) {
  const [from, to] = timeWindow(a, 2160, "getObservation");
  const fields = observationFields(a);
  const row = db.get<ObservationRow>(
    `SELECT * FROM observations WHERE id = ? AND start_time >= ? AND start_time < ?${a.traceId ? " AND trace_id = ?" : ""}`,
    a.observationId, from, to, ...(a.traceId ? [a.traceId] : []),
  );
  if (!row) throw new ToolError(`Observation ${a.observationId} not found within the supplied period (${a.fromStartTime} to ${a.toStartTime}).`);
  return observationRecord(row, fields, a.expandMetadataKeys);
}

const RANGE_COLUMNS = ["promptVersion", "totalCost", "totalTokens", "latency", "timeToFirstToken"];
const BOOLEAN_COLUMNS = ["isRootObservation", "hasParentObservation"];

function getObservationFilterValues(db: Db, a: Args) {
  const where: string[] = [];
  const params: Param[] = [];
  if (a.fromStartTime) where.push("start_time >= ?"), params.push(new Date(a.fromStartTime).toISOString());
  if (a.toStartTime) where.push("start_time < ?"), params.push(new Date(a.toStartTime).toISOString());
  if (a.observationType) where.push("type = ?"), params.push(a.observationType);
  if (a.isRootObservation != null) where.push(`${IS_ROOT} = ?`), params.push(a.isRootObservation ? 1 : 0);
  if (a.hasParentObservation != null) where.push("(parent_observation_id IS NOT NULL) = ?"), params.push(a.hasParentObservation ? 1 : 0);
  const column: string = a.column;
  const e = OBSERVATION_COLUMNS[column].sql;
  const w = (more: string[] = []) => ([...where, ...more].length ? " WHERE " + [...where, ...more].join(" AND ") : "");
  if (RANGE_COLUMNS.includes(column)) {
    const r = db.get<{ min: number; max: number; avg: number; count: number }>(
      `SELECT MIN(${e}) AS min, MAX(${e}) AS max, AVG(${e}) AS avg, COUNT(${e}) AS count FROM observations${w()}`, ...params)!;
    return { type: "RANGE", column, range: r.count ? r : null, meta: {} };
  }
  let offset: unknown = 0;
  if (a.cursor) {
    try {
      offset = JSON.parse(atob(a.cursor)).offset;
    } catch {
      offset = undefined;
    }
    if (!Number.isInteger(offset) || (offset as number) < 0) throw new ToolError("Validation failed: cursor: Invalid cursor");
  }
  const rows = column === "tags"
    ? db.all<{ value: unknown }>(
        `SELECT DISTINCT j.value AS value FROM observations, json_each(observations.tags) j${w()} ORDER BY j.value LIMIT ? OFFSET ?`,
        ...params, a.limit + 1, offset as number)
    : db.all<{ value: unknown; count: number }>(
        `SELECT ${e} AS value, COUNT(*) AS count FROM observations${w([`${e} IS NOT NULL`, `${e} != ''`])}
         GROUP BY 1 ORDER BY count DESC, value LIMIT ? OFFSET ?`,
        ...params, a.limit + 1, offset as number);
  const more = rows.length > a.limit;
  if (more) rows.length = a.limit;
  const values = BOOLEAN_COLUMNS.includes(column) ? rows.map((r) => ({ ...r, value: r.value === 1 })) : rows;
  return { type: "VALUES", column, values, meta: more ? { cursor: btoa(JSON.stringify({ offset: (offset as number) + a.limit })) } : {} };
}

// ---------------------------------------------------------------- scores

const ALL_SCORE_FIELDS = new Set(["core", "details", "subject", "annotation"]);

function mcpListScores(db: Db, a: Args) {
  const extra: ExtraWhere = { where: [], params: [] };
  const anyOf = (column: string, values: Param[] | undefined) => {
    if (values?.length) extra.where.push(`${column} IN (${placeholders(values)})`), extra.params.push(...values);
  };
  anyOf("id", a.scoreIds);
  anyOf("author_user_id", a.authorUserId);
  const dataType: string | undefined = a.dataType?.length === 1 ? a.dataType[0] : undefined;
  if (a.value?.length) {
    if (!dataType || !["NUMERIC", "BOOLEAN", "CATEGORICAL"].includes(dataType))
      throw new ToolError("Validation failed: : value filter requires a single dataType from: NUMERIC, BOOLEAN, CATEGORICAL");
    if (dataType === "CATEGORICAL") anyOf("string_value", a.value);
    else anyOf("value", (a.value as string[]).map((v) => (dataType === "BOOLEAN" ? Number(/^(true|1)$/i.test(v)) : Number(v))));
  }
  if (a.valueMin != null || a.valueMax != null) {
    if (dataType !== "NUMERIC") throw new ToolError('Validation failed: : valueMin and valueMax require dataType: ["NUMERIC"]');
    if (a.valueMin != null) extra.where.push("value >= ?"), extra.params.push(a.valueMin);
    if (a.valueMax != null) extra.where.push("value <= ?"), extra.params.push(a.valueMax);
  }
  const q = query(a, ["limit", "cursor", "name", "source", "dataType", "environment", "configId", "queueId", "traceId", "sessionId",
    "observationId", "experimentId", "fromTimestamp", "toTimestamp"]);
  q.set("fields", "details,subject,annotation");
  return listScores(db, q, extra);
}

function getScore(db: Db, a: Args) {
  const row = db.get("SELECT * FROM scores WHERE id = ?", a.scoreId);
  if (!row) throw new ToolError("Score not found");
  return formatScore(row, ALL_SCORE_FIELDS);
}

/** Langfuse's MCP tools take numbers for NUMERIC and BOOLEAN scores; "0.92" is refused. */
function mcpCreateScore(db: Db, s: Args, at = "") {
  if ((s.dataType === "NUMERIC" || s.dataType === "BOOLEAN") && typeof s.value !== "number")
    throw new ToolError(`Validation failed: ${at}value: Invalid input: expected number, received ${typeName(s.value)}`);
  try {
    return createScore(db, s, { source: s.source });
  } catch (e) {
    throw new ToolError(errorText(e, at));
  }
}

function batchCreateScores(db: Db, a: Args) {
  // All or nothing: Langfuse validates every score before creating any.
  return db.tx(() => ({
    data: (a.scores as Args[]).map((s, index) => ({ index, ...mcpCreateScore(db, s, `scores.${index}.`) })),
    errors: [],
  }));
}

// ---------------------------------------------------------------- datasets

function datasetById(db: Db, id: string) {
  const ds = db.get<Record<string, any>>("SELECT * FROM datasets WHERE id = ?", id);
  if (!ds)
    throw new ToolError(
      `Dataset(s) not found for project ${PROJECT.id}: ${id}. \`datasetId\` must be a dataset id, not a dataset name; ` +
        "if you have a name, list datasets to resolve it to an id first.",
    );
  return ds;
}

function upsertDatasetItem(db: Db, datasetId: string, item: Args) {
  return upsertItem(db, { ...item, datasetName: datasetById(db, datasetId).name });
}

function batchUpsertDatasetItems(db: Db, a: Args) {
  const data: unknown[] = [];
  (a.items as Args[]).forEach((item, i) => {
    try {
      data.push(upsertDatasetItem(db, a.datasetId, item));
    } catch (e) {
      throw new ToolError(`${errorText(e, `items.${i}.`)} (${i} of ${a.items.length} items were saved before this one; the rest were not processed)`);
    }
  });
  return { data };
}

function listDatasetItems(db: Db, a: Args) {
  if (a.version != null)
    throw new ToolError("langfuse-lite does not keep dataset item versions: omit `version` to list the current items. Versions are available after `langfuse-lite push` to a full Langfuse.");
  return listItems(db, query(a, ["datasetId", "sourceTraceId", "sourceObservationId", "page", "limit"]));
}

// ---------------------------------------------------------------- the tools

const HANDLERS: Record<string, (db: Db, args: Args) => unknown> = {
  listObservations,
  getObservation,
  getObservationFieldSchema: () => fieldSchema,
  getObservationFilterSchema: () => filterSchema,
  getObservationFilterValues,

  listExperiments: (db, a) =>
    listExperiments(
      db,
      query(a, ["fields", "limit", "scoreLimit", "cursor", "fromStartTime", "toStartTime", ["id", "experimentId"], ["name", "experimentName"], "datasetId"]),
      experimentFilter(a.filter, EXPERIMENT_FILTERS),
    ),
  listExperimentItems: (db, a) =>
    listExperimentItems(
      db,
      query(a, ["fields", "limit", "scoreLimit", "cursor", "fromStartTime", "toStartTime", "experimentId", "experimentName", "experimentItemId", "datasetId"]),
      experimentFilter(a.filter, EXPERIMENT_ITEM_FILTERS),
    ),

  upsertDataset: (db, a) => upsertDataset(db, a),
  listDatasets: (db, a) => listDatasets(db, query(a, ["name", "page", "limit"])),
  getDataset: (db, a) => {
    const ds = db.get("SELECT * FROM datasets WHERE id = ?", a.datasetId);
    if (!ds) throw new ToolError("Dataset not found");
    return formatDataset(ds);
  },
  upsertDatasetItem: (db, { datasetId, projectId: _, ...item }) => upsertDatasetItem(db, datasetId, item),
  batchUpsertDatasetItems,
  listDatasetItems,
  getDatasetItem: (db, a) => {
    const item = db.get(`${ITEM_SELECT} WHERE i.id = ?`, a.datasetItemId);
    if (!item) throw new ToolError("Dataset item not found");
    return formatItem(item);
  },
  deleteDatasetItem: (db, a) => {
    if (!db.run("DELETE FROM dataset_items WHERE id = ?", a.datasetItemId).changes)
      throw new ToolError(`Dataset item with id ${a.datasetItemId} not found for project ${PROJECT.id}`);
    return { message: "Dataset item successfully deleted" };
  },

  listScores: mcpListScores,
  getScore,
  createScore: (db, a) => mcpCreateScore(db, a),
  batchCreateScores,

  getHealth: () => ({ status: "OK", version: LANGFUSE_VERSION }),
  listProjects: () => ({ projects: [{ id: PROJECT.id, name: PROJECT.name }] }),

  querySql: (db, a) => {
    const { rows, truncated } = readOnlySql(db, a.query, { pragmas: false, maxRows: 500 });
    return { rows, rowCount: rows.length, ...(truncated ? { truncated: true, note: "Only the first 500 rows are returned; aggregate or add a LIMIT." } : {}) };
  },
};

/** An error from the REST layer in the wording of Langfuse's tools. */
function errorText(e: unknown, at = ""): string {
  if (e instanceof ToolError) return e.message;
  if (e instanceof HttpError) {
    if (!Array.isArray(e.error)) return e.message;
    const issues = e.error as { path?: (string | number)[]; message: string }[];
    return `Validation failed: ${issues.map((i) => `${at}${(i.path ?? []).join(".")}: ${i.message}`).join(", ")}`;
  }
  return e instanceof Error ? e.message : String(e);
}

/** Runs one tool; the result is what `tools/call` returns. Exported for tests. */
export function callTool(db: Db, name: string, args: unknown) {
  const tool = MCP_TOOLS.find((t) => t.name === name)!;
  try {
    const result = HANDLERS[name](db, validated(tool, args));
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  } catch (e) {
    return { content: [{ type: "text", text: errorText(e) }], isError: true };
  }
}

// ---------------------------------------------------------------- JSON-RPC over HTTP

const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const INSTRUCTIONS =
  "langfuse-lite: a local Langfuse for tracing and experiments, one project in one SQLite file. " +
  "These tools are the Langfuse MCP server's, with the same names and arguments, for observations (traces), scores, datasets and experiments; " +
  "the same calls work against Langfuse Cloud or a self-hosted Langfuse. " +
  "A trace is the set of observations sharing a traceId: use listObservations with traceId to read one. " +
  "Not available locally: prompts, evaluators, annotation queues, dashboards, metrics and comments. " +
  "For aggregates use querySql, which exists only in langfuse-lite.";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const rpcError = (id: unknown, code: number, message: string, status = 200) =>
  json({ jsonrpc: "2.0", id: id ?? null, error: { code, message } }, status);

export async function handleMcp(db: Db, req: Request): Promise<Response> {
  let msg: any;
  try {
    msg = await req.json();
  } catch {
    return rpcError(null, -32700, "Parse error: the request body must be one JSON-RPC message", 400);
  }
  if (Array.isArray(msg)) return rpcError(null, -32600, "Invalid request: JSON-RPC batches are not supported; send one message per request", 400);
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return rpcError(null, -32600, "Invalid request: expected a JSON-RPC 2.0 message", 400);
  // Notifications and responses from the client need no answer.
  if (typeof msg.method !== "string" || msg.id === undefined) return new Response(null, { status: 202 });
  const result = (value: unknown) => json({ jsonrpc: "2.0", id: msg.id, result: value });
  switch (msg.method) {
    case "initialize": {
      const asked = msg.params?.protocolVersion;
      return result({
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[1],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "langfuse-lite", version: pkg.version },
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return result({});
    case "tools/list":
      return result({ tools: MCP_TOOLS });
    case "tools/call": {
      const name = msg.params?.name;
      if (typeof name !== "string" || !HANDLERS[name] || !MCP_TOOLS.some((t) => t.name === name))
        return rpcError(msg.id, -32602, `Unknown tool: ${name}`);
      return result(callTool(db, name, msg.params?.arguments));
    }
    default:
      return rpcError(msg.id, -32601, "Method not found");
  }
}
