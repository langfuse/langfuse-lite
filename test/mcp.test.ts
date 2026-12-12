// bun test: the MCP endpoint end to end on a temporary database. The tool
// definitions are Langfuse's (vendor/langfuse-mcp); these tests check that lite
// answers them in Langfuse's shapes, as recorded from the Langfuse MCP server.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db";
import { MCP_TOOLS } from "../src/mcp";
import { migrate } from "../src/schema";
import { serve, type Server } from "../src/server";

let dir: string;
let db: Db;
let server: Server;

const rpc = async (method: string, params?: unknown, headers: Record<string, string> = {}) => {
  const res = await fetch(server.url + "/api/public/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};
/** Calls a tool and returns its parsed result, or `{ error }` with the text of a failed call. */
const tool = async (name: string, args: Record<string, unknown> = {}): Promise<any> => {
  const { body } = await rpc("tools/call", { name, arguments: args });
  if (body.error) return { rpcError: body.error };
  const text = body.result.content[0].text;
  return body.result.isError ? { error: text } : JSON.parse(text);
};

const NOW = Date.now();
const at = (ms: number) => String(BigInt(NOW + ms) * 1_000_000n);
const FROM = new Date(NOW - 3_600_000).toISOString();
const TO = new Date(NOW + 3_600_000).toISOString();
const WINDOW = { fromStartTime: FROM, toStartTime: TO };
const attr = (key: string, value: string | number) =>
  ({ key, value: typeof value === "number" ? { intValue: String(value) } : { stringValue: value } });
const TRACE = "a1".repeat(16);

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "langfuse-lite-mcp-"));
  db = await openDb(join(dir, "lite.db"));
  migrate(db);
  server = await serve(db, { host: "127.0.0.1", port: 0 });
  const span = (id: string, parent: string | null, name: string, start: number, end: number, attributes: unknown[], status?: unknown) => ({
    traceId: TRACE, spanId: id, ...(parent ? { parentSpanId: parent } : {}), name,
    startTimeUnixNano: at(start), endTimeUnixNano: at(end), attributes, ...(status ? { status } : {}),
  });
  const spans = [
    span("0000000000000001", null, "support-agent", 0, 1200, [
      attr("langfuse.observation.type", "agent"), attr("langfuse.trace.name", "support"), attr("user.id", "user-1"),
      attr("session.id", "session-1"), attr("langfuse.observation.metadata.team", "billing"),
      attr("langfuse.observation.metadata.retries", 3), attr("langfuse.observation.metadata.notes", "n".repeat(300)),
      attr("langfuse.observation.input", "Where is my refund?"), attr("langfuse.observation.output", "It is on its way."),
    ]),
    span("0000000000000002", "0000000000000001", "plan", 100, 560, [
      attr("gen_ai.operation.name", "chat"), attr("gen_ai.request.model", "gpt-4o"),
      attr("gen_ai.usage.input_tokens", 1000), attr("gen_ai.usage.output_tokens", 100),
    ]),
    span("0000000000000003", "0000000000000001", "lookup_order", 600, 700, [attr("langfuse.observation.type", "tool")], { code: 2, message: "order not found" }),
    // An experiment item, for the experiment tools.
    { ...span("0000000000000004", null, "experiment-item-run", 2000, 2050, [
      attr("langfuse.observation.type", "span"), attr("langfuse.environment", "sdk-experiment"),
      attr("langfuse.experiment.id", "exp-1"), attr("langfuse.experiment.name", "capitals v1"),
      attr("langfuse.experiment.item.id", "item-1"), attr("langfuse.observation.output", JSON.stringify("Paris")),
    ]), traceId: "b2".repeat(16) },
  ];
  const res = await fetch(server.url + "/api/public/otel/v1/traces", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ resourceSpans: [{ resource: { attributes: [] }, scopeSpans: [{ scope: { name: "langfuse-sdk" }, spans }] }] }),
  });
  expect(res.status).toBe(200);
});
afterAll(async () => {
  await server.stop();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("protocol", () => {
  test("initialize, ping and tools/list answer as plain JSON; only POST is allowed", async () => {
    const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    expect(init.body.result).toMatchObject({
      protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "langfuse-lite" },
    });
    expect((await rpc("initialize", { protocolVersion: "1999-01-01" })).body.result.protocolVersion).toBe("2025-06-18");
    expect((await rpc("ping")).body).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
    const list = await rpc("tools/list");
    expect(list.body.result.tools.map((t: any) => t.name)).toEqual(MCP_TOOLS.map((t) => t.name));
    const get = await fetch(server.url + "/api/public/mcp");
    expect([get.status, get.headers.get("allow")]).toEqual([405, "POST"]);
  });

  test("notifications get 202; unknown methods, unknown tools and bad bodies get JSON-RPC errors", async () => {
    const note = await fetch(server.url + "/api/public/mcp", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    expect([note.status, await note.text()]).toEqual([202, ""]);
    expect((await rpc("resources/list")).body.error).toEqual({ code: -32601, message: "Method not found" });
    expect((await rpc("tools/call", { name: "listPrompts", arguments: {} })).body.error).toEqual({ code: -32602, message: "Unknown tool: listPrompts" });
    const bad = await fetch(server.url + "/api/public/mcp", { method: "POST", body: "{" });
    expect([bad.status, (await bad.json()).error.code]).toEqual([400, -32700]);
    const batch = await fetch(server.url + "/api/public/mcp", { method: "POST", body: "[]" });
    expect([batch.status, (await batch.json()).error.code]).toEqual([400, -32600]);
  });

  test("a web page on another site cannot call tools", async () => {
    const res = await rpc("tools/list", undefined, { origin: "https://evil.example" });
    expect(res.status).toBe(403);
  });
});

describe("mirrored tool definitions", () => {
  const vendored = JSON.parse(readFileSync(join(import.meta.dir, "../vendor/langfuse-mcp/tools.json"), "utf8"));

  test("every vendored Langfuse tool is served, with only projectId relaxed; querySql is the one addition", () => {
    expect(MCP_TOOLS.map((t) => t.name)).toEqual([...vendored.map((t: any) => t.name), "querySql"]);
    for (const original of vendored) {
      const served: any = MCP_TOOLS.find((t) => t.name === original.name)!;
      expect(served.description).toBe(original.description);
      expect(served.annotations).toEqual(original.annotations);
      const strip = (schema: any) => {
        const s = structuredClone(schema);
        if (s.properties?.projectId) delete s.properties.projectId.description;
        s.required = (s.required ?? []).filter((k: string) => k !== "projectId");
        return s;
      };
      expect(strip(served.inputSchema)).toEqual(strip(original.inputSchema));
      expect(served.inputSchema.required ?? []).not.toContain("projectId");
    }
  });

  test("every tool can be called: valid minimal arguments never hit a missing handler", async () => {
    for (const t of MCP_TOOLS) {
      const res = await rpc("tools/call", { name: t.name, arguments: {} });
      expect(res.body.error).toBeUndefined();
      expect(typeof res.body.result.content[0].text).toBe("string");
    }
  });
});

describe("observations", () => {
  test("listObservations returns Langfuse's compact default fields and pages by cursor", async () => {
    const first = await tool("listObservations", { ...WINDOW, traceId: TRACE, limit: 2, projectId: "anything" });
    expect(first.data).toHaveLength(2);
    expect(Object.keys(first.data[0])).toEqual([
      "id", "traceId", "startTime", "endTime", "parentObservationId", "type", "name", "level", "statusMessage",
      "isRootObservation", "providedModelName", "latency",
    ]);
    expect(first.data[0]).toMatchObject({ name: "lookup_order", type: "TOOL", level: "ERROR", statusMessage: "order not found", isRootObservation: false });
    const second = await tool("listObservations", { ...WINDOW, traceId: TRACE, limit: 2, cursor: first.meta.cursor });
    expect(second.data.map((o: any) => o.name)).toEqual(["support-agent"]);
    expect(second.meta).toEqual({});
  });

  test("fields select single fields or everything; metadata is cut to 200 characters unless expanded", async () => {
    const some = await tool("listObservations", { ...WINDOW, name: "support-agent", fields: ["id", "metadata", "input"] });
    expect(Object.keys(some.data[0])).toEqual(["id", "metadata", "input"]);
    expect(some.data[0].metadata).toMatchObject({ team: "billing", retries: 3 });
    expect(some.data[0].metadata.notes).toHaveLength(200);
    const full = await tool("getObservation", { ...WINDOW, observationId: "0000000000000001", fields: ["metadata"], expandMetadataKeys: ["notes"] });
    expect(full.metadata.notes).toHaveLength(300);
    const all = await tool("getObservation", { ...WINDOW, observationId: "0000000000000002", fields: ["*"] });
    expect(all).toMatchObject({
      type: "GENERATION", providedModelName: "gpt-4o", usageDetails: { input: 1000, output: 100, total: 1100 },
      traceName: null, tags: [], release: "", isRootObservation: false,
    });
    // Trace-level attributes sit on the observation that set them.
    expect(await tool("getObservation", { ...WINDOW, observationId: "0000000000000001", fields: ["traceName", "userId", "sessionId"] })).toEqual({
      traceName: "support", userId: "user-1", sessionId: "session-1",
    });
    expect(all.totalCost).toBeCloseTo(0.0035, 10);
    expect(all.latency).toBeCloseTo(0.46, 5);
    const fieldSchema = await tool("getObservationFieldSchema");
    expect(Object.keys(all)).toEqual(Object.keys(fieldSchema.fields));
    expect((await tool("listObservations", { ...WINDOW, fields: ["nope"] })).error).toBe(
      'Validation failed: fields: Invalid observation field "nope". Call getObservationFieldSchema for accepted fields.');
  });

  test("the time window is required and limited as in Langfuse", async () => {
    expect((await tool("listObservations", { limit: 1 })).error).toBe(
      "Validation failed: fromStartTime: Invalid ISO datetime, toStartTime: Invalid ISO datetime");
    const wide = await tool("listObservations", { fromStartTime: "2026-01-01T00:00:00Z", toStartTime: "2026-01-15T00:00:01Z" });
    expect(wide.error).toStartWith("listObservations requires fromStartTime before toStartTime with a maximum range of 14 days (336 elapsed hours).");
    expect((await tool("listObservations", { fromStartTime: "2026-01-01T00:00:00Z", toStartTime: "2026-01-15T00:00:00Z" })).data).toEqual([]);
    expect((await tool("getObservation", { ...WINDOW, observationId: "nope" })).error).toBe(
      `Observation nope not found within the supplied period (${FROM} to ${TO}).`);
  });

  test("filters: every type of the filter schema, and Langfuse's validation messages", async () => {
    const names = async (filter: unknown[], extra: Record<string, unknown> = {}) =>
      (await tool("listObservations", { ...WINDOW, traceId: TRACE, filter, ...extra })).data?.map((o: any) => o.name).sort();
    expect(await names([{ column: "totalCost", operator: ">", value: 0.001 }])).toEqual(["plan"]);
    expect(await names([{ column: "name", operator: "any of", value: ["plan", "lookup_order"] }])).toEqual(["lookup_order", "plan"]);
    expect(await names([{ column: "name", operator: "none of", value: ["plan"] }])).toEqual(["lookup_order", "support-agent"]);
    expect(await names([{ column: "statusMessage", operator: "contains", value: "not found" }])).toEqual(["lookup_order"]);
    expect(await names([{ column: "statusMessage", operator: "starts with", value: "order" }])).toEqual(["lookup_order"]);
    expect(await names([{ column: "statusMessage", operator: "ends with", value: "found" }])).toEqual(["lookup_order"]);
    expect(await names([{ column: "statusMessage", operator: "contains", value: "NOT FOUND" }])).toEqual([]);
    expect(await names([{ column: "userId", operator: "is not empty", value: "" }])).toEqual(["support-agent"]);
    expect(await names([{ column: "input", operator: "matches", value: "REFUND" }])).toEqual(["support-agent"]);
    expect(await names([{ column: "metadata", key: "team", operator: "=", value: "billing" }])).toEqual(["support-agent"]);
    expect(await names([{ column: "metadata", key: "team", operator: "is not set", value: "" }])).toEqual(["lookup_order", "plan"]);
    expect(await names([{ type: "numberObject", column: "metadata", key: "retries", operator: ">", value: 2 }])).toEqual(["support-agent"]);
    expect(await names([{ column: "hasParentObservation", operator: "=", value: false }])).toEqual(["support-agent"]);
    expect(await names([{ column: "latency", operator: ">=", value: 1 }])).toEqual(["support-agent"]);
    expect(await names([{ column: "endTime", operator: "<", value: new Date(NOW + 650).toISOString() }])).toEqual(["plan"]);
    expect(await names([{ column: "tags", operator: "any of", value: ["x"] }])).toEqual([]);
    expect(await names([{ column: "tags", operator: "none of", value: ["x"] }])).toHaveLength(3);
    // Empty lists are valid: nothing is "any of" them.
    expect(await names([{ column: "tags", operator: "any of", value: [] }])).toEqual([]);
    expect(await names([{ column: "tags", operator: "none of", value: [] }])).toHaveLength(3);
    expect(await names([{ column: "tags", operator: "all of", value: [] }])).toHaveLength(3);
    expect(await names([{ column: "name", operator: "any of", value: [] }])).toEqual([]);
    expect(await names([], { isRootObservation: true })).toEqual(["support-agent"]);
    expect(await names([{ column: "level", operator: "any of", value: ["ERROR"] }, { column: "type", operator: "any of", value: ["TOOL"] }])).toEqual(["lookup_order"]);

    const error = async (filter: unknown) => (await tool("listObservations", { ...WINDOW, filter: [filter] })).error;
    expect(await error({ column: "nope", operator: "=", value: 1 })).toBe(
      'Validation failed: filter.0.column: Invalid observation filter column "nope". Call getObservationFilterSchema for accepted columns.');
    expect(await error({ column: "name", operator: "=", value: "x" })).toBe(
      'Validation failed: filter.0.operator: Invalid option: expected one of "any of"|"none of", filter.0.value: Invalid input: expected array, received string');
    expect(await error({ column: "metadata", operator: "=", value: "x" })).toContain("filter.0.key");
  });

  test("every column of the filter schema compiles to SQL", async () => {
    const schema = await tool("getObservationFilterSchema");
    const sample: Record<string, unknown> = {
      string: "x", stringOptions: ["x"], arrayOptions: ["x"], number: 1, numberObject: 1, stringObject: "x", boolean: true,
      datetime: new Date(NOW).toISOString(),
    };
    for (const [column, spec] of Object.entries<any>(schema.columns))
      for (const type of spec.types)
        for (const operator of type.operators) {
          const res = await tool("listObservations", { ...WINDOW, filter: [{ column, operator, value: sample[type.type], type: type.type, key: "team" }] });
          expect({ column, operator, error: res.error ?? res.rpcError }).toEqual({ column, operator, error: undefined });
        }
  });

  test("getObservationFilterValues lists values with counts, ranges for numbers, and pages", async () => {
    const types = await tool("getObservationFilterValues", { column: "type", ...WINDOW, limit: 2 });
    expect(types).toMatchObject({ type: "VALUES", column: "type" });
    expect(types.values).toHaveLength(2);
    expect(types.meta.cursor).toBe(btoa(JSON.stringify({ offset: 2 })));
    const rest = await tool("getObservationFilterValues", { column: "type", ...WINDOW, limit: 2, cursor: types.meta.cursor });
    expect([...types.values, ...rest.values].map((v: any) => v.value).sort()).toEqual(["AGENT", "GENERATION", "SPAN", "TOOL"]);
    expect(rest.meta).toEqual({});
    for (const cursor of ["not base64!", btoa("{}"), btoa(JSON.stringify({ offset: -1 }))])
      expect((await tool("getObservationFilterValues", { column: "type", cursor })).error).toBe("Validation failed: cursor: Invalid cursor");
    expect(await tool("getObservationFilterValues", { column: "isRootObservation" })).toEqual({
      type: "VALUES", column: "isRootObservation", values: [{ value: false, count: 2 }, { value: true, count: 2 }], meta: {},
    });
    const cost = await tool("getObservationFilterValues", { column: "totalCost" });
    expect(cost).toMatchObject({ type: "RANGE", column: "totalCost", range: { count: 1 }, meta: {} });
    expect(cost.range.max).toBeCloseTo(0.0035, 10);
    expect(await tool("getObservationFilterValues", { column: "promptVersion" })).toEqual({ type: "RANGE", column: "promptVersion", range: null, meta: {} });
    expect(await tool("getObservationFilterValues", { column: "tags" })).toEqual({ type: "VALUES", column: "tags", values: [], meta: {} });
    expect(await tool("getObservationFilterValues", { column: "version" })).toMatchObject({ values: [] });
  });
});

describe("scores", () => {
  test("create, batch create, get and list with Langfuse's shapes and checks", async () => {
    expect(await tool("createScore", { id: "s1", name: "quality", traceId: TRACE, value: 0.5, comment: "ok" })).toEqual({ id: "s1" });
    expect((await tool("createScore", { name: "quality", value: 0.5 })).error).toStartWith("Validation failed: : Provide exactly one of the following");
    expect((await tool("createScore", { name: "quality", traceId: TRACE, value: "0.5", dataType: "NUMERIC" })).error).toBe(
      "Validation failed: value: Invalid input: expected number, received string");
    expect(await tool("batchCreateScores", { scores: [
      { id: "s2", name: "label", traceId: TRACE, observationId: "0000000000000002", value: "good" },
      { id: "s3", name: "passed", sessionId: "session-1", value: 1, dataType: "BOOLEAN" },
    ] })).toEqual({ data: [{ index: 0, id: "s2" }, { index: 1, id: "s3" }], errors: [] });
    // One invalid score rejects the whole batch.
    const rejected = await tool("batchCreateScores", { scores: [{ id: "s4", name: "x", traceId: TRACE, value: 1 }, { name: "x", value: 1 }] });
    expect(rejected.error).toStartWith("Validation failed: scores.1.: Provide exactly one");
    expect((await tool("getScore", { scoreId: "s4" })).error).toBe("Score not found");

    const s3 = await tool("getScore", { scoreId: "s3" });
    expect(Object.keys(s3)).toEqual([
      "id", "projectId", "name", "source", "timestamp", "environment", "createdAt", "updatedAt", "comment", "configId",
      "metadata", "authorUserId", "queueId", "subject", "dataType", "value",
    ]);
    expect(s3).toMatchObject({ subject: { kind: "session", id: "session-1" }, dataType: "BOOLEAN", value: true, source: "API" });

    const ids = async (args: Record<string, unknown>) => (await tool("listScores", args)).data.map((s: any) => s.id).sort();
    expect(await ids({})).toEqual(["s1", "s2", "s3"]);
    expect(await ids({ name: ["quality", "label"] })).toEqual(["s1", "s2"]);
    expect(await ids({ scoreIds: ["s2"] })).toEqual(["s2"]);
    expect(await ids({ traceId: [TRACE], observationId: ["0000000000000002"] })).toEqual(["s2"]);
    expect(await ids({ dataType: ["NUMERIC"], valueMin: 0.4, valueMax: 0.6 })).toEqual(["s1"]);
    expect(await ids({ dataType: ["NUMERIC"], valueMin: 0.6 })).toEqual([]);
    expect(await ids({ dataType: ["CATEGORICAL"], value: ["good"] })).toEqual(["s2"]);
    expect(await ids({ dataType: ["BOOLEAN"], value: ["true"] })).toEqual(["s3"]);
    expect((await tool("listScores", { value: ["1"] })).error).toBe(
      "Validation failed: : value filter requires a single dataType from: NUMERIC, BOOLEAN, CATEGORICAL");
    expect((await tool("listScores", { observationId: ["x"] })).error).toBe(
      "Validation failed: : observationId filter requires traceId — observation IDs are scoped to a trace");
    const paged = await tool("listScores", { limit: 2 });
    expect(paged.meta).toMatchObject({ limit: 2 });
    expect((await tool("listScores", { limit: 2, cursor: paged.meta.cursor })).data).toHaveLength(1);
  });
});

describe("datasets", () => {
  test("datasets and items by id, as in Langfuse's tools", async () => {
    const ds = await tool("upsertDataset", { name: "capitals", description: "d", metadata: { a: 1 } });
    expect(Object.keys(ds)).toEqual(["id", "projectId", "name", "description", "metadata", "inputSchema", "expectedOutputSchema", "createdAt", "updatedAt"]);
    expect(await tool("getDataset", { datasetId: ds.id })).toEqual(ds);
    expect((await tool("getDataset", { datasetId: "capitals" })).error).toBe("Dataset not found");
    expect((await tool("listDatasets", { name: "capitals" })).meta).toEqual({ page: 1, limit: 50, totalItems: 1, totalPages: 1 });
    expect((await tool("listDatasets", { name: "nope" })).data).toEqual([]);
    // An id renames an existing dataset or creates one with that id.
    expect(await tool("upsertDataset", { id: ds.id, name: "capitals-2" })).toMatchObject({ id: ds.id, name: "capitals-2", description: "d" });
    expect(await tool("upsertDataset", { id: "my-id", name: "other" })).toMatchObject({ id: "my-id", name: "other", metadata: null });

    const item = await tool("upsertDatasetItem", { datasetId: ds.id, id: "i1", input: { q: "France" }, expectedOutput: "Paris", metadata: { k: "v" } });
    expect(item).toMatchObject({ id: "i1", datasetId: ds.id, datasetName: "capitals-2", status: "ACTIVE", input: { q: "France" }, expectedOutput: "Paris" });
    // Omitted fields keep their value; null clears.
    expect(await tool("upsertDatasetItem", { datasetId: ds.id, id: "i1", metadata: { k: "w" } })).toMatchObject({ expectedOutput: "Paris", metadata: { k: "w" } });
    expect(await tool("upsertDatasetItem", { datasetId: ds.id, id: "i1", expectedOutput: null })).toMatchObject({ expectedOutput: null, input: { q: "France" } });
    expect((await tool("upsertDatasetItem", { datasetId: "capitals-2", input: 1 })).error).toBe(
      "Dataset(s) not found for project local: capitals-2. `datasetId` must be a dataset id, not a dataset name; if you have a name, list datasets to resolve it to an id first.");

    const batch = await tool("batchUpsertDatasetItems", { datasetId: ds.id, items: [{ id: "i2", input: 1 }, { id: "i3", input: 2, status: "ARCHIVED" }] });
    expect(batch.data.map((i: any) => [i.id, i.status, i.metadata])).toEqual([["i2", "ACTIVE", null], ["i3", "ARCHIVED", null]]);
    // Not atomic: items before the failing one stay.
    const failed = await tool("batchUpsertDatasetItems", { datasetId: "my-id", items: [{ id: "i4", input: 1 }, { id: "i1", input: 2 }] });
    expect(failed.error).toContain("items.1.");
    expect(await tool("getDatasetItem", { datasetItemId: "i4" })).toMatchObject({ datasetId: "my-id" });

    const list = await tool("listDatasetItems", { datasetId: ds.id, limit: 2 });
    expect(list.meta).toEqual({ page: 1, limit: 2, totalItems: 3, totalPages: 2 });
    expect((await tool("listDatasetItems", { datasetId: ds.id, version: "2026-01-01T00:00:00Z" })).error).toContain("does not keep dataset item versions");
    expect(await tool("deleteDatasetItem", { datasetItemId: "i3" })).toEqual({ message: "Dataset item successfully deleted" });
    expect((await tool("deleteDatasetItem", { datasetItemId: "i3" })).error).toBe("Dataset item with id i3 not found for project local");
    expect((await tool("getDatasetItem", { datasetItemId: "i3" })).error).toBe("Dataset item not found");
  });
});

describe("experiments", () => {
  test("experiments and their items, filtered by arrays and by filter objects", async () => {
    await tool("createScore", { id: "run-score", name: "accuracy", datasetRunId: "exp-1", value: 1 });
    await tool("createScore", { id: "item-score", name: "exact", traceId: "b2".repeat(16), observationId: "0000000000000004", value: 1 });
    const exps = await tool("listExperiments", { fromStartTime: FROM, fields: ["core", "scores"] });
    expect(exps.data).toHaveLength(1);
    expect(exps.data[0]).toMatchObject({ id: "exp-1", name: "capitals v1", itemCount: 1, datasetId: null });
    expect(exps.data[0].scores.map((s: any) => s.name)).toEqual(["accuracy"]);
    expect((await tool("listExperiments", { fromStartTime: FROM, name: ["capitals v1"], id: ["exp-1"] })).data).toHaveLength(1);
    expect((await tool("listExperiments", { fromStartTime: FROM, name: ["other"] })).data).toEqual([]);
    const filtered = (filter: unknown) => tool("listExperiments", { fromStartTime: FROM, filter: [filter] });
    expect((await filtered({ column: "name", operator: "contains", value: "capitals", type: "string" })).data).toHaveLength(1);
    expect((await filtered({ column: "name", operator: "any of", value: ["x"], type: "stringOptions" })).data).toEqual([]);
    expect((await filtered({ column: "nope", operator: "=", value: "x", type: "string" })).error).toBe(
      'Validation failed: filter.0.column: Invalid option: expected one of "id"|"name"|"datasetId"');
    expect((await tool("listExperiments", {})).error).toBe("Validation failed: fromStartTime: Invalid ISO datetime");

    const items = await tool("listExperimentItems", { fromStartTime: FROM, experimentId: ["exp-1"], fields: ["core", "io", "scores"] });
    expect(items.data).toHaveLength(1);
    expect(items.data[0]).toMatchObject({ experimentId: "exp-1", experimentItemId: "item-1", output: '"Paris"' });
    expect(items.data[0].scores.map((s: any) => s.name)).toEqual(["exact"]);
    expect((await tool("listExperimentItems", { fromStartTime: FROM, filter: [{ column: "experimentName", operator: "starts with", value: "cap", type: "string" }] })).data).toHaveLength(1);
  });
});

describe("project and querySql", () => {
  test("health and the single project", async () => {
    expect(await tool("getHealth")).toMatchObject({ status: "OK" });
    expect(await tool("listProjects")).toEqual({ projects: [{ id: "local", name: "langfuse-lite" }] });
  });

  test("arguments are validated against Langfuse's schemas", async () => {
    expect((await tool("listDatasets", { limit: "x" })).error).toBe("Validation failed: limit: Invalid input: expected number, received string");
    expect((await tool("listDatasets", { limit: 101 })).error).toContain("limit: Too big");
    expect((await tool("listDatasets", { nope: 1 })).error).toBe('Validation failed: : Unrecognized key: "nope"');
    expect((await tool("listObservations", { ...WINDOW, type: "TRACE" })).error).toContain('type: Invalid option: expected one of "SPAN"|"EVENT"');
    expect((await tool("getDataset", {})).error).toBe("Validation failed: datasetId: Invalid input: expected string, received undefined");
  });

  test("querySql reads, cannot write, and caps rows", async () => {
    const res = await tool("querySql", { query: "SELECT type, COUNT(*) AS n FROM observations GROUP BY type ORDER BY type;" });
    expect(res).toEqual({ rows: [{ type: "AGENT", n: 1 }, { type: "GENERATION", n: 1 }, { type: "SPAN", n: 1 }, { type: "TOOL", n: 1 }], rowCount: 4 });
    expect((await tool("querySql", { query: "PRAGMA table_info(scores)" })).rows.length).toBeGreaterThan(5);
    for (const query of [
      "DELETE FROM observations", "WITH x AS (SELECT 1) DELETE FROM observations", "PRAGMA journal_mode = DELETE",
      "PRAGMA query_only = OFF", "ATTACH DATABASE '/tmp/x.db' AS x", "SELECT 1; DELETE FROM observations",
    ])
      expect((await tool("querySql", { query })).error).toBeString();
    expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM observations")!.n).toBe(4);
    // The server's connection still writes afterwards.
    expect(await tool("createScore", { id: "after-sql", name: "x", traceId: TRACE, value: 1 })).toEqual({ id: "after-sql" });
    const many = await tool("querySql", { query: "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 600) SELECT i FROM n" });
    expect(many).toMatchObject({ rowCount: 500, truncated: true });
    expect((await tool("querySql", { query: "SELECT * FROM traces" })).error).toContain("there is no traces table");
  });
});
