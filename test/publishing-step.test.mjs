import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const flow = JSON.parse(readFileSync(new URL("../cinatra/oas.json", import.meta.url), "utf8"));
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const parts = flow.$referenced_components;
const { edit } = parts;
const metadata = edit.metadata.cinatra;
const input = (name) => edit.inputs.find(({ title }) => title === name);
const instructions = (node) => [node.data?.system, node.data?.user].join("\n");

const outgoing = (id) => flow.control_flow_connections.filter((edge) => edge.from_node.$component_ref === id);
const targets = (id) => outgoing(id).map((edge) => edge.to_node.$component_ref);
function assertSource(id, key, source, output = key) {
  const edges = flow.data_flow_connections.filter((edge) =>
    edge.destination_node.$component_ref === id && edge.destination_input === key);
  assert.deepEqual(edges.map((edge) => [edge.source_node.$component_ref, edge.source_output]),
    [[source, output]], `${id}.${key}`);
}

test("edit is the only publishing step and follows page review", () => {
  const publishers = Object.keys(parts).filter((id) => parts[id].metadata?.cinatra?.publishes === true);
  assert.deepEqual(publishers, ["edit"]);
  assert.ok(flow.nodes.some((node) => node.$component_ref === "edit"));
  assert.equal(edit.component_type, "ApiNode");
  assert.notEqual(metadata.requiresApproval, true);

  assert.deepEqual(targets("compose_change"), ["write_check_wrap"], "check before review");
  assert.deepEqual(targets("write_check_wrap"), ["write_check"], "check the wrapped post");
  assert.deepEqual(targets("write_check"), ["write_branch"], "route the verdict");
  assert.deepEqual(targets("page_review_gate"), ["edit"], "edit follows review");
  assert.deepEqual(parts.write_branch.branches, ["default", "write", "no_change", "page"], "declared branches");
  assert.deepEqual(parts.write_branch.mapping, {
    write: "write", no_change: "no_change", page: "page",
  }, "only known verdicts bypass refusal");
});

test("unchanged posts and refusals end without a site write", () => {
  for (const path of [
    ["emit_no_change", "end"],
    ["refuse_page", "page_refused", "end"],
    ["refuse_proposal", "proposal_refused", "end"],
  ]) {
    for (const [index, id] of path.entries()) {
      assert.deepEqual(targets(id), path.slice(index + 1, index + 2), `next step after ${id}`);
      assert.doesNotMatch(JSON.stringify(parts[id]), /wordpress_site_tool_write|ewpa\/update-post/, id);
    }
  }
});

test("the check compares proposed fields with the read and supplies the card status", () => {
  const wrap = parts.write_check_wrap;
  const check = parts.write_check;
  assert.equal(wrap.component_type, "PluginTemplateNode");
  assert.equal(check.component_type, "PluginExtractNode");
  assert.equal(check.llm_config, null);
  assert.equal(parts.write_branch.component_type, "BranchingNode");
  for (const key of ["postId", "instanceId", "instructions", "address", "postType", "status", "title", "content", "excerpt", "missingFields", "proposedFields"]) {
    const proposal = key === "proposedFields";
    assertSource(wrap.id, key, proposal ? "compose_change" : key === "instructions" ? "start" : "read_page");
    assert.deepEqual(wrap.inputs.find(({ title }) => title === key).default, ["title", "content", "excerpt", "proposedFields"].includes(key) ? undefined : key === "missingFields" ? ["status"] : "", `default for ${key}`);
    assert.ok(wrap.template.includes(`"${key}": {{ ${key} | tojson | replace('\`', '\\\\u0060') }}`), key);
  }
  assertSource(check.id, "text", wrap.id, "output");
  assertSource("write_branch", "verdict", check.id);
  assertSource("edit", "statusShown", check.id);
  assert.equal(input("statusShown").default, "");
  assert.ok(edit.data.user.includes("statusShown: {{ statusShown }}"));
  assertSource("edit", "proposedFields", check.id);
  assertSource("edit", "content", check.id, "contentBefore");
  assertSource("edit", "excerpt", check.id, "excerptBefore");
  const fields = check.outputs.find(({ title }) => title === "proposedFields");
  assert.deepEqual(fields.default, [], "empty checked list by default");
  assert.deepEqual(fields.json_schema.items, {
    type: "object",
    properties: { field: { type: "string" }, value: { type: "string" } },
    required: ["field", "value"],
    additionalProperties: false,
  });
  assert.deepEqual(input("proposedFields"), fields, "edit takes the checked list");
  const proposal = parts.compose_change.outputs.find(({ title }) => title === "proposedFields");
  assert.deepEqual(wrap.inputs.find(({ title }) => title === "proposedFields"),
    proposal, "the wrapper takes the proposal object");
});

test("end has defaults for skipped edits and every input has at most one source", () => {
  assert.deepEqual(Object.fromEntries(parts.end.outputs.map((entry) => [entry.title, entry.default])), {
    postId: "", instanceId: "", proposalId: "", changeSetId: "", changes: [], error: {},
  });
  const destinations = new Set();
  for (const edge of flow.data_flow_connections) {
    const key = `${edge.destination_node.$component_ref}.${edge.destination_input}`;
    assert.ok(!destinations.has(key), key);
    destinations.add(key);
  }
});

test("the early messages use the read IDs and the page refusal matches the start description", () => {
  for (const id of ["emit_no_change", "page_refused", "proposal_refused"]) {
    assert.equal(parts[id].component_type, "OutputMessageNode", id);
    for (const key of ["postId", "instanceId"]) assertSource(id, key, "read_page");
  }
  const sentence = "Pages can be read but cannot be edited by this agent.";
  const postType = parts.start.inputs.find(({ title }) => title === "postType");
  assert.ok(postType.description.toLowerCase().includes(sentence.toLowerCase()));
  assert.equal(parts.refuse_page.data.tool, "run_refuse");
  assert.equal(parts.refuse_page.data.input.sentence, sentence);
  assertSource("refuse_page", "cinatra_run_id", "start");
  const prefix = '{# {{ postId }} {{ instanceId }} #}{"postId":{{ postId | tojson }},"instanceId":{{ instanceId | tojson }},"changes":[]';
  assert.equal(parts.emit_no_change.message, prefix + "}");
  assert.equal(parts.page_refused.message,
    prefix + `,"error":{"code":"page_editing_unsupported","message":"${sentence}"}}`);
});

test("edit declares exactly the WordPress tools it names and the package consumes both", () => {
  const named = new Set(instructions(edit).match(/\bwordpress_site_\w+\b/g));
  assert.deepEqual([...metadata.tools].sort(), ["wordpress_site_tool_call", "wordpress_site_tool_write"]);
  assert.deepEqual(new Set(metadata.tools), named);
  for (const tool of metadata.tools) {
    assert.ok(pkg.cinatra.consumes.some(({ primitive }) => primitive === tool), tool);
  }
});

test("only edit has publish rows and each row reads a matching input", () => {
  assert.deepEqual(metadata.publishRows, [
    { label: "Post", input: "title" },
    { label: "Address", input: "address" },
    { label: "Status", input: "statusShown" },
    {
      kind: "list",
      label: "Fields to write",
      input: "proposedFields",
      columns: [
        { label: "Field", field: "field" },
        { label: "New value", field: "value" },
      ],
    },
  ]);
  assertSource("edit", "address", "read_page");
  assert.equal(input("address").default, "");
  assert.ok(edit.data.user.includes("address: {{ address }}"));
  for (const row of metadata.publishRows) {
    assert.ok(!["instanceId", "postId"].includes(row.input), row.label);
    const declaration = input(row.input);
    assert.ok(declaration, row.input);
    if (row.kind === "list") {
      assert.equal(declaration.type, "array");
      const { items } = declaration.json_schema;
      assert.equal(items.type, "object");
      for (const column of row.columns) {
        assert.deepEqual(items.properties[column.field], { type: "string" });
      }
    } else {
      assert.equal(declaration.type, "string");
    }
  }
  for (const [id, node] of Object.entries(parts)) {
    if (id !== "edit") assert.ok(!Object.hasOwn(node.metadata?.cinatra ?? {}, "publishRows"), id);
  }
});

test("other tool calls are read-only or explicitly unpublished", () => {
  assert.equal(parts.file_page.metadata.cinatra.publishes, false);
  for (const [id, node] of Object.entries(parts)) {
    if (id === "edit") continue;
    const config = node.metadata?.cinatra;
    assert.doesNotMatch(JSON.stringify(node.data ?? {}), /wordpress_site_tool_write/, id);
    if (node.data?.tool || config?.tools?.length || /wordpress_site_\w+/.test(instructions(node))) {
      assert.ok(config?.riskClass === "read_only" || config?.publishes === false, id);
    }
  }
});

test("a malformed proposal stops the run and reports the same reason", () => {
  const sentence = "The proposed change names a field twice or a field that cannot be changed, so nothing was saved.";
  assertSource("refuse_proposal", "cinatra_run_id", "start");
  assert.equal(parts.refuse_proposal.data.tool, "run_refuse", "refusal tool");
  for (const id of ["refuse_proposal", "proposal_refused"]) {
    assertSource(id, "refusal", "write_check");
    assert.equal(parts[id].inputs.find(({ title }) => title === "refusal").default, sentence);
  }
  assert.equal(parts.refuse_proposal.data.input.sentence, "{{ refusal }}");
  const prefix = parts.emit_no_change.message.slice(0, -1).replace(" #}", " {{ refusal }} #}");
  assert.equal(parts.proposal_refused.message, prefix +
    ',"error":{"code":"proposal_refused","message":{{ refusal | tojson }}}}');
});

test("a review remark must pass the same check before filing or editing", () => {
  const { lifecycle } = pkg.cinatra;
  assert.deepEqual(lifecycle.repairFindingsInput, { input: "instructions" }, "repair input");
  assert.ok(!Object.hasOwn(lifecycle, "regenerate"), "no separate regeneration");
  assertSource("compose_change", "instructions", "start");

  function reachableWithout(blocked) {
    const seen = new Set([flow.start_node.$component_ref]);
    for (const id of seen) {
      for (const next of targets(id)) if (next !== blocked) seen.add(next);
    }
    return seen;
  }

  for (const target of ["file_page", "edit"]) {
    assert.ok(reachableWithout().has(target), `${target} is reachable`);
    for (const step of ["write_check", "write_branch"]) {
      assert.ok(!reachableWithout(step).has(target), `${target} cannot bypass ${step}`);
    }
  }
});
