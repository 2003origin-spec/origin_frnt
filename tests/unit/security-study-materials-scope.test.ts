/**
 * Security audit 03/12/2026 item 11e: a teacher in another workspace who knew
 * the ids could delete or unassign another institute's study materials.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

const src = readFileSync(path.resolve(__dirname, "../../src/server/workspaces/study-materials-service.ts"), "utf8");

function body(name: string): string {
  const start = src.indexOf(`export async function ${name}(`);
  assert.ok(start >= 0, name);
  return src.slice(start, src.indexOf("\n}\n", start));
}

test("asset delete, assignment revoke and assignment list check the workspace first", () => {
  for (const name of ["removeAsset", "revokeAssignment"]) {
    const fn = body(name);
    const check = fn.indexOf("getStudyMaterial(input.workspaceId, input.materialId)");
    assert.ok(check > 0, `${name} checks the material's workspace`);
    const write = Math.max(fn.indexOf("removeStudyMaterialAsset("), fn.indexOf("revokeMaterialAssignment("));
    assert.ok(write > check, `${name} checks before it writes`);
  }
  assert.match(body("getAssignmentsForMaterial"), /getStudyMaterial\(workspaceId, materialId\)/);
});
