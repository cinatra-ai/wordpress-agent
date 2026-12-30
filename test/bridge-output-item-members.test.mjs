import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const oas = JSON.parse(readFileSync(join(root, "cinatra", "oas.json"), "utf8"));

const LLM_BRIDGE_PATH = "/api/llm-bridge";
const BRANCH_KEYWORDS = ["anyOf", "oneOf", "allOf"];

/** True when an ApiNode `url` addresses the host's LLM bridge. */
const targetsLlmBridge = (url) =>
  typeof url === "string" && url.endsWith(LLM_BRIDGE_PATH);

/** The member map a declaration carries, in EITHER agentspec spelling. */
function declaredMembers(node) {
  if (!node || typeof node !== "object" || Array.isArray(node)) return null;
  let members = node.properties;
  if (!members || typeof members !== "object" || Array.isArray(members)) {
    const nested = node.json_schema;
    members =
      nested && typeof nested === "object" && !Array.isArray(nested)
        ? nested.properties
        : undefined;
  }
  if (!members || typeof members !== "object" || Array.isArray(members)) return null;
  // An EMPTY map is not a declaration of members.
  return Object.keys(members).length > 0 ? members : null;
}

/** The item declaration a declaration carries, in EITHER spelling. */
function declaredItems(node) {
  if (!node || typeof node !== "object" || Array.isArray(node)) return undefined;
  if (node.items !== undefined && node.items !== null) return node.items;
  const nested = node.json_schema;
  return nested && typeof nested === "object" && !Array.isArray(nested)
    ? nested.items
    : undefined;
}

/** Every type a declaration names, in EITHER spelling. */
function declaredTypes(node) {
  if (!node || typeof node !== "object" || Array.isArray(node)) return [];
  const declared = node.type;
  if (typeof declared === "string") return [declared];
  if (Array.isArray(declared)) return declared.filter((e) => typeof e === "string");
  return [];
}

/** Walk one declared subschema, collecting the levels the request cannot promise. */
function walkSubschema(node, path, freeForm) {
  if (!node || typeof node !== "object" || Array.isArray(node)) return;
  const members = declaredMembers(node);
  if (members !== null) {
    for (const [name, member] of Object.entries(members))
      walkSubschema(member, `${path}.${name}`, freeForm);
  } else if (declaredTypes(node).includes("object")) {
    freeForm.push(path);
  }
  for (const keyword of BRANCH_KEYWORDS) {
    const branches = node[keyword];
    if (Array.isArray(branches))
      branches.forEach((branch, index) =>
        walkSubschema(branch, `${path}|${keyword}[${index}]`, freeForm),
      );
  }
  const items = declaredItems(node);
  if (Array.isArray(items)) {
    items.forEach((item, index) => walkSubschema(item, `${path}[${index}]`, freeForm));
  } else if (items !== undefined && items !== null) {
    walkSubschema(items, `${path}[]`, freeForm);
  } else if (declaredTypes(node).includes("array")) {
    freeForm.push(`${path}[]`);
  }
}

/** The free-form levels of ONE declared output property. */
function freeFormLevels(prop) {
  const freeForm = [];
  if (!prop || typeof prop !== "object") return freeForm;
  const { title, type } = prop;
  if (typeof title !== "string" || !title) return freeForm;
  if (typeof type !== "string" || !type) return freeForm;
  const members = declaredMembers(prop);
  if (members !== null) {
    for (const [name, member] of Object.entries(members))
      walkSubschema(member, `${title}.${name}`, freeForm);
  } else if (type === "object") {
    freeForm.push(title);
  }
  const items = declaredItems(prop);
  if (Array.isArray(items)) {
    items.forEach((item, index) => walkSubschema(item, `${title}[${index}]`, freeForm));
  } else if (items !== undefined && items !== null) {
    walkSubschema(items, `${title}[]`, freeForm);
  } else if (type === "array") {
    freeForm.push(`${title}[]`);
  }
  return freeForm;
}

/** Every ApiNode of this flow that addresses the LLM bridge, embedded copies included. */
function bridgeNodes(node, found = []) {
  if (Array.isArray(node)) {
    for (const value of node) bridgeNodes(value, found);
  } else if (node && typeof node === "object") {
    if (node.component_type === "ApiNode" && targetsLlmBridge(node.url)) found.push(node);
    for (const value of Object.values(node)) bridgeNodes(value, found);
  }
  return found;
}

const nodes = bridgeNodes(oas);
const outputs = (id) => oas.$referenced_components[id]?.outputs ?? [];
const output = (id, title) => outputs(id).find((o) => o?.title === title);

/** A shape is intentionally open only where its own description records that. */
const FREE_FORM_WORDS = [
  "free-form",
  "free form",
  "freeform",
  "arbitrary",
  "unstructured",
  "no fixed shape",
  "opaque",
];
const recordsIntent = (prop) =>
  typeof prop?.description === "string" &&
  FREE_FORM_WORDS.some((word) => prop.description.toLowerCase().includes(word));

test("no bridge output of this flow leaves a level without declared members", () => {
  assert.ok(nodes.length > 0, "the flow carries at least one bridge node");
  const open = [];
  for (const node of nodes)
    for (const prop of node.outputs ?? []) {
      const levels = freeFormLevels(prop);
      if (levels.length > 0 && !recordsIntent(prop))
        open.push(`${node.id} / ${prop.title}: ${levels.join(", ")}`);
    }
  assert.deepEqual(
    open,
    [],
    "every bridge output declares its members, or records in its own description that the shape is intentionally free-form",
  );
});

test("changes declares the fields sent to the caller", () => {
  const changes = output("write_result", "changes");
  assert.deepEqual(changes, output("write_check", "changes"));
  assert.equal(changes.type, "array");
  const items = changes.json_schema.items;
  assert.deepEqual(Object.keys(items.properties).sort(), ["after", "before", "field"]);
  for (const name of ["after", "before", "field"])
    assert.deepEqual(items.properties[name], { type: "string" }, `${name} is a string`);
  assert.deepEqual(freeFormLevels(changes), []);
});

test("the save error declares code and message", () => {
  const error = output("write_result", "error");
  assert.equal(error.type, "object");
  const members = error.json_schema.properties;
  assert.deepEqual(Object.keys(members).sort(), ["code", "message"]);
  for (const name of ["code", "message"])
    assert.deepEqual(members[name], { type: "string" }, `${name} is a string`);
  assert.deepEqual(freeFormLevels(error), []);
});
