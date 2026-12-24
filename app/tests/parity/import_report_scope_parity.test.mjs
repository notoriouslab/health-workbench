// 標在既有列上的旗標（縮水、碰撞）兩端計數一致。既有 harness 都從空庫開始，
// 走不到這兩種情況，所以先造好同一個庫、複製兩份再各自匯入。
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { NodeDriver } from "../../src/store/node_driver.js";
import { initSchema } from "../../src/store/schema.js";
import { createProfile } from "../../src/engine/profiles.js";
import { EngineStore } from "../../src/engine/store.js";
import { buildIncremental } from "../../src/engine/quality_report.js";
import { appleHealthAdapter } from "../../src/adapters/apple_health.js";
import { nodeFileSource } from "../helpers/node_source.mjs";
import { REPO, runPythonImports } from "./harness.mjs";

const step = (ts, v) => `<Record type="HKQuantityTypeIdentifierStepCount" sourceName="測試"`
  + ` unit="count" startDate="${ts} +0800" endDate="${ts} +0800" value="${v}"/>`;
const xml = (rows) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<HealthData>\n${rows.join("\n")}\n</HealthData>\n`;

async function workspace(prefix) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  const p = (n) => path.join(dir, n);
  const d = new NodeDriver(p("js.sqlite"));
  await initSchema(d);
  return { p, d, pid: await createProfile(d, "本人") };
}

test("parity：縮水旗標計數兩端相同", async () => {
  const { p, d, pid } = await workspace("hwb-scope-shrink-");
  writeFileSync(p("full.xml"),
    xml([step("2026-01-01 08:00:00", 1), step("2026-01-01 09:00:00", 2)]));
  writeFileSync(p("part.xml"), xml([step("2026-01-01 08:00:00", 1)]));
  const imp = async (n) => (await appleHealthAdapter.importSource(
    await nodeFileSource(p(n)), d, null, { profileId: pid })).report;
  await imp("full.xml");
  await d.execute("DELETE FROM apple_records");
  copyFileSync(p("js.sqlite"), p("py.sqlite"));
  const js = await imp("part.xml");
  await d.close();
  const [py] = runPythonImports([p("part.xml")], p("py.sqlite"));
  assert.deepEqual(js.quality_flags, { partial_reimport_skipped: 1 });
  assert.deepEqual(py.quality_flags, js.quality_flags);
  assert.deepEqual(py.date_ranges, js.date_ranges);
});

test("parity：既有列碰撞計數兩端相同", async () => {
  const { p, d, pid } = await workspace("hwb-scope-collide-");
  const insert = async (sha) => {
    const store = new EngineStore(d);
    const { docId } = await store.registerSource(pid, sha, sha, "nhi_json", "t");
    await store.insertFpRecord("encounters", { x: "同一筆" },
      { profileId: pid, docId, section: "r1", sourceIndex: 0,
        columns: { type: "visit" } });
    return store;
  };
  await insert("1");
  await d.execute("UPDATE encounters SET canonical='不同內容'");
  copyFileSync(p("js.sqlite"), p("py.sqlite"));
  const js = await buildIncremental(await insert("2"), { sourceInfo: {}, sections: {} });
  await d.close();
  const py = JSON.parse(execFileSync(process.env.PYTHON || "python3", ["-c", [
    "import json, sys",
    "sys.path.insert(0, '.')",
    "from src.store.db import Store",
    "from src.quality.quality_report import build_incremental",
    "s = Store(sys.argv[1])",
    "pid = s.con.execute('SELECT id FROM profiles').fetchone()[0]",
    "doc, _ = s.register_source(pid, '2', '2', 'nhi_json', 't')",
    "s.insert_fp_record('encounters', {'x': '同一筆'}, profile_id=pid, doc_id=doc,"
      + " section='r1', source_index=0, columns={'type': 'visit'})",
    "print(json.dumps(build_incremental(s, source_info={}, sections={})))",
  ].join("\n"), p("py.sqlite")], { cwd: REPO, encoding: "utf-8" }));
  assert.deepEqual(js.quality_flags, { fingerprint_collision: 1 });
  assert.deepEqual(py, js);
});
