# Vendored from the Langfuse MCP server

Tool definitions (name, description, input schema, annotations) of the
21 tools langfuse-lite mirrors, out of the 114 the Langfuse MCP server
offers, and the answers of its two static observation schema tools. Taken
unchanged from `https://cloud.langfuse.com/api/public/mcp` (Langfuse 4.98.0, MCP server
langfuse 0.4.0-unstable) by `scripts/snapshot-mcp.sh`. Do not edit by hand:
re-run the script for a new Langfuse version.

- `tools.json`: what `tools/list` returned for the mirrored tools.
- `observation-field-schema.json`: the answer of `getObservationFieldSchema`.
- `observation-filter-schema.json`: the answer of `getObservationFilterSchema`.

Langfuse: https://github.com/langfuse/langfuse (MIT license outside `ee/`;
the license text is in `../LICENSE-langfuse`).
