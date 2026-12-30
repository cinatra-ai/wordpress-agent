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
  "id_check_wrap",
  "id_check",
  "id_branch",
  "read_page",
  "compose_change",
  "write_check_wrap",
  "write_check",
  "write_branch",
];
const STEPS = [
  ...BEFORE_BRANCH, "refuse_id", "id_refused", "emit_no_change", "refuse_page", "page_refused", "refuse_proposal", "proposal_refused",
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

const LOCAL_NAMES = ["localhost", "local", "internal"];

function identityAddress(value) {
  const admitted = webAddress(value);
  if (admitted === null) return null;
  let url;
  try {
    url = new URL(admitted);
  } catch {
    return null;
  }
  if (url.port !== "") return null;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (host.startsWith("[")) return null;
  const labels = host.split(".");
  if (labels.length < 2 || labels.some((label) => label === "")) return null;
  const top = labels[labels.length - 1];
  if (/^[0-9]+$/.test(top) || LOCAL_NAMES.includes(top)) return null;
  if (host === "home.arpa" || host.endsWith(".home.arpa")) return null;
  return admitted;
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
        address: identityAddress(page.address),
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
      ["start", "id_check_wrap"],
      ["id_check_wrap", "id_check"],
      ["id_check", "id_branch"],
      ["id_branch", "refuse_id"],
      ["refuse_id", "id_refused"],
      ["id_refused", "end"],
      ["id_branch", "read_page"],
      ...BEFORE_BRANCH.slice(5).map((id, index) => [BEFORE_BRANCH[index + 4], id]),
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
  assert.ok(!Object.hasOwn(proposed.json_schema, "required"), "an unchanged field may be left out");
  assert.equal(proposed.json_schema.additionalProperties, false, "no extra proposal keys");

  assertEdgeFrom("compose_change", "instructions", "start");
  assertEdgeFrom("compose_change", "agent_run_id", "start", "cinatra_run_id");
  assert.equal(edgesInto("compose_change", "agent_run_id").length, 1);
  for (const title of titles(node.inputs).filter((t) => t !== "agent_run_id")) {
    assert.ok(node.data.user.split("\n").includes(`- ${title}: {{ ${title} }}`), title);
  }
  for (const rule of [
    "On a repair round the findings ARE the request: apply only what the findings ask for.",
    "Use null for an unchanged field.",
    "return '' for that field so the check can refuse it with a reason.",
  ]) assert.ok(node.data.system.includes(rule), rule);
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
  assert.deepEqual(Object.values(parts).filter((n) => n.metadata?.cinatra?.requiresApproval).map((n) => n.id), [GATE]);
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
  assert.equal(parts.emit_output.message.replace(/{#[\s\S]*?#}/g, ""),
    "{\"postId\":{{ postId | tojson }},\"instanceId\":{{ instanceId | tojson }}{% if proposalId %},\"proposalId\":{{ proposalId | tojson }}{% endif %}{% if changeSetId %},\"changeSetId\":{{ changeSetId | tojson }}{% endif %},\"changes\":{{ changes | tojson }}{% if error %},\"error\":{{ error | tojson }}{% endif %}}");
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

test("a title change files the item under the new title, with the page's old title and address in it", () => {
  const form = snapshot("", null, { proposedFields: { title: "New hours" } });
  assert.deepEqual(form.page, {
    title: "Hours", address: "https://example.org/hours/?day=1",
    cmsAddress: null,
  });
  assert.deepEqual(form.excerpts, [
    { region: "title", position: 0, kind: "heading", level: 1, published: "Hours", proposed: "New hours" },
  ]);
  assert.deepEqual(snapshot("a", "b", { address: "", title: " " }).page,
    { title: "42", address: null, cmsAddress: null });
  // The read answers no edit address, so none is filed: none is derived from the public address.
  assert.equal(snapshot("a", "b", { address: "https://example.org/blog/hours/" }).page.cmsAddress, null);
});

function body(before, after) {
  return snapshot(before, after).excerpts.map(({ position, kind, level, published, proposed }) =>
    [position, kind, level, published, proposed]);
}

// A row holds the page text as written, from the first line that differs to the last.
const contentRow = (before, after) => {
  const rows = snapshot(before, after).excerpts;
  assert.equal(rows.length, 1);
  return [rows[0].position, rows[0].published, rows[0].proposed];
};

test("a changed image beside changed text stands in the row as markup", () => {
  for (const gap of ["", "\n"]) {
    const page = (image, text) => `<figure><img src="${image}"></figure>${gap}<p>${text}</p>`;
    const shown = (text) => text.replaceAll("\n", " ↵ ");
    assert.deepEqual(contentRow(page("/a", "Old"), page("/b", "New")),
      [0, shown(page("/a", "Old")), shown(page("/b", "New"))]);
  }
});

test("the row is the differing lines, and the rest of both texts is equal", () => {
  const line = (text) => `<p>${text}</p>`;
  const page = (...texts) => texts.map(line).join("\n");
  assert.deepEqual(contentRow(page("A", "Old", "C"), page("A", "New", "C")), [1, line("Old"), line("New")]);
  assert.deepEqual(contentRow(page("A", "C"), page("A", "B", "C")), [1, "", line("B") + " ↵"]);
  assert.deepEqual(contentRow(page("A", "B", "C"), page("A", "C")), [1, line("B") + " ↵", ""]);
  assert.deepEqual(contentRow(page("A", "Old", "B", "Old", "C"), page("A", "New", "B", "New", "C")),
    [1, page("Old", "B", "Old").replaceAll("\n", " ↵ "), page("New", "B", "New").replaceAll("\n", " ↵ ")]);
  for (const [before, after] of [
    ['<a href="/a">A</a>', '<a href="/b">A</a>'],
    ["<p>Open!</p>", "<p><strong>Open</strong>!</p>"],
    ['<!-- wp:search {"label":"Find"} /-->', '<!-- wp:search {"label":"Seek"} /-->'],
    ['<!-- wp:heading {"level":2} -->', '<!-- wp:heading {"level":3} -->'],
    ["<p>Old</p>", "<iframe src=\"/x\"></iframe><p>Old</p>"],
    ["<p>A &amp; B</p>", "<p>A & B</p>"],
  ]) assert.deepEqual(contentRow(before, after), [0, before, after], after);
});

test("what goes out is the changed fields, each as its row shows it", () => {
  const post = {
    instanceId: "site", readInstanceId: "site", postId: "42", readPostId: "42", postType: "post", status: "draft",
    title: "Hours", address: "", content: "<p>Old</p>", excerpt: "Short", missingFields: [], cinatra_run_id: "run",
    proposedFields: { title: "Times", content: "<p>New</p>", excerpt: null },
  };
  const run = (program) => JSON.parse(execFileSync("jq", [program], { input: JSON.stringify(post), encoding: "utf8" }));
  const { excerpts, cinatraCall } = JSON.parse(run(parts.write_check.output_values.pages)[0].content);
  assert.deepEqual(JSON.parse(cinatraCall.argsJson), { post_id: 42, title: "Times", content: "<p>New</p>" });
  assert.deepEqual(excerpts.map((e) => [e.region, e.kind, e.level, e.published, e.proposed]), [
    ["title", "heading", 1, "Hours", "Times"],
    ["content", "paragraph", null, "<p>Old</p>", "<p>New</p>"],
  ]);
});

test("a very long line stands in the row whole", () => {
  const long = (end) => `<p>${"word ".repeat(5000)}${end}</p>`;
  assert.deepEqual(contentRow(long("old"), long("new")), [0, long("old"), long("new")]);
});

test("a line break and any white space other than one space are shown as signs", () => {
  const title = (from, to) => snapshot("", null, { title: from, proposedFields: { title: to } }).excerpts
    .map((e) => [e.published, e.proposed]);
  assert.deepEqual(title("Open today", "Open  today"), [["Open today", "Open ␣␣ today"]]);
  assert.deepEqual(title("10\u00a0km", "10 km"), [["10 ⍽ km", "10 km"]]);
  assert.deepEqual(title("10\ufeffkm", "10 km"), [["10 [U+FEFF] km", "10 km"]]);
  assert.deepEqual(contentRow("<p>A</p>", "<p>A</p>\n"), [0, "<p>A</p>", "<p>A</p> ↵"]);
  assert.deepEqual(contentRow("Old\n", "New"), [0, "Old ↵", "New"]);
  assert.deepEqual(contentRow("Old\n", "New\n"), [0, "Old", "New"]);
  assert.deepEqual(contentRow("Old\r\n", "New\r\n"), [0, "Old", "New"]);
  assert.deepEqual(contentRow("a\n\nb", "a\nb"), [1, "↵", ""]);
  assert.deepEqual(contentRow("a\n", "a\nB"), [1, "", "B"]);
  assert.deepEqual(contentRow("a\n", "a\nB\n"), [1, "", "B ↵"]);
  assert.deepEqual(contentRow("a\n", "a\nB\r\n"), [1, "", "B [U+000D]↵"]);
  for (const space of "\t\u000b\f\r\u00a0\u1680\u2000\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff") {
    const code = `[U+${space.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}]`;
    const mark = { "\t": "→", "\u00a0": "⍽" }[space] ?? code;
    assert.deepEqual(contentRow(`<p>a${space}b</p>`, "<p>a b</p>"), [0, `<p>a ${mark} b</p>`, "<p>a b</p>"], code);
  }
  // One space that is all of the difference is one sign.
  assert.deepEqual(contentRow("A\n", "A\n "), [1, "", "␣"]);
  assert.deepEqual(contentRow("A\n ", "A\n"), [1, "␣", ""]);
});

test("a character nobody can see is shown as its code, and a text that looks like a mark is marked itself", () => {
  assert.deepEqual(contentRow("<pre>a  b</pre> old", "<pre>a b</pre> new").slice(1),
    ["<pre>a ␣␣ b</pre> old", "<pre>a b</pre> new"]);
  assert.deepEqual(contentRow("pay old", "pay\u200b new\u202e").slice(1), ["pay old", "pay[U+200B] new[U+202E]"]);
  assert.deepEqual(contentRow("pay[U+200B]", "pay\u200b").slice(1), ["pay[U+005B]U+200B]", "pay[U+200B]"]);
  assert.deepEqual(contentRow("a b", "a␣b").slice(1), ["a b", "a[U+2423]b"]);
  assert.deepEqual(contentRow("x", "x\u{e0041}").slice(1), ["x", "x[U+E0041]"]);
  for (const [sign, code] of [["\u2800", "2800"], ["\u2065", "2065"], ["\ufff0", "FFF0"], ["\u{e0080}", "E0080"],
    ["\u{1d159}", "1D159"],
    ["\u{13441}", "13441"], ["\u{13442}", "13442"], ["\u{16fe4}", "16FE4"], ["\u2d7f", "2D7F"], ["\u{1107f}", "1107F"], ["\u{11f42}", "11F42"], ["\uffff", "FFFF"], ["\u3164", "3164"], ["\u0085", "0085"]]) {
    assert.deepEqual(contentRow("pay", `pay${sign}`).slice(1), ["pay", `pay[U+${code}]`], code);
  }
});

test("two different texts of one row never look the same", () => {
  // As the view draws it: white space collapsed.
  const drawn = (text) => text.trim().split(/\s+/).join(" ");
  const values = [
    "Old", "Old\n", "New", "New\n", "New\r\n", "New\r", "New\n\n", "New \n", "New ", "New  ", " New", "\nNew",
    "a\nb c", "a b\nc", "a b c", "a\u00a0b c", "a⍽b c", "a ↵ b c", "a␣b c",
    "pay", "pay\u200b", "pay[U+200B]", "pay[U+005B]U+200B]", "pay\u{e0041}", "pay[U+E0041]", "pay\ufe0f", "pay\u034f", "pay\u2800", "pay\u2065",
  ];
  for (const before of values) {
    const seen = new Map();
    for (const after of values.filter((value) => value !== before)) {
      const row = JSON.stringify(snapshot(before, after).excerpts
        .map((e) => [drawn(e.published), drawn(e.proposed)]));
      assert.ok(!seen.has(row), JSON.stringify([before, seen.get(row), after, row]));
      seen.set(row, after);
    }
  }
});

test("every change stays a row the view draws", () => {
  const pieces = ["<p>A</p>", "<li>B</li>", "[hours]", "<img>", "<!-- x -->", "", "\n", " ", "␣", "\u00a0"];
  for (const first of pieces) for (const last of pieces) {
    const before = `<p>x</p>\n${first}<p>y</p>`;
    const after = `<p>x</p>\n${last}<p>y</p>`;
    if (first === last) continue;
    assert.ok(snapshot(before, after).excerpts.length === 1, JSON.stringify([first, last]));
  }
});

test("a post id a number cannot hold exactly is refused before anything is read", () => {
  const next = (from) => oas.control_flow_connections.filter((e) => e.from_node.$component_ref === from)
    .map((e) => [e.from_branch ?? "", e.to_node.$component_ref]);
  assert.deepEqual(next("start"), [["", "id_check_wrap"]]);
  assert.deepEqual(next("id_check_wrap"), [["", "id_check"]]);
  assert.deepEqual(next("id_check"), [["", "id_branch"]]);
  assert.deepEqual(next("id_branch"), [["default", "refuse_id"], ["ok", "read_page"]]);
  assert.deepEqual(next("refuse_id"), [["", "id_refused"]]);
  for (const [node, input, source, output] of [
    ["id_check_wrap", "postId", "start", "postId"],
    ["id_check", "text", "id_check_wrap", "output"],
    ["id_branch", "verdict", "id_check", "verdict"],
    ["read_page", "postId", "start", "postId"],
  ]) {
    assert.equal(edgesInto(node, input).length, 1, `${node}.${input} has one source`);
    assertEdgeFrom(node, input, source, output);
  }
  assert.deepEqual(parts.id_branch.branches, ["default", "ok"]);
  assert.deepEqual(parts.id_branch.mapping, { ok: "ok" });
  assert.deepEqual(parts.id_check.outputs, [{ title: "verdict", type: "string", default: "" }]);
  const wrapped = '{# {{ postId }} #}{"postId": {{ postId | tojson | replace(\'`\', \'\\\\u0060\') }}}';
  assert.equal(parts.id_check_wrap.template, wrapped);
  // The id goes the whole way: wrapped, checked, mapped to a branch, and on to the step behind it.
  const follow = (postId) => {
    const verdict = JSON.parse(execFileSync("jq", [parts.id_check.output_values.verdict],
      { input: JSON.stringify({ postId }), encoding: "utf8" }));
    const branch = parts.id_branch.mapping[verdict] ?? "default";
    return next("id_branch").filter(([from]) => from === branch).map(([, to]) => to);
  };
  for (const id of ["1", "42", "000000000000000000042", "9007199254740991"]) {
    assert.deepEqual(follow(id), ["read_page"], id);
  }
  for (const id of ["9007199254740992", "9007199254740993", "90071992547409910", "0", "", "x", "4 2", "-1", "42\n", "\n42", "42\nx", "x\n42", 42]) {
    assert.deepEqual(follow(id), ["refuse_id"], String(id));
  }
  assert.equal(parts.refuse_id.data.tool, "run_refuse");
});
