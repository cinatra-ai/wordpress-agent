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

test("edit is the only publishing step and follows the write check after review", () => {
  const publishers = Object.keys(parts).filter((id) => parts[id].metadata?.cinatra?.publishes === true);
  assert.deepEqual(publishers, ["edit"]);
  assert.ok(flow.nodes.some((node) => node.$component_ref === "edit"));
  assert.equal(edit.component_type, "ApiNode");
  assert.notEqual(metadata.requiresApproval, true);

  const incoming = flow.control_flow_connections.filter((edge) => edge.to_node.$component_ref === "edit");
  assert.deepEqual(incoming.map((edge) => edge.from_node.$component_ref), ["write_branch"]);
  assert.deepEqual(targets("page_review_gate"), ["write_check_wrap"]);
  assert.deepEqual(targets("write_check_wrap"), ["write_check"]);
  assert.deepEqual(targets("write_check"), ["write_branch"]);
  assert.deepEqual(parts.write_branch.branches, ["default", "no_change", "page"]);
  assert.deepEqual(parts.write_branch.mapping, { no_change: "no_change", page: "page" });
  const edges = outgoing("write_branch");
  assert.equal(edges.length, 3);
  assert.deepEqual(Object.fromEntries(edges.map((edge) => [edge.from_branch, edge.to_node.$component_ref])), {
    default: "edit", no_change: "emit_no_change", page: "refuse_page",
  });
});

test("unchanged posts and pages reach end without a site write tool", () => {
  for (const path of [["emit_no_change", "end"], ["refuse_page", "page_refused", "end"]]) {
    for (const [index, id] of path.entries()) {
      assert.deepEqual(targets(id), path.slice(index + 1, index + 2));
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
  for (const key of ["postType", "status", "title", "content", "excerpt", "proposedFields"]) {
    const proposal = key === "proposedFields";
    assertSource(wrap.id, key, proposal ? "compose_change" : "read_page");
    assert.deepEqual(wrap.inputs.find(({ title }) => title === key).default, proposal ? [] : "");
    assert.ok(wrap.template.includes(`"${key}": {{ ${key} | tojson | replace('\`', '\\\\u0060') }}`), key);
  }
  assertSource(check.id, "text", wrap.id, "output");
  assertSource("write_branch", "verdict", check.id);
  assertSource("edit", "statusShown", check.id);
  assert.equal(input("statusShown").default, "");
  assert.ok(edit.data.user.includes("statusShown: {{ statusShown }}"));
  const { verdict, statusShown } = check.output_values;
  assert.ok(verdict.includes('if .postType == "page" then "page"'));
  assert.ok(verdict.includes('(.proposedFields | type) != "array" then "write"'));
  for (const field of ["title", "content", "excerpt"]) assert.ok(verdict.includes(`.field == "${field}"`));
  assert.ok(verdict.includes('.value != $post[.field]) then "write" else "no_change"'));
  for (const [status, line] of Object.entries({
    publish: "Draft. The post goes offline until it is published again.",
    draft: "Draft", pending: "Pending", private: "Private", future: "Scheduled",
  })) {
    assert.ok(statusShown.includes(`.status == "${status}" then "${line}"`), status);
  }
  assert.ok(statusShown.endsWith('else "" end'));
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

test("the two early messages use the read IDs and the page refusal matches the start description", () => {
  for (const id of ["emit_no_change", "page_refused"]) {
    assert.equal(parts[id].component_type, "OutputMessageNode");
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

test("compose_change and edit share the proposedFields declaration", () => {
  const output = parts.compose_change.outputs.find(({ title }) => title === "proposedFields");
  assert.equal(output.type, "array");
  assert.deepEqual(input("proposedFields"), output);
});
