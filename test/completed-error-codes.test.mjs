import { execFileSync } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const oas = JSON.parse(readFileSync(join(root, "cinatra", "oas.json"), "utf8"));
const parts = oas.$referenced_components;

const LLM_BRIDGE_PATH = "/api/llm-bridge";
const bridgeSteps = Object.values(parts).filter(
  (node) =>
    node.component_type === "ApiNode" &&
    typeof node.url === "string" &&
    node.url.endsWith(LLM_BRIDGE_PATH),
);

test("C2: the read step and the compose step list no completed code", () => {
  assert.deepEqual(
    bridgeSteps.map((node) => node.id).sort(),
    ["compose_change", "read_page"],
    "the flow has two model steps",
  );
  for (const node of bridgeSteps) {
    assert.equal(
      "completed_error_codes" in node.data,
      false,
      `${node.id} lists no completed code, so a failed ${node.id} ends the run failed`,
    );
  }
});

test("only a boolean true confirms the save (the text true is tried at the extractor only)", () => {
  const { edit, write_result_wrap: wrap, write_result: result } = parts;
  assert.deepEqual(edit.outputs, [
    { title: "success", type: "boolean", default: false },
    { title: "message", type: "string", default: "" },
  ]);
  assert.equal(wrap.component_type, "PluginTemplateNode");
  assert.equal(result.component_type, "PluginExtractNode");
  assert.equal(result.llm_config, null);
  const fallback = "The site did not confirm that it saved the change.";
  assert.deepEqual(Object.fromEntries(result.outputs.map((o) => [o.title, o.default])),
    { changes: [], proposalId: "", changeSetId: "", error: { code: "call_failed", message: fallback } });
  const changes = [{ field: "title", before: "Old", after: "New`" }];
  const proposalId = "wp-42-ab123456";
  const defaults = Object.fromEntries(wrap.inputs.map(x => [x.title, x.default]));
  const query = "{" + Object.entries(result.output_values).map(([k, v]) => `${k}: (${v})`).join(",") + "}";
  for (const answer of [{ success: true }, { success: false, message: "Site `error`" },
    { success: false }, { success: "true" }, {}]) {
    const data = { ...defaults, changes, proposalId, ...answer };
    const input = wrap.template.replace(/{#[\s\S]*?#}/g, "")
      .replace(/{{ (\w+) \| tojson \| replace\('`', '\\\\u0060'\) }}/g, (_, key) =>
        JSON.stringify(data[key]).replaceAll("`", "\\u0060"));
    assert.ok(!input.includes("`"));
    const actual = JSON.parse(execFileSync("jq", [query], { input, encoding: "utf8" }));
    assert.deepEqual(actual, answer.success === true
      ? { changes, proposalId, changeSetId: "", error: {} }
      : { changes: [], proposalId: "", changeSetId: "", error: { code: "call_failed", message: answer.message || fallback } });
  }
});
