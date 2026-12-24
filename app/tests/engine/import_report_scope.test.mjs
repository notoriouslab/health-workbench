// 匯入報告的統計範圍（change import-report-scope，issue #9）：
// 只統計本次新增的列，不混入其他成員，也不為此掃描整張 apple_records。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { NodeDriver } from "../../src/store/node_driver.js";
import { initSchema } from "../../src/store/schema.js";
import { createProfile } from "../../src/engine/profiles.js";
import { EngineStore } from "../../src/engine/store.js";
import { buildIncremental } from "../../src/engine/quality_report.js";
import { nhiJsonAdapter } from "../../src/adapters/nhi_json.js";
import { appleHealthAdapter } from "../../src/adapters/apple_health.js";
import { resmedEdfAdapter } from "../../src/adapters/resmed_edf.js";
import { nodeFileSource } from "../helpers/node_source.mjs";
import { makeEdf, STR_SIGNALS } from "../helpers/make_edf.mjs";

const FIXTURES = new URL("../../../tests/fixtures/", import.meta.url);
const LAB_ENTRIES = JSON.parse(
  readFileSync(new URL("../../src/knowledge/labs.json", import.meta.url), "utf-8"));
const tmp = mkdtempSync(path.join(tmpdir(), "hwb-scope-"));

// 記錄每一句 SQL（交易內拿到的 driver 也是自己）
class RecordingDriver extends NodeDriver {
  sqls = [];
  async execute(sql, params) { this.sqls.push(sql); return super.execute(sql, params); }
  async select(sql, params) { this.sqls.push(sql); return super.select(sql, params); }
}

async function setup(Driver = NodeDriver) {
  const d = new Driver();
  await initSchema(d);
  const a = await createProfile(d, "甲");
  const b = await createProfile(d, "乙");
  return { d, a, b };
}

const importNhi = (d, pid, name = "nhi_labnorm.json") => nhiJsonAdapter.importSource(
  { bytes: new Uint8Array(readFileSync(new URL(name, FIXTURES))), name },
  d, null, { labEntries: LAB_ENTRIES, profileId: pid });

let seq = 0;
async function importApple(d, pid, records) {
  const f = path.join(tmp, `a${seq += 1}.xml`);
  writeFileSync(f, `<?xml version="1.0" encoding="UTF-8"?>\n<HealthData locale="zh_TW">\n${
    records.map(([type, ts, value]) => `<Record type="HKQuantityTypeIdentifier${type}"`
      + ` sourceName="測試" unit="x" startDate="${ts} +0800" endDate="${ts} +0800"`
      + ` value="${value}"/>`).join("\n")}\n</HealthData>\n`);
  const r = await appleHealthAdapter.importSource(
    await nodeFileSource(f), d, null, { profileId: pid });
  assert.equal(r.status, "ok");
  return r.report;
}

// 乙先有帶旗標的 Apple 紀錄與未對照檢驗
async function seedOther(d, b) {
  await importApple(d, b, [["BodyMass", "2024-01-01 08:00:00", 8.6]]);
  const store = new EngineStore(d);
  const { docId } = await store.registerSource(b, "b.json", "b".repeat(64), "nhi_json", "t");
  await store.insertFpRecord("lab_results", { x: "乙的檢驗" }, { profileId: b, docId,
    section: "r7", sourceIndex: 0, columns: { test_name_raw: "乙的檢驗",
      test_date: "1999-01-01" }, qualityFlags: "unmapped" });
}

test("健保匯入的報告與空庫匯入相同，不混入其他成員", async () => {
  const clean = await setup();
  const want = (await importNhi(clean.d, clean.a)).report;
  const { d, a, b } = await setup();
  await seedOther(d, b);
  const got = (await importNhi(d, a)).report;
  assert.ok(want.unmapped_lab_names.length > 0, "素材必須有未對照檢驗");
  assert.deepEqual(got.unmapped_lab_names, want.unmapped_lab_names);
  assert.deepEqual(got.quality_flags, want.quality_flags);
  assert.equal(got.quality_flags.out_of_range, undefined);
  assert.deepEqual(got.date_ranges, want.date_ranges);
  assert.deepEqual(got.date_ranges.apple_records, [null, null]);
  await clean.d.close(); await d.close();
});

test("健保匯入對 apple_records 只查最大 id 與新增列", async () => {
  const { d, a, b } = await setup(RecordingDriver);
  await seedOther(d, b);
  d.sqls = [];
  await importNhi(d, a);
  const touching = d.sqls.filter(s => s.includes("apple_records"));
  assert.ok(touching.length > 0, "沒有攔到任何語句＝斷言空過");
  for (const s of touching) {
    assert.ok(/MAX\(id\)/.test(s) || /WHERE id > \?/.test(s), `全表掃描：${s}`);
  }
  await d.close();
});

test("只匯入體重時 apple_records 仍有期間，且只反映新增列", async () => {
  const { d, a } = await setup();
  await importApple(d, a, [["BodyMass", "2020-01-01 08:00:00", 70]]);
  const r = await importApple(d, a, [["BodyMass", "2020-01-01 08:00:00", 70],
    ["BodyMass", "2024-05-01 08:00:00", 71], ["BodyMass", "2024-05-03 08:00:00", 72]]);
  assert.deepEqual(r.date_ranges.apple_records,
    ["2024-05-01 08:00:00", "2024-05-03 08:00:00"]);
  await d.close();
});

// 指紋相同、內容不同：以改寫既有列的 canonical 構造
async function collide(d, pid, oldRow) {
  const rec = { x: "同一筆" };
  const insert = (store, docId) => store.insertFpRecord("encounters", rec,
    { profileId: pid, docId, section: "r1", sourceIndex: 0, columns: { type: "visit" } });
  let store = new EngineStore(d);
  let { docId } = await store.registerSource(pid, "1", "1".repeat(64), "nhi_json", "t");
  assert.equal(await insert(store, docId), "inserted");
  await d.execute("UPDATE encounters SET canonical='不同內容'");
  if (oldRow) {
    store = new EngineStore(d);
    ({ docId } = await store.registerSource(pid, "2", "2".repeat(64), "nhi_json", "t"));
  }
  assert.equal(await insert(store, docId), "collision");
  assert.equal(await insert(store, docId), "collision");
  return buildIncremental(store, { sourceInfo: {}, sections: {} });
}

test("碰撞標在既有列：計 1 列，重複碰撞同一列不重複計", async () => {
  const { d, a } = await setup();
  assert.deepEqual((await collide(d, a, true)).quality_flags, { fingerprint_collision: 1 });
  await d.close();
});

test("碰撞標在本次新增的列：不與新增列統計重複計", async () => {
  const { d, a } = await setup();
  assert.deepEqual((await collide(d, a, false)).quality_flags, { fingerprint_collision: 1 });
  await d.close();
});

test("Apple 縮水重匯：旗標數等於縮水的日鍵數，之後的匯入不再列出", async () => {
  const { d, a } = await setup();
  const days = ["2026-01-01", "2026-01-02"];
  await importApple(d, a, days.flatMap(x =>
    [["StepCount", `${x} 08:00:00`, 1], ["StepCount", `${x} 09:00:00`, 2]]));
  await d.execute("DELETE FROM apple_records WHERE type_zh='步數'");
  const r = await importApple(d, a, days.map(x => ["StepCount", `${x} 08:00:00`, 1]));
  assert.equal(r.quality_flags.partial_reimport_skipped, 2);
  const next = await importApple(d, a, [["StepCount", "2026-02-01 08:00:00", 1]]);
  assert.deepEqual(next.quality_flags, {});
  await d.close();
});

const memSource = (bytes, size = bytes.length) => ({ size,
  async readAt(o, n) { return bytes.subarray(o, o + n); },
  async *stream() { yield bytes; } });
const importCpap = (d, pid, entries) => resmedEdfAdapter.importSourceSet(
  { rootName: "resmed", entries }, d, null, { profileId: pid });
// 同日兩段使用（multi_session）的 STR 檔
function strFile(startDate) {
  const map = { "Mask On": [600, 800], "Mask Off": [780, 900], "Mask Dur": [280],
    "Therapy Pres Me": [372], "Leak 95": [5], AHI: [24], AI: [24], HI: [0] };
  return makeEdf(STR_SIGNALS, [STR_SIGNALS.map(s => map[s.label] ?? [])], { startDate });
}

test("CPAP 多檔匯入：旗標數等於各檔新增列的合計", async () => {
  const { d, a } = await setup();
  const r = await importCpap(d, a, [
    { relPath: "A/STR.edf", source: memSource(strFile("27.03.22")) },
    { relPath: "B/STR.edf", source: memSource(strFile("28.03.22")) }]);
  assert.equal(r.status, "ok");
  assert.equal(r.report.source.new_files, 2);
  assert.equal(r.report.quality_flags.multi_session, 2);
  await d.close();
});

test("CPAP 整批超過大小上限：仍回報 ok", async () => {
  const { d, a } = await setup();
  const r = await importCpap(d, a,
    [{ relPath: "STR.edf", source: memSource(new Uint8Array(0), 9e6) }]);
  assert.equal(r.status, "ok");
  assert.deepEqual(r.report.quality_flags, {});
  await d.close();
});

test("import_stats 不含報告用的內部欄位", async () => {
  const { d, a } = await setup();
  await importApple(d, a, [["StepCount", "2026-01-01 08:00:00", 1]]);
  const [{ import_stats: s }] = await d.select("SELECT import_stats FROM source_documents");
  assert.deepEqual(Object.keys(JSON.parse(s)), ["inserted", "skipped_dup", "collisions"]);
  await d.close();
});

test("沒有基準值就產生增量報告：拋錯，不退回全庫統計", async () => {
  const { d } = await setup();
  await assert.rejects(
    buildIncremental(new EngineStore(d), { sourceInfo: {}, sections: {} }), /基準值/);
  await d.close();
});
