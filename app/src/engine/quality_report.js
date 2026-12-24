// 品質報告 JS 版（自 src/quality/quality_report.py 移植）。
// 結構依 design Implementation Contract：八個頂層欄位、順序固定。

export const TOP_KEYS = ["source", "sections", "date_ranges", "quality_flags",
  "unmapped_lab_names", "superseded_candidates", "stale_knowledge", "dedup"];

export function buildReport({ source, sections, dateRanges, qualityFlags,
  unmappedLabNames, supersededCandidates, staleKnowledge, dedup }) {
  const report = {
    source,
    sections,
    date_ranges: dateRanges,
    quality_flags: qualityFlags,
    unmapped_lab_names: unmappedLabNames,
    superseded_candidates: supersededCandidates,
    stale_knowledge: staleKnowledge,
    dedup,
  };
  if (JSON.stringify(Object.keys(report)) !== JSON.stringify(TOP_KEYS)) {
    throw new Error("報告頂層欄位順序不符 contract");
  }
  return report;
}

// 匯入後的增量報告：旗標、未對照檢驗名、日期範圍都只看本次新增的列。
// 不分範圍地統計會混入其他成員，也會在每次匯入時掃描整張 apple_records
// （issue #9）。
export async function buildIncremental(store, { sourceInfo, sections }) {
  const baseline = store.importBaseline;
  // 不退回全庫統計：那會讓全表掃描無聲復發
  if (!baseline) throw new Error("增量報告缺少匯入前的基準值（captureBaseline 未執行）");
  const qualityFlags = await store.qualityFlagCounts(baseline);
  // 標在既有列上的旗標不在新增列範圍內，以寫入當下的計數補上
  for (const [flag, n] of [["fingerprint_collision", store.collidedOldRows.size],
    ["partial_reimport_skipped", store.shrunkDays]]) {
    if (n) qualityFlags[flag] = (qualityFlags[flag] || 0) + n;
  }
  return buildReport({
    source: sourceInfo,
    sections,
    dateRanges: await dateRanges(store, baseline),
    qualityFlags,
    unmappedLabNames: await unmappedLabs(store, baseline),
    supersededCandidates: await supersededCount(store),
    staleKnowledge: [],
    dedup: { skipped_dup: store.stats.skipped_dup, collisions: store.stats.collisions },
  });
}

// 各資料表的代表性日期欄位。欄位名各表不同、且不是每張表都有值得報告的
// 日期（例如 apple_workouts 與 apple_records 期間重疊），所以這份對照無法
// 用 DDL 自動對帳，新增有日期的資料表時 MUST 手動評估要不要進來。
// 順序 MUST 與 Python 的 _date_ranges 一致（品質報告要逐位元組同構）。
const DATE_RANGE_COLUMNS = [
  ["encounters", "date"], ["lab_results", "test_date"],
  ["immunizations", "date"], ["body_measurements", "check_date"],
  ["apple_records", "start_ts"],
  // apple_daily 納入的理由：raw 清理後 apple_records 的範圍會縮水，
  // Apple 資料的完整期間要由彙總表扛（change apple-daily-aggregates）
  ["apple_daily", "day"],
  ["cpap_daily", "summary_date"], ["cpap_events", "session_date"],
  ["cpap_oximetry", "session_date"],
];

export async function dateRanges(store, baseline = null) {
  const out = {};
  for (const [table, col] of DATE_RANGE_COLUMNS) {
    const [row] = await store.driver.select(
      `SELECT MIN(${col}) lo, MAX(${col}) hi FROM ${table}`
      + " WHERE " + (baseline ? "id > ? AND " : "")
      + "quality_flags NOT LIKE '%epoch_placeholder_date%'"
      + " AND quality_flags NOT LIKE '%out_of_range%'",
      baseline ? [baseline[table]] : []);
    out[table] = [row.lo, row.hi];
  }
  return out;
}

async function unmappedLabs(store, baseline = null) {
  const rows = await store.driver.select(
    "SELECT DISTINCT test_name_raw FROM lab_results"
    + " WHERE " + (baseline ? "id > ? AND " : "")
    + "test_name_normalized IS NULL AND test_name_raw IS NOT NULL"
    + " ORDER BY test_name_raw", baseline ? [baseline.lab_results] : []);
  return rows.map(r => r.test_name_raw);
}

async function supersededCount(store) {
  // 弱組合鍵相同、指紋不同、跨批次（語意同 Python _superseded_count）
  const [row] = await store.driver.select(`
    SELECT COUNT(*) c FROM (
      SELECT facility_code, date, section, visit_seq FROM encounters
      WHERE facility_code IS NOT NULL AND date IS NOT NULL
      GROUP BY facility_code, date, section, visit_seq
      HAVING COUNT(DISTINCT record_fp) > 1
         AND COUNT(DISTINCT doc_id) > 1)`);
  return row.c;
}
