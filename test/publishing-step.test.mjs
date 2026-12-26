import { execFileSync } from "node:child_process";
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
  for (const key of ["postType", "status", "title", "content", "excerpt", "proposedFields"]) {
    const proposal = key === "proposedFields";
    assertSource(wrap.id, key, proposal ? "compose_change" : "read_page");
    assert.deepEqual(wrap.inputs.find(({ title }) => title === key).default, proposal ? {} : "", `default for ${key}`);
    assert.ok(wrap.template.includes(`"${key}": {{ ${key} | tojson | replace('\`', '\\\\u0060') }}`), key);
  }
  assertSource(check.id, "text", wrap.id, "output");
  assertSource("write_branch", "verdict", check.id);
  assertSource("edit", "statusShown", check.id);
  assert.equal(input("statusShown").default, "");
  assert.ok(edit.data.user.includes("statusShown: {{ statusShown }}"));
  assertSource("edit", "proposedFields", check.id);
  const fields = check.outputs.find(({ title }) => title === "proposedFields");
  assert.deepEqual(fields.default, [], "empty checked list by default");
  assert.deepEqual(input("proposedFields"), fields, "edit takes the checked list");
  const proposal = parts.compose_change.outputs.find(({ title }) => title === "proposedFields");
  assert.deepEqual(wrap.inputs.find(({ title }) => title === "proposedFields"),
    { ...proposal, default: {} }, "the wrapper takes the proposal object");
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
  assert.equal(parts.refuse_proposal.data.input.sentence, sentence, "refusal reason");
  assert.equal(parts.proposal_refused.message, parts.emit_no_change.message.slice(0, -1) +
    `,"error":{"code":"proposal_malformed","message":"${sentence}"}}`, "proposal error response");
});

function nextNode(verdict) {
  const branch = parts.write_branch.mapping[verdict] ?? "default";
  return outgoing("write_branch").find((edge) => edge.from_branch === branch)?.to_node.$component_ref;
}

test("a failed extract or unknown verdict refuses the proposal", () => {
  const verdict = parts.write_check.outputs.find(({ title }) => title === "verdict");
  assert.equal(verdict.default, "", "failed extract leaves an empty verdict");
  assert.equal(nextNode(verdict.default), "refuse_proposal", "failed extract");
  assert.equal(nextNode("unknown"), "refuse_proposal", "unknown verdict");
});

function extract(key, post) {
  try {
    return JSON.parse(execFileSync("jq", [parts.write_check.output_values[key]], {
      input: JSON.stringify(post), encoding: "utf8",
    }));
  } catch (error) {
    if (error.code === "ENOENT") assert.fail("The publishing tests require jq.");
    throw error;
  }
}

const post = { postType: "post", status: "draft", title: "Hours", content: "Monday", excerpt: "Open" };
const empty = { title: "", content: "", excerpt: "" };
const change = { ...empty, title: "Schedule" };
const titleRow = { field: "title", value: change.title };
const destinations = {
  write: "file_page", no_change: "emit_no_change", page: "refuse_page", malformed: "refuse_proposal",
};

function check(name, proposedFields, verdict, rows = [], read = {}, statusShown = "Draft") {
  test(`write_check handles ${name}`, () => {
    const input = { ...post, ...read, proposedFields };
    const result = extract("verdict", input);
    assert.equal(result, verdict, "verdict");
    assert.deepEqual(extract("proposedFields", input), rows, "fields on the card");
    assert.equal(extract("statusShown", input), statusShown, "status on the card");
    assert.equal(nextNode(result), destinations[verdict], "next step");
  });
}

check("one change", change, "write", [titleRow]);
check("two changes in field order", { excerpt: "Closed", content: "Sunday", title: "" }, "write", [
  { field: "content", value: "Sunday" }, { field: "excerpt", value: "Closed" },
]);
check("all fields in field order", { excerpt: "Closed", content: "Sunday", title: change.title }, "write", [
  titleRow, { field: "content", value: "Sunday" }, { field: "excerpt", value: "Closed" },
]);
check("an unchanged value beside a change", { ...change, content: post.content }, "write", [titleRow]);
check("no changes", empty, "no_change");
check("only an equal value", { ...empty, title: post.title }, "no_change");
check("a page", change, "page", [], { postType: "page" });
check("a page before validation", null, "page", [], { postType: "page" });
check("an extra key", { ...change, slug: "hours" }, "malformed");
check("only an unknown key", { slug: "hours" }, "malformed");
check("a repeated field in a list", [titleRow, titleRow], "malformed");
check("a missing key", { title: "Schedule", content: "" }, "malformed");
check("a non-string value", { ...change, excerpt: 1 }, "malformed");
check("a null proposal", null, "malformed");
check("a non-string read value", change, "malformed", [], { content: null });

for (const [status, text] of Object.entries({
  publish: "Draft. The post goes offline until it is published again.",
  draft: "Draft", pending: "Pending", private: "Private", future: "Scheduled", unknown: "",
})) {
  check(`status ${status}`, change, "write", [titleRow], { status }, text);
}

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
