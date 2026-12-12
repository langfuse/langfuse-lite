#!/bin/sh
# Snapshot the tool definitions of the Langfuse MCP server that langfuse-lite
# mirrors, so the names, descriptions and input schemas are Langfuse's own.
#
#   LANGFUSE_SECRET_KEY=sk-lf-... LANGFUSE_PROJECT_ID=<id> scripts/snapshot-mcp.sh
#   scripts/snapshot-mcp.sh --check     # exit 1 if the committed snapshot is out of date
#
# Reads from $LANGFUSE_BASE_URL (default https://cloud.langfuse.com). Only reads:
# tools/list, and the two observation schema tools, whose answers are static.
# LANGFUSE_PROJECT_ID is needed with an organization key. Needs curl and node.
# Result: vendor/langfuse-mcp/ (committed). The list of mirrored tools is TOOLS
# below; a tool is added here once src/mcp.ts implements it.
set -eu
cd "$(dirname "$0")/.."
BASE="${LANGFUSE_BASE_URL:-https://cloud.langfuse.com}"
TOOLS="listObservations getObservation getObservationFieldSchema getObservationFilterSchema getObservationFilterValues
listExperiments listExperimentItems
upsertDataset listDatasets getDataset upsertDatasetItem batchUpsertDatasetItems listDatasetItems getDatasetItem deleteDatasetItem
listScores getScore createScore batchCreateScores
getHealth listProjects"
out=vendor/langfuse-mcp
[ "${1:-}" = "--check" ] && out=$(mktemp -d)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

rpc() { # rpc <method> <params json> <file>
  curl -sS --fail-with-body -m 60 -X POST "$BASE/api/public/mcp" \
    -H "authorization: Bearer ${LANGFUSE_SECRET_KEY:-sk-lf-unset}" \
    -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$1\",\"params\":$2}" > "$3"
}
project="${LANGFUSE_PROJECT_ID:+{\"projectId\":\"$LANGFUSE_PROJECT_ID\"\}}"
rpc initialize '{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"langfuse-lite-snapshot","version":"1"}}' "$work/init"
rpc tools/list '{}' "$work/tools"
rpc tools/call "{\"name\":\"getObservationFieldSchema\",\"arguments\":${project:-{\}}}" "$work/fields"
rpc tools/call "{\"name\":\"getObservationFilterSchema\",\"arguments\":${project:-{\}}}" "$work/filters"
rpc tools/call '{"name":"getHealth","arguments":{}}' "$work/health"

mkdir -p "$out"
node - "$work" "$out" "$BASE" $TOOLS <<'EOF'
const fs = require("node:fs");
const [work, out, base, ...names] = process.argv.slice(2);
// The server answers as JSON or as one server-sent event.
const read = (f) => {
  const text = fs.readFileSync(`${work}/${f}`, "utf8");
  const data = text.split("\n").filter((l) => l.startsWith("data: ")).map((l) => l.slice(6)).join("");
  const msg = JSON.parse(data || text);
  if (msg.error) throw new Error(`${f}: ${JSON.stringify(msg.error)}`);
  return msg.result;
};
const toolText = (f) => {
  const r = read(f);
  if (r.isError) throw new Error(`${f}: ${r.content[0].text}`);
  return JSON.parse(r.content[0].text);
};
const all = read("tools").tools;
const tools = names.map((n) => {
  const t = all.find((x) => x.name === n);
  if (!t) throw new Error(`the server has no tool named ${n}`);
  return t;
});
const write = (name, value) => fs.writeFileSync(`${out}/${name}`, JSON.stringify(value, null, 2) + "\n");
write("tools.json", tools);
write("observation-field-schema.json", toolText("fields"));
write("observation-filter-schema.json", toolText("filters"));
const version = toolText("health").version;
const server = read("init").serverInfo;
fs.writeFileSync(`${out}/VENDORED.md`, `# Vendored from the Langfuse MCP server

Tool definitions (name, description, input schema, annotations) of the
${tools.length} tools langfuse-lite mirrors, out of the ${all.length} the Langfuse MCP server
offers, and the answers of its two static observation schema tools. Taken
unchanged from \`${base}/api/public/mcp\` (Langfuse ${version}, MCP server
${server.name} ${server.version}) by \`scripts/snapshot-mcp.sh\`. Do not edit by hand:
re-run the script for a new Langfuse version.

- \`tools.json\`: what \`tools/list\` returned for the mirrored tools.
- \`observation-field-schema.json\`: the answer of \`getObservationFieldSchema\`.
- \`observation-filter-schema.json\`: the answer of \`getObservationFilterSchema\`.

Langfuse: https://github.com/langfuse/langfuse (MIT license outside \`ee/\`;
the license text is in \`../LICENSE-langfuse\`).
`);
console.log(`${out}: ${tools.length} of ${all.length} tools, Langfuse ${version}`);
EOF

if [ "${1:-}" = "--check" ]; then
  if diff -r -x VENDORED.md "$out" vendor/langfuse-mcp >/dev/null; then
    echo "vendor/langfuse-mcp is up to date"; rm -rf "$out"
  else
    diff -r -x VENDORED.md "$out" vendor/langfuse-mcp | head -40; rm -rf "$out"
    echo "vendor/langfuse-mcp differs from $BASE; run scripts/snapshot-mcp.sh" >&2; exit 1
  fi
fi
