import { execFileSync } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const oas = JSON.parse(readFileSync(join(root, "cinatra", "oas.json"), "utf8"));
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const parts = oas.$referenced_components;

const PACKAGE = "@cinatra-ai/wordpress-agent";
const SNAPSHOT_EXTENSION = "@cinatra-ai/website-artifacts";
const SNAPSHOT_TYPE = "@cinatra-ai/website-artifacts:page-snapshot";
const LLM_BRIDGE_PATH = "/api/llm-bridge";
const GATE = "page_review_gate";
const BEFORE_BRANCH = [
  "start",
  "read_page",
  "compose_change",
  "write_check_wrap",
  "write_check",
  "write_branch",
];
const STEPS = [
  ...BEFORE_BRANCH, "emit_no_change", "refuse_page", "page_refused", "refuse_proposal", "proposal_refused",
  "file_page", GATE, "edit", "write_result_wrap", "write_result", "emit_output", "end",
];
const RUN_OUTPUTS = ["postId", "instanceId", "proposalId", "changeSetId", "changes", "error"];

const edgeInto = (node, input) =>
  oas.data_flow_connections.find(
    (e) => e.destination_node.$component_ref === node && e.destination_input === input,
  );
const edgesInto = (node, input) =>
  oas.data_flow_connections.filter(
    (e) => e.destination_node.$component_ref === node && e.destination_input === input,
  );
const controlInto = (node) =>
  oas.control_flow_connections.filter((e) => e.to_node.$component_ref === node);
const titles = (list) => (list ?? []).map((entry) => entry.title);
const find = (list, title) => (list ?? []).find((entry) => entry.title === title);
const members = (declaration) => {
  const map = declaration?.properties ?? declaration?.json_schema?.properties;
  return map && typeof map === "object" ? map : null;
};
const assertEdgeFrom = (node, input, source, output) => {
  const edge = edgeInto(node, input);
  assert.ok(edge, `${node}.${input} is edge-sourced`);
  assert.equal(edge.source_node.$component_ref, source, `${node}.${input} comes from ${source}`);
  assert.equal(edge.source_output, output ?? input, `${node}.${input} is ${source}.${output ?? input}`);
};
const assertBridgeNode = (id) => {
  const node = parts[id];
  assert.ok(node, `the flow carries the step ${id}`);
  assert.equal(node.component_type, "ApiNode");
  assert.ok(node.url.endsWith(LLM_BRIDGE_PATH), `${id} is a bridge step`);
  assert.equal(node.http_method, "POST");
  assert.equal(node.data.agent_id, "wordpress-agent");
  assert.deepEqual(node.data.cinatra_llm, parts.read_page.data.cinatra_llm);
  assert.equal(node.data.agent_run_id, "{{ agent_run_id }}");
  assert.ok(titles(node.inputs).includes("agent_run_id"), `${id} declares agent_run_id`);
  assert.equal(node.metadata.cinatra.riskClass, "read_only");
  assert.equal(node.metadata.cinatra.requiresApproval, false);
  assert.equal(node.metadata.cinatra.packageName, PACKAGE);
  return node;
};

// A COPY, as plain JavaScript, of the reading of the filed form in src/cms-page-model.ts of
// @cinatra-ai/website-artifacts at commit 952ac68026849b20ea9ff57da87b9bb7090becfc - the view core pins for this form.
const CMS_PAGE_FORM_MARKER = "cinatraCmsPage";
const CMS_PAGE_FORM_VERSION = 1;
const CMS_PAGE_MAX_EXCERPTS = 200;
const SYSTEMS = ["wordpress", "drupal"];
const KINDS = ["heading", "paragraph", "list-item"];

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const WEB_TEXT = /^https?:\/\//i;
const UNSAFE_CHARACTER = /[\x00-\x20\x7f-\x9f\\]/;

function webAddress(value) {
  if (typeof value !== "string" || !WEB_TEXT.test(value) || UNSAFE_CHARACTER.test(value)) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username !== "" || url.password !== "") return null;
  return value;
}

function sameWords(a, b) {
  return a.trim().split(/\s+/).join(" ") === b.trim().split(/\s+/).join(" ");
}

function parseExcerpt(value) {
  if (!isRecord(value)) return null;
  const { region, position, kind, level, published, proposed } = value;
  if (typeof region !== "string" || region.length === 0) return null;
  if (typeof position !== "number" || !Number.isInteger(position) || position < 0) return null;
  if (typeof kind !== "string" || !KINDS.includes(kind)) return null;
  if (typeof published !== "string" || typeof proposed !== "string") return null;
  if (sameWords(published, proposed)) return null;
  let headingLevel = null;
  if (kind === "heading") {
    if (level === undefined) headingLevel = 2;
    else if (typeof level === "number" && Number.isInteger(level) && level >= 1 && level <= 6) headingLevel = level;
    else return null;
  }
  return { region, position, kind, level: headingLevel, published, proposed };
}

function parseCmsPage(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, reason: "not-json" };
  }
  if (!isRecord(value) || !(CMS_PAGE_FORM_MARKER in value)) return { ok: false, reason: "not-the-form" };
  if (value[CMS_PAGE_FORM_MARKER] !== CMS_PAGE_FORM_VERSION) return { ok: false, reason: "form-version" };

  const excerpts = value.excerpts;
  if (excerpts === undefined || (Array.isArray(excerpts) && excerpts.length === 0)) {
    return { ok: false, reason: "no-excerpts" };
  }

  const system = value.system;
  const page = value.page;
  if (typeof system !== "string" || !SYSTEMS.includes(system)) return { ok: false, reason: "malformed" };
  if (!isRecord(page) || typeof page.title !== "string") return { ok: false, reason: "malformed" };
  if (!Array.isArray(excerpts) || excerpts.length > CMS_PAGE_MAX_EXCERPTS) return { ok: false, reason: "malformed" };

  const parsed = [];
  for (const entry of excerpts) {
    const excerpt = parseExcerpt(entry);
    if (excerpt === null) return { ok: false, reason: "malformed" };
    const previous = parsed[parsed.length - 1];
    if (previous !== undefined && previous.region === excerpt.region && excerpt.position <= previous.position) {
      return { ok: false, reason: "malformed" };
    }
    parsed.push(excerpt);
  }

  return {
    ok: true,
    page: {
      system,
      page: {
        title: page.title,
        address: webAddress(page.address),
        cmsAddress: webAddress(page.cmsAddress),
      },
      readAt: typeof value.readAt === "string" ? value.readAt : null,
      excerpts: parsed,
    },
  };
}

// The display's WordPress fixture form, copied from tests/cms-page-fixture.ts
// (lines 9-57) of the same package at the same commit.
const WORDPRESS_FIXTURE_FORM = {
  cinatraCmsPage: 1,
  system: "wordpress",
  page: {
    title: "Pricing - 2026 plans",
    address: "https://example.org/pricing",
    cmsAddress: "https://example.org/wp-admin/post.php?post=42&action=edit",
  },
  readAt: "2026-09-29T10:00:00.000Z",
  excerpts: [
    {
      region: "title",
      position: 0,
      kind: "heading",
      level: 1,
      published: "Pricing that grows with you",
      proposed: "Pricing - 2026 plans",
    },
    {
      region: "content",
      position: 2,
      kind: "paragraph",
      published: "Three plans, a price held since 2024, and the migration note under each.",
      proposed: "Three plans, one price change, and the migration note under each.",
    },
    {
      region: "content",
      position: 5,
      kind: "list-item",
      published: "Team - 35 per seat",
      proposed: "Team - 39 per seat",
    },
  ],
};

test("S1: the flow checks changes before page review", () => {
  assert.deepEqual(
    oas.nodes.map((n) => n.$component_ref),
    STEPS,
    "all steps, in order",
  );
  for (const id of STEPS) assert.ok(parts[id], `the step ${id} is defined`);
  assert.deepEqual(
    oas.control_flow_connections.map((e) => [e.from_node.$component_ref, e.to_node.$component_ref]),
    [
      ...BEFORE_BRANCH.slice(1).map((id, index) => [BEFORE_BRANCH[index], id]),
      ["write_branch", "emit_no_change"],
      ["emit_no_change", "end"],
      ["write_branch", "refuse_page"],
      ["refuse_page", "page_refused"],
      ["page_refused", "end"],
      ["write_branch", "refuse_proposal"],
      ["refuse_proposal", "proposal_refused"],
      ["proposal_refused", "end"],
      ["write_branch", "file_page"],
      ["file_page", GATE],
      [GATE, "edit"],
      ["edit", "write_result_wrap"],
      ["write_result_wrap", "write_result"],
      ["write_result", "emit_output"],
      ["emit_output", "end"],
    ],
    "all control edges, in order",
  );
  assert.ok(STEPS.indexOf("edit") > STEPS.indexOf(GATE), "the write step comes after the review");
});

test("S2: the read step reads the page and writes nothing", () => {
  const node = assertBridgeNode("read_page");
  assert.equal("toolbox_ids" in node.data, false, "the read step keeps the default tool offer");
  const system = node.data.system;
  for (const word of ["ewpa/get-post", "ewpa/get-page", "wordpress_site_tool_call"])
    assert.ok(system.includes(word), `the read step names ${word}`);
  for (const word of ["ewpa/update-post", "ewpa/create-post"])
    assert.equal(system.includes(word), false, `the read step never names ${word}`);
  assert.deepEqual(titles(node.outputs), [
    "postId",
    "instanceId",
    "postType",
    "title",
    "content",
    "excerpt",
    "status",
    "address",
    "missingFields",
    "error",
  ]);
  for (const title of ["postId", "instanceId", "postType", "title", "content", "excerpt", "status", "address"])
    assert.equal(find(node.outputs, title).type, "string", `${title} is a string`);
  const error = find(node.outputs, "error");
  assert.equal(error.type, "object");
  assert.deepEqual(Object.keys(members(error)).sort(), ["code", "message"]);
  for (const input of ["instanceId", "postId", "postType"]) assertEdgeFrom("read_page", input, "start");
  assertEdgeFrom("read_page", "agent_run_id", "start", "cinatra_run_id");
});

test("S3: the compose step answers the proposed fields only", () => {
  const node = assertBridgeNode("compose_change");
  assert.deepEqual(node.data.toolbox_ids, [], "no tool joins the compose step");
  assert.deepEqual(titles(node.outputs), ["proposedFields"]);
  assert.doesNotMatch(JSON.stringify(node.data), /pageForm|page form|cinatraCmsPage/i);
  const proposed = find(node.outputs, "proposedFields");
  const fields = ["title", "content", "excerpt"];
  assert.equal(proposed.type, "object", "one proposal object");
  assert.deepEqual(members(proposed), Object.fromEntries(
    fields.map((field) => [field, { type: ["string", "null"] }]),
  ), "three nullable strings");
  assert.deepEqual(proposed.json_schema.required, fields, "all proposal keys are required");
  assert.equal(proposed.json_schema.additionalProperties, false, "no extra proposal keys");

  assertEdgeFrom("compose_change", "instructions", "start");
  for (const output of titles(parts.read_page.outputs))
    assertEdgeFrom(output === "missingFields" ? "write_check_wrap" : "compose_change", output, "read_page");

  const form = snapshot("old", "new");
  assert.deepEqual(Object.keys(form).sort(), ["cinatraCall", "cinatraCmsPage", "excerpts", "page", "system"]);
  assert.deepEqual(Object.keys(form.page).sort(), ["address", "cmsAddress", "title"]);
  assert.deepEqual(Object.keys(form.excerpts[0]).sort(), ["kind", "level", "position", "proposed", "published", "region"]);
  const fixture = parseCmsPage(JSON.stringify(WORDPRESS_FIXTURE_FORM));
  assert.equal(fixture.ok, true, "the display's WordPress fixture form parses under the same copy");
  assert.equal(fixture.page.system, "wordpress");
});

test("S4: the filing step files the page snapshot, and the manifest declares what the flow produces", () => {
  const node = parts.file_page;
  assert.ok(node, "the flow carries the filing step");
  assert.equal(node.component_type, "ApiNode");
  assert.ok(node.url.includes("/api/agents/passthrough"));
  assert.equal(node.data.tool, "artifact_materialize");
  const input = node.data.input;
  assert.equal(input.extension, SNAPSHOT_EXTENSION);
  assert.equal(input.objectTypeId, SNAPSHOT_TYPE);
  assert.equal(input.declaredMime, "application/json");
  assert.equal(input.node_id, "file_page", "the filing step names its own step");
  assert.equal(node.metadata.cinatra.rewriteStep, "compose_change", "the step whose model wrote the change");
  assert.ok(!("title" in input));
  assert.equal(input.memberContentField, "content");
  assert.equal(input.memberTitleField, "title");
  assert.equal(
    input.content,
    "{# pyagentspec-input-hint (do not remove): {{ pages }} #}{{ pages | tojson }}",
  );
  assert.equal(node.data.agent_run_id, "{{ cinatra_run_id }}");
  assertEdgeFrom("file_page", "pages", "write_check");
  assert.equal(edgesInto("file_page", "pages").length, 1);
  assert.deepEqual(titles(node.inputs), ["pages", "cinatra_run_id"]);
  assert.deepEqual(node.inputs[0], find(parts.write_check.outputs, "pages"));
  assertEdgeFrom("file_page", "cinatra_run_id", "start");
  assert.deepEqual(titles(node.outputs), ["artifacts", "reviewTargets"]);
  assert.equal(node.outputs[0].type, "array");
  assert.deepEqual(node.outputs[1], { title: "reviewTargets", type: "string", default: "[]" });
  assert.equal(node.metadata.cinatra.riskClass, "write");
  assert.equal(node.metadata.cinatra.requiresApproval, false);
  assert.equal(node.metadata.cinatra.packageName, PACKAGE);

  assert.deepEqual(pkg.cinatra.produces, [{ extension: SNAPSHOT_EXTENSION, objectTypeId: SNAPSHOT_TYPE }]);
  const dependencies = pkg.cinatra.dependencies;
  const connector = dependencies.findIndex((d) => d.kind === "connector");
  assert.ok(connector >= 0, "the connector entry stays");
  assert.deepEqual(dependencies[connector + 1], {
    packageName: SNAPSHOT_EXTENSION,
    edgeType: "runtime",
    versionConstraint: { kind: "semver-range", range: "^0.1.0" },
    requirement: "required",
    kind: "artifact",
  });
  for (const list of ["dependencies", "devDependencies", "optionalDependencies"])
    assert.deepEqual(
      Object.keys(pkg[list] ?? {}).filter((name) => name.startsWith("@cinatra-ai/")),
      [],
      `no first-party name in ${list}`,
    );
});

test("S5: the review takes its targets directly from filing", () => {
  const gate = parts[GATE];
  assert.equal(gate.metadata.cinatra.artifactReview.targetsInput, "reviewTargets");
  assertEdgeFrom(GATE, "reviewTargets", "file_page");
  assert.equal(edgesInto(GATE, "reviewTargets").length, 1);
  assert.deepEqual(Object.values(parts).filter(n => n.metadata?.cinatra?.artifactReview), [gate]);
  assert.equal(gate.component_type, "InputMessageNode");
  assert.equal(find(gate.inputs, "reviewTargets")?.type, "string");
  assert.ok(find(gate.inputs, "pageTitle"), "the review step declares pageTitle");
  assertEdgeFrom(GATE, "pageTitle", "read_page", "title");
  assert.equal(edgesInto(GATE, "pageTitle").length, 1, "the title the review shows has one source, the read step");
  assert.deepEqual(titles(gate.outputs), ["pageReviewNote"]);
  assert.equal(gate.metadata.cinatra.a2uiSurfaceId, "wordpress-agent:page-review");

  const messageNodes = oas.nodes
    .map((n) => n.$component_ref)
    .filter((ref) => parts[ref]?.component_type === "InputMessageNode");
  assert.deepEqual(messageNodes, [GATE], "exactly one InputMessageNode in the flow");
});

test("S6: the write step follows the review and takes the reviewed page snapshot as its subject", () => {
  const node = parts.edit;
  assert.ok(node, "the write step keeps its id");
  assert.deepEqual(
    controlInto("edit").map((e) => e.from_node.$component_ref),
    [GATE],
    "the only control edge into the write step comes from page review",
  );
  assertEdgeFrom("edit", "argsJson", "write_check");
  assertEdgeFrom("edit", "instanceId", "write_check");
  assert.deepEqual(titles(node.outputs), ["success", "message"]);
  for (const key of ["success", "message"]) assertEdgeFrom("write_result_wrap", key, "edit");
  for (const key of ["changes", "proposalId"]) assertEdgeFrom("write_result_wrap", key, "write_check");
  assertEdgeFrom("write_result", "text", "write_result_wrap", "output");
});

test("S7: the pack declares no module, and no step calls one", () => {
  assert.equal("tools" in pkg.cinatra, false, "the manifest declares no module");
  const calls = oas.nodes
    .map((n) => n.$component_ref)
    .filter((ref) => parts[ref]?.data?.tool === "extension_tool");
  assert.deepEqual(calls, [], "no step calls extension_tool");
});

test("S8: the page snapshot is filed during the run, and the end node binds no artifact", () => {
  const filings = oas.nodes
    .map((n) => n.$component_ref)
    .filter(
      (id) =>
        parts[id]?.component_type === "ApiNode" &&
        parts[id].data?.tool === "artifact_materialize",
    );
  assert.deepEqual(filings, ["file_page"], "one mid-run filing of the page snapshot");
  const endOutputs = parts.end.outputs;
  assert.deepEqual(titles(endOutputs), RUN_OUTPUTS, "the end node keeps the six run outputs");
  assert.deepEqual(
    endOutputs.filter((o) => o.cinatra?.artifact).map((o) => o.title),
    [],
    "no end output carries a binding",
  );
  assert.deepEqual(
    oas.outputs.filter((o) => o.cinatra?.artifact).map((o) => o.title),
    [],
    "no flow output carries a binding",
  );
  for (const output of RUN_OUTPUTS) {
    const source = ["postId", "instanceId"].includes(output) ? "start" : "write_result";
    assertEdgeFrom("end", output, source);
    assertEdgeFrom("emit_output", output, source);
  }
});

function snapshot(content, after, overrides = {}) {
  const post = {
    instanceId: "site", readInstanceId: "site", postId: "42", readPostId: "42", postType: "post", status: "draft",
    title: "Hours", address: "https://example.org/hours/?day=1", content, excerpt: "",
    proposedFields: { content: after }, missingFields: [], cinatra_run_id: "A-B123456789", ...overrides,
  };
  const pages = JSON.parse(execFileSync("jq", [parts.write_check.output_values.pages], {
    input: JSON.stringify(post), encoding: "utf8",
  }));
  assert.equal(pages.length, 1);
  assert.equal(pages[0].title, post.proposedFields.title ?? (post.title.trim() ? post.title : post.postId));
  const { content: text } = pages[0];
  assert.ok(parseCmsPage(text).ok, text);
  const form = JSON.parse(text);
  const positions = new Map();
  for (const { region, position } of form.excerpts) {
    assert.ok(["title", "content", "excerpt"].includes(region));
    assert.ok(position > (positions.get(region) ?? -1));
    positions.set(region, position);
  }
  return form;
}

test("a title change files the item under the new title, with the page's old title and edit address in it", () => {
  const form = snapshot("", null, { proposedFields: { title: "New hours" } });
  assert.deepEqual(form.page, {
    title: "Hours", address: "https://example.org/hours/?day=1",
    cmsAddress: "https://example.org/wp-admin/post.php?post=42&action=edit",
  });
  assert.deepEqual(form.excerpts, [
    { region: "title", position: 0, kind: "heading", level: 1, published: "Hours", proposed: "New hours" },
  ]);
  assert.deepEqual(snapshot("a", "b", { address: "", title: " " }).page,
    { title: "42", address: null, cmsAddress: null });
  assert.equal(snapshot("a", "b", { address: "http://example.org/" }).page.cmsAddress, null);
});

function body(before, after) {
  return snapshot(before, after).excerpts.map(({ position, kind, level, published, proposed }) =>
    [position, kind, level, published, proposed]);
}

test("middle paragraph, heading level, table, plain text and entities", () => {
  const middle = s => `<h2>One</h2>${s}<p>Three</p>`;
  for (const wrap of [s => `<p>${s}</p>`, s => `<table><tr><td>${s}</td></tr></table>`, s => s]) {
    assert.deepEqual(body(middle(wrap("Two")), middle(wrap("Second"))),
      [[1, "paragraph", null, "Two", "Second"]]);
  }
  assert.deepEqual(body("<h2>Hours</h2>", "<h4>Hours</h4>"), [[0, "heading", 4, "<h2>Hours</h2>", "<h4>Hours</h4>"]]);
  assert.deepEqual(body("Old", "<!-- a --> &amp; &lt; &gt; &quot; &#39; &apos;&nbsp;&#65; &#x1F600;"),
    [[0, "paragraph", null, "Old", "& < > \" ' ' A 😀"]]);
});

test("list changes keep the positions of matching items in the merged list", () => {
  const list = s => "<ul>" + [...s].map(x => `<li>${x}</li>`).join("") + "</ul>";
  const item = (i, a, b) => [i, "list-item", null, a, b];
  assert.deepEqual(body(list("AC"), list("ABC")), [item(1, "", "B")]);
  assert.deepEqual(body(list("ABC"), list("AC")), [item(1, "B", "")]);
  assert.deepEqual(body(list("ABCDE"), list("ACDBE")), [item(1, "B", ""), item(4, "", "B")]);
});

test("markup alone yields a row that shows the markup, including leading and trailing markup", () => {
  for (const [before, after, position, published, proposed] of [
    ["<p>A</p>", "<p><b>A</b></p>", 0, "<p>A</p>", "<p><b>A</b></p>"],
    ["<p>Open!</p>", "<p><strong>Open</strong>!</p>", 0, "<p>Open!</p>", "<p><strong>Open</strong>!</p>"],
    ['<a href="/a">A</a>', '<a href="/b">A</a>', 0, '<a href="/a">A</a>', '<a href="/b">A</a>'],
    ["<img src='a'>", "<img src='b'>", 0, "<img src='a'>", "<img src='b'>"],
    ["<p>A</p><p>B</p>", "<p>A</p><!-- new --><p>B</p>", 1, "<p>B</p>", "<!-- new --><p>B</p>"],
    ["<p>A</p>", "<p>A</p><iframe></iframe>", 0, "<p>A</p>", "<p>A</p><iframe></iframe>"],
  ]) assert.deepEqual(body(before, after), [[position, "paragraph", null, published, proposed]]);
});

test("250 changed blocks fold into 200 excerpts", () => {
  const labels = prefix => Array.from({ length: 250 }, (_, i) => prefix + i);
  const markup = prefix => labels(prefix).map(x => `<h3>${x}</h3>`).join("");
  const rows = body(markup("old"), markup("new"));
  assert.equal(rows.length, 200);
  assert.deepEqual(rows[199], [199, "paragraph", null,
    labels("old").slice(199).join(" "), labels("new").slice(199).join(" ")]);
});

test("folding keeps a changed excerpt and title as their own rows", () => {
  const markup = prefix => Array.from({ length: 250 }, (_, i) => `<h3>${prefix}${i}</h3>`).join("");
  const form = snapshot(markup("old"), markup("new"),
    { excerpt: "Open", proposedFields: { title: "Times", content: markup("new"), excerpt: "Closed" } });
  assert.equal(form.excerpts.length, 200);
  assert.deepEqual(form.excerpts.map(e => e.region).filter((r, i, all) => r !== all[i - 1]), ["title", "content", "excerpt"]);
  const last = form.excerpts.at(-1);
  assert.deepEqual([last.published, last.proposed], ["Open", "Closed"]);
  assert.match(form.excerpts.at(-2).proposed, /new249$/);
});

test("an inline element adds no space; a block border and a line break do", () => {
  for (const [after, words] of [
    ["<p>Now<wbr>here</p>", "Nowhere"],
    ["<p>Now<span>he</span>re</p>", "Nowhere"],
    ["<p>Now<font color=\"red\">here</font> and <kbd>the</kbd><abbr>re</abbr></p>", "Nowhere and there"],
    ["<p>Now<a href=\"/x\">here</a><!-- note -->!</p>", "Nowhere!"],
    ["<p>Now<br>here</p>", "Now here"],
    ["<p>Now<br/>here</p>", "Now here"],
    ["<div>Now</div><div>here</div>", "Now here"],
    ["<table><tr><td>Now</td><td>here</td></tr></table>", "Now here"],
  ]) assert.deepEqual(body("<p>Old</p>", after).map(row => row[4]), [words], after);
});

const paragraph = text => `<!-- wp:paragraph -->\n<p>${text}</p>\n<!-- /wp:paragraph -->`;
const document = (...blocks) => blocks.join("\n\n");
const heading = level => `<!-- wp:heading {"level":${level}} -->\n<h${level}>Times</h${level}>\n<!-- /wp:heading -->`;
const link = to => paragraph(`<a href="${to}">Prices</a>`);

test("an ordinary block edit files only rows whose words differ", () => {
  const [a, b, c] = ["A", "B", "C"].map(paragraph);
  const words = (before, after) => snapshot(before, after).excerpts.map(e => [e.published, e.proposed]);
  assert.deepEqual(words(document(a, b), document(a, b, c)), [["", "C"]]);
  assert.deepEqual(words(document(a, b, c), document(a, b)), [["C", ""]]);
  assert.deepEqual(words(document(a, b), document(c, a, b)), [["", "C"]]);
  assert.deepEqual(words(a, document(a, "<h2>Hours</h2>")), [["", "Hours"]]);
  assert.deepEqual(words(document(paragraph("Open Monday"), link("/a")), document(paragraph("Open Tuesday"), link("/b"))),
    [["Open Monday", "Open Tuesday"],
      [link("/a").replace(/\n/g, " "), link("/b").replace(/\n/g, " ")]]);
});

test("a change without a change of words shows the markup, or the spaces", () => {
  for (const [before, after, shows] of [
    [heading(2), heading(3), /<h3>Times<\/h3>/],
    [link("/a"), link("/b"), /href="\/b"/],
    [paragraph('A <img src="/one.png">'), paragraph('A <img src="/two.png">'), /two\.png/],
    ['<!-- wp:search {"label":"Find"} /-->', '<!-- wp:search {"label":"Seek"} /-->', /"label":"Seek"/],
    ["<p>A</p>", "<p>A</p>\n", /␣|↵|<p>/],
  ]) {
    const rows = snapshot(before, after).excerpts;
    assert.ok(rows.some(row => shows.test(row.proposed)), after);
  }
  const title = snapshot("", null, { title: "Open today", proposedFields: { title: "Open  today" } });
  assert.deepEqual([title.excerpts[0].published, title.excerpts[0].proposed], ["Open␣today", "Open␣␣today"]);
});

test("one kind of white space replaced by another stays a row the view draws", () => {
  const title = (from, to) => snapshot("", null, { title: from, proposedFields: { title: to } }).excerpts
    .map(e => [e.published, e.proposed]);
  assert.deepEqual(title("10\u00a0km", "10 km"), [["10⍽km", "10␣km"]]);
  assert.deepEqual(title("10 km", "10\u00a0km"), [["10␣km", "10⍽km"]]);
  assert.deepEqual(title("10\ufeffkm", "10 km"), [["10[U+FEFF]km", "10␣km"]]);
  assert.deepEqual(body("10\u00a0km far", "10 km far").map(row => row.slice(3)), [["10⍽km␣far", "10␣km␣far"]]);
  assert.deepEqual(body("<p>10\u00a0km</p><p>x</p>", "<p>10 km</p><p>y</p>").map(row => row.slice(3)),
    [["<p>10⍽km</p>", "<p>10␣km</p>"], ["x", "y"]]);
  for (const space of "\t\n\u000b\f\r\u00a0\u1680\u2000\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff") {
    assert.equal(body(`<p>a${space}b</p>`, "<p>a b</p>").length, 1, space.codePointAt(0).toString(16));
  }
});

test("every markup difference is visible and all proposed words survive", () => {
  const pieces = ["<p>A</p>", "<li>B</li>", "<h6>C</h6>", "[hours]", "<img>", "<!-- x -->", "<div>D</div>"];
  // A block element or a line break parts words; an inline element does not.
  const words = s => s.split(/(<[^>]*>)/)
    .map((part, i) => i % 2 === 0 ? part : /^<\/?(?:p|li|h6|div)>$/.test(part) ? " " : "")
    .join("").trim().replace(/\s+/g, " ");
  for (const first of pieces) for (const last of pieces) {
    const after = first + last;
    const before = "<p>Old</p><p>Text</p>";
    const rows = body(before, after);
    assert.ok(rows.length > 0);
    assert.equal(rows.map(row => row[4]).filter(Boolean).join(" "), words(after));
    assert.equal(rows.map(row => row[3]).filter(Boolean).join(" "), words(before));
    assert.ok(body(after, after + "<!-- revised -->").length > 0);
  }
});
