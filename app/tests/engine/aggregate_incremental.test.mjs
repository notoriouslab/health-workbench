// Apple 每日彙總只重算有新增資料的日期（change apple-incremental-aggregate）。
// 核心主張是「變快但結果不變」，所以每個情境都拿凍結的全表重算版本逐列比對。
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { NodeDriver } from "../../src/store/node_driver.js";
import { initSchema } from "../../src/store/schema.js";
import { appleHealthAdapter } from "../../src/adapters/apple_health.js";
import { importAggregateStatements, backfillStatements } from "../../src/engine/aggregate.js";
import { FULL_RESCAN_SQL } from "../helpers/aggregate_full_rescan.mjs";
import { nodeFileSource } from "../helpers/node_source.mjs";

const TYPES = { 步數: "HKQuantityTypeIdentifierStepCount",
  心率: "HKQuantityTypeIdentifierHeartRate", 體重: "HKQuantityTypeIdentifierBodyMass",
  睡眠: "HKCategoryTypeIdentifierSleepAnalysis" };

async function freshDb() {
  const d = new NodeDriver();
  await initSchema(d);
  await d.execute("INSERT INTO profiles(id, display_name) VALUES (1,'甲'),(2,'乙')");
  return d;
}

const maxId = async (d) =>
  (await d.select("SELECT COALESCE(MAX(id),0) m FROM apple_records"))[0].m;

// row = [成員, 中文型別, 開始, 值, 來源]；睡眠的值是識別字，一律 10 分鐘
async function insertRaw(d, doc, rows) {
  await d.execute("INSERT INTO source_documents(id, profile_id, filename, sha256,"
    + " adapter, adapter_version) VALUES (?,1,'x',?,'apple_health','t')", [doc, `h${doc}`]);
  await d.batchInsert("apple_records", ["profile_id", "doc_id", "type", "type_zh",
    "start_ts", "end_ts", "value_numeric", "value_text", "source_name"],
  rows.map(([p, zh, ts, v, src]) => [p, doc, TYPES[zh], zh, ts,
    zh === "睡眠" ? ts.replace(":00:00", ":10:00") : ts,
    zh === "睡眠" ? null : v, zh === "睡眠" ? v : null, src]), { ignore: true });
}

const runNew = async (d, sinceId) => {
  for (const { sql, params } of importAggregateStatements()) {
    await d.execute(sql, Array(params).fill(sinceId));
  }
};
const runOld = async (d, doc) => {
  for (const [i, sql] of FULL_RESCAN_SQL.entries()) await d.execute(sql, i === 0 ? [doc] : []);
};

const daily = (d) => d.select("SELECT profile_id, type_zh, day, source_name, doc_id, n,"
  + " min_v, max_v, extra_json, quality_flags, sum_v, avg_v FROM apple_daily"
  + " ORDER BY profile_id, type_zh, day, source_name");

function assertSame(got, want, label) {
  const split = (rows) => rows.map(({ sum_v, avg_v, ...rest }) => rest);
  assert.deepEqual(split(got), split(want), label);
  got.forEach((g, i) => {
    for (const k of ["sum_v", "avg_v"]) {
      const a = g[k], b = want[i][k];
      assert.ok(a === b || Math.abs(a - b) <= 1e-12 * Math.abs(b), `${label} ${k}: ${a} vs ${b}`);
    }
  });
}

// 兩個庫走相同步驟，各用新舊語句；步驟是一批 raw，或一句模擬清理的 SQL
async function compare(steps) {
  const [a, b] = [await freshDb(), await freshDb()];
  let doc = 0, last;
  for (const step of steps) {
    if (typeof step === "string") {
      for (const d of [a, b]) assert.ok((await d.execute(step)).changes > 0, "清理沒有作用");
      continue;
    }
    doc += 1;
    const since = await maxId(a);
    await insertRaw(a, doc, step);
    await insertRaw(b, doc, step);
    await runNew(a, since);
    await runOld(b, doc);
    last = await daily(a);
    assertSame(last, await daily(b), `第 ${doc} 次匯入`);
  }
  await a.close(); await b.close();
  return last;
}

const at = (day, h) => `2026-01-0${day} 0${h}:00:00`;
const FIRST = [
  [1, "步數", at(1, 1), 0.1, "手機"], [1, "步數", at(1, 2), 0.2, "手機"],
  [1, "步數", at(1, 3), 0.7, "手錶"], [1, "步數", at(1, 4), 5, "手錶"],
  [1, "步數", at(2, 1), 30, "手機"], [1, "心率", at(1, 1), 60, "手錶"],
  [1, "體重", at(1, 1), 70, "體重計"], [1, "步數", at(3, 1), 7, null],
  [1, "睡眠", at(1, 1), "InBed", "手錶"], [1, "睡眠", at(1, 2), "Core", "手錶"],
  [1, "心率", "1970-01-02 00:00:00", 50, "手錶"], [1, "心率", "", 40, "手錶"],
  [2, "步數", at(1, 1), 900, "手機"], [2, "睡眠", at(1, 1), "InBed", "手機"],
];

test("等價：首次匯入（含空日期、1970 佔位日期、睡眠、兩位成員）", async () => {
  const rows = await compare([FIRST]);
  assert.ok(rows.some(r => r.day === "") && rows.some(r => r.day === "1970-01-02"));
  assert.ok(rows.some(r => r.extra_json?.includes("Core")));
});

test("等價：整份重匯多出同日新增、新日期、同日另一來源、空日期", async () => {
  await compare([FIRST, [...FIRST, [1, "步數", at(1, 5), 0.4, "手機"],
    [1, "步數", at(4, 1), 11, "手機"], [1, "心率", at(2, 1), 61, "手環"],
    [1, "心率", "", 41, "手錶"], [1, "睡眠", at(1, 3), "Core", "手錶"]], [...FIRST]]);
});

test("等價：raw 清理後，同日另一來源新增不影響既有來源", async () => {
  const rows = await compare([FIRST,
    "DELETE FROM apple_records WHERE source_name='手錶' AND start_ts LIKE '%04:00:00'",
    [[1, "步數", at(1, 6), 3, "手機"]]]);
  const watch = rows.find(r => r.profile_id === 1 && r.type_zh === "步數"
    && r.day === "2026-01-01" && r.source_name === "手錶");
  assert.equal(watch.n, 2, "未觸及的來源不得被重算");
  assert.equal(watch.quality_flags, "", "未觸及的來源不得被標記縮水");
});

test("等價：raw 全部清理後部分重匯，縮水旗標相同", async () => {
  const rows = await compare([FIRST, "DELETE FROM apple_records WHERE id > 0",
    [FIRST[0], FIRST[2]]]);
  assert.ok(rows.some(r => r.quality_flags === "partial_reimport_skipped"));
});

test("查詢計畫：匯入路徑不掃描整張 apple_records", async () => {
  const d = await freshDb();
  await insertRaw(d, 1, FIRST);
  const stmts = importAggregateStatements().filter(s => /\bapple_records\b/.test(s.sql));
  assert.equal(stmts.length, 3, "讀 raw 的語句應為觸及鍵、每日統計、睡眠三句");
  // 只斷言「不是 SCAN」不夠：只用到 profile_id 的 SEARCH 一樣會讀完該成員全部的列
  const byDay = /^SEARCH r USING .*uq_apple \(profile_id=\? AND type=\? AND start_ts>\? AND start_ts<\?\)/;
  const expected = [/^SEARCH apple_records USING INTEGER PRIMARY KEY \(rowid>\?\)/, byDay, byDay];
  for (const [i, { sql, params }] of stmts.entries()) {
    const args = Array(params).fill(5);
    const plan = (await d.select(`EXPLAIN QUERY PLAN ${sql}`, args)).map(r => r.detail);
    const raw = plan.filter(p => /^(SEARCH|SCAN) (r|apple_records)\b/.test(p));
    assert.equal(raw.length, 1, plan.join("\n"));
    assert.match(raw[0], expected[i]);
    await d.execute(sql, args);
  }
  await d.close();
});

test("v5→v6 回填語句維持原樣", () => {
  assert.equal(createHash("sha256").update(JSON.stringify(backfillStatements())).digest("hex"),
    "88475d11f9fb8f5d369bb31b9c4229af3d278cc667d405c2534952dff247b04f");
});

// adapter 傳錯門檻（拿 doc_id 當 id）不會報錯，只會算錯，所以兩個方向各釘一次
const tmp = mkdtempSync(path.join(tmpdir(), "hwb-agginc-"));
let seq = 0;
async function importXml(d, rows) {
  const f = path.join(tmp, `${seq += 1}.xml`);
  writeFileSync(f, `<?xml version="1.0"?>\n<HealthData>\n${rows.map(([src, ts, v]) =>
    `<Record type="${TYPES.步數}" sourceName="${src}" startDate="${ts} +0800"`
    + ` endDate="${ts} +0800" value="${v}"/>`).join("\n")}\n</HealthData>\n`);
  const r = await appleHealthAdapter.importSource(
    await nodeFileSource(f), d, null, { profileId: 1 });
  assert.equal(r.status, "ok");
}

test("adapter：doc_id 大於所有紀錄 id 時仍算出彙總", async () => {
  const d = await freshDb();
  await insertRaw(d, 1000, []);
  await importXml(d, [["手機", at(1, 1), 4]]);
  assert.deepEqual((await daily(d)).map(r => [r.day, r.n, r.sum_v]), [["2026-01-01", 1, 4]]);
  await d.close();
});

test("adapter：doc_id 小於既有紀錄 id 時不重算未觸及的日期", async () => {
  const d = await freshDb();
  await importXml(d, [1, 2, 3, 4, 5].map(h => ["手機", at(1, h), h]));
  await d.execute("DELETE FROM apple_records WHERE start_ts=?", [at(1, 1)]);
  await importXml(d, [["手機", at(2, 1), 9]]);
  assert.deepEqual((await daily(d)).map(r => [r.day, r.n, r.quality_flags]),
    [["2026-01-01", 5, ""], ["2026-01-02", 1, ""]]);
  await d.close();
});
