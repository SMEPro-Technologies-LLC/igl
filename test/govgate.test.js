import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { mkdtemp, readFile, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const dimensions = [
  "data_classes",
  "action_types",
  "subject_regions",
  "org_regions",
  "destination_regions",
  "sectors",
];

test("GovGate enforces delegated scopes and escalates incomplete checks with an audit trail", async () => {
  let catalogFails = false;
  const catalog = {
    version: "test-v1",
    entries: [{
      id: "test-regime",
      reviewed_on: new Date().toISOString().slice(0, 10),
      triggers: Object.fromEntries(dimensions.map((dimension) => [dimension, ["*"]])),
      policy: {
        effect: "allow",
        min_assurance: 2,
        required_scopes: ["records:share"],
      },
    }],
  };
  const provider = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    response.setHeader("content-type", "application/json");
    if (request.url === "/catalog") {
      response.statusCode = catalogFails ? 503 : 200;
      response.end(catalogFails ? "{}" : JSON.stringify(catalog));
    } else if (request.url === "/identity") {
      const token = new URLSearchParams(body).get("token");
      response.end(JSON.stringify({
        active: true,
        sub: "person-1",
        act: { sub: "agent-1" },
        scope: token === "narrow-token" ? "records:read" : "records:share",
        exp: Math.floor(Date.now() / 1000) + 60,
      }));
    } else {
      const { subject_id: subjectId } = JSON.parse(body);
      response.end(JSON.stringify({
        verified: true,
        subject_id: subjectId,
        level: 2,
        verified_at: new Date().toISOString(),
        evidence_ref: "test-evidence",
      }));
    }
  });
  await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
  const { port } = provider.address();
  const tempDir = await mkdtemp(join(tmpdir(), "govgate-test-"));
  const auditPath = join(tempDir, "audit.jsonl");
  const child = spawn(process.execPath, ["server.js"], {
    cwd: join(root, "govgate"),
    env: {
      ...process.env,
      IDP_INTROSPECT_URL: `http://127.0.0.1:${port}/identity`,
      CATALOG_URL: `http://127.0.0.1:${port}/catalog`,
      PROOFING_PROVIDER: "custom-http",
      PROOFING_URL: `http://127.0.0.1:${port}/proofing`,
      PROOFING_TOKEN: "test-proofing-token",
      AUDIT_PATH: auditPath,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const childExit = once(child, "exit");
  const output = createInterface({ input: child.stdout });
  const pending = new Map();
  let nextId = 0;
  output.on("line", (line) => {
    const message = JSON.parse(line);
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  });
  const callTool = (name, args) => new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, (message) => {
      if (message.error) reject(new Error(JSON.stringify(message.error)));
      else resolve(JSON.parse(message.result.content[0].text));
    });
    child.stdin.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    })}\n`);
  });
  const action = Object.fromEntries(dimensions.map((dimension) => [dimension, ["test-value"]]));

  try {
    const allowed = await callTool("evaluate_action", {
      access_token: "valid-token",
      subject_id: "person-1",
      action,
    });
    assert.equal(allowed.decision, "allow");

    const insufficientScope = await callTool("evaluate_action", {
      access_token: "narrow-token",
      subject_id: "person-1",
      action,
    });
    assert.equal(insufficientScope.decision, "deny");
    assert.deepEqual(insufficientScope.reason_codes, ["delegation_scope_missing"]);

    const missingToken = await callTool("evaluate_action", {
      access_token: "",
      subject_id: "person-1",
      action,
    });
    assert.equal(missingToken.decision, "escalate");

    const incompleteAction = { ...action };
    delete incompleteAction.sectors;
    const missingInput = await callTool("evaluate_action", {
      access_token: "",
      subject_id: "person-1",
      action: incompleteAction,
    });
    assert.equal(missingInput.decision, "escalate");

    catalog.entries[0].triggers.action_types = ["not-write"];
    const unmatchedWrite = await callTool("evaluate_action", {
      access_token: "valid-token",
      subject_id: "person-1",
      action: { ...action, action_types: ["write"] },
    });
    assert.equal(unmatchedWrite.decision, "deny");
    assert.equal(unmatchedWrite.escalation_target, "compliance");
    catalog.entries[0].triggers.action_types = ["*"];

    catalogFails = true;
    const unavailableCatalog = await callTool("evaluate_action", {
      access_token: "valid-token",
      subject_id: "person-1",
      action,
    });
    assert.equal(unavailableCatalog.decision, "escalate");
    catalogFails = false;

    const chain = await callTool("verify_audit_chain", {});
    assert.equal(chain.valid, true);
    assert.equal(chain.entries, 6);
    const auditContent = await readFile(auditPath, "utf8");
    assert.equal(auditContent.includes("valid-token"), false);
    const auditLines = auditContent.trimEnd().split("\n");
    const firstEntry = JSON.parse(auditLines[0]);
    firstEntry.decision = "tampered";
    auditLines[0] = JSON.stringify(firstEntry);
    await writeFile(auditPath, `${auditLines.join("\n")}\n`);
    const tamperedChain = await callTool("verify_audit_chain", {});
    assert.equal(tamperedChain.valid, false);
    child.stdin.end();
    const [exitCode] = await childExit;
    assert.equal(exitCode, 0);
  } finally {
    if (child.exitCode === null) {
      child.kill();
      await childExit;
    }
    output.close();
    await new Promise((resolve) => provider.close(resolve));
    try {
      await unlink(auditPath);
    } catch {}
    await rmdir(tempDir);
  }
});
