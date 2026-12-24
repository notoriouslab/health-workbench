"""品質報告：固定結構、欄位順序、增量 vs 全庫。"""
import pytest

from src.quality.quality_report import TOP_KEYS, build_full, build_incremental, render_text
from src.store.db import Store


def _seeded_store(tmp_path):
    s = Store(tmp_path / "q.sqlite")
    pid, _ = s.get_or_create_profile("測試")
    doc, _ = s.register_source(pid, "f.json", "b" * 64, "nhi_json", "1.0")
    s.insert_fp_record("lab_results", {"r7.10": "MYSTERY"}, profile_id=pid, doc_id=doc,
                       section="r7", source_index=0,
                       columns={"test_name_raw": "MYSTERY", "test_date": "2026-01-01"},
                       quality_flags="unmapped")
    s.commit()
    return s


def test_schema_complete(tmp_path):
    s = _seeded_store(tmp_path)
    full = build_full(s)
    assert list(full) == TOP_KEYS
    assert full["unmapped_lab_names"] == ["MYSTERY"]
    assert full["quality_flags"] == {"unmapped": 1}
    assert full["sections"]["r7"]["records"] == 1
    text = render_text(full)
    assert "品質報告" in text and "未對照檢驗名" in text
    s.close()


def test_schema_complete_empty_db(tmp_path):
    s = Store(tmp_path / "empty.sqlite")
    full = build_full(s)
    assert list(full) == TOP_KEYS  # 空庫也是完整結構
    assert full["unmapped_lab_names"] == []
    s.close()


def test_incremental_vs_full(tmp_path):
    s = _seeded_store(tmp_path)
    inc = build_incremental(s, source_info={"filename": "f.json", "adapter": "nhi_json"},
                            sections={"r7": {"status": "parsed", "records": 1}})
    assert list(inc) == TOP_KEYS  # 兩者共用同一結構
    assert inc["dedup"]["skipped_dup"] == {}
    assert inc["source"]["filename"] == "f.json"
    s.close()


def test_mapped_by_code_flag_is_auditable(tmp_path):
    """代碼後備的每一筆都要能稽核：進旗標統計，但不算「未對照」。

    lab-order-code-normalization T6.1：旗標統計由既有的逐表掃描自動彙總，
    不需要動品質報告契約，故一併釘住 TOP_KEYS 沒有多出鍵。
    """
    s = _seeded_store(tmp_path)
    pid = s.con.execute("SELECT id FROM profiles").fetchone()[0]
    doc = s.con.execute("SELECT id FROM source_documents").fetchone()[0]
    s.insert_fp_record("lab_results", {"r7.10": "LDL Chol"}, profile_id=pid, doc_id=doc,
                       section="r7", source_index=1,
                       columns={"test_name_raw": "LDL Chol", "order_code": "09044C",
                                "test_name_normalized": "LDL-C",
                                "test_date": "2026-01-02"},
                       quality_flags="mapped_by_code")
    s.commit()
    full = build_full(s)
    assert list(full) == TOP_KEYS                       # 契約未被觸動
    assert full["quality_flags"]["mapped_by_code"] == 1
    assert full["quality_flags"]["unmapped"] == 1
    # 「未對照檢驗名」只列真的沒對到的，代碼後備的那筆 MUST NOT 出現
    assert full["unmapped_lab_names"] == ["MYSTERY"]
    s.close()


# ---- 增量報告只統計本次新增的列（import-report-scope，issue #9） ----

def _lab(s, pid, doc, name, date, flags="unmapped"):
    return s.insert_fp_record("lab_results", {"r7.10": name}, profile_id=pid, doc_id=doc,
                              section="r7", source_index=0,
                              columns={"test_name_raw": name, "test_date": date},
                              quality_flags=flags)


def _reopened(tmp_path):
    """舊資料已在庫內，以新的 Store 模擬下一次匯入。"""
    _seeded_store(tmp_path).close()
    s = Store(tmp_path / "q.sqlite")
    pid = s.con.execute("SELECT id FROM profiles").fetchone()[0]
    return s, pid


def _incremental(s):
    return build_incremental(s, source_info={"filename": "n.json", "adapter": "nhi_json"},
                             sections={})


def test_incremental_only_counts_new_rows(tmp_path):
    s, _ = _reopened(tmp_path)
    other = s.con.execute("INSERT INTO profiles(display_name) VALUES('乙')").lastrowid
    doc, _ = s.register_source(other, "n.json", "c" * 64, "nhi_json", "1.0")
    _lab(s, other, doc, "NEW", "2026-02-02")
    inc, full = _incremental(s), build_full(s)
    assert inc["quality_flags"] == {"unmapped": 1}
    assert inc["unmapped_lab_names"] == ["NEW"]
    assert inc["date_ranges"]["lab_results"] == ["2026-02-02", "2026-02-02"]
    # 全庫報告不受影響
    assert full["quality_flags"] == {"unmapped": 2}
    assert full["unmapped_lab_names"] == ["MYSTERY", "NEW"]
    assert full["date_ranges"]["lab_results"] == ["2026-01-01", "2026-02-02"]
    s.close()


@pytest.mark.parametrize("old_row", [True, False])
def test_collision_counted_once(tmp_path, old_row):
    s, pid = _reopened(tmp_path)
    doc, _ = s.register_source(pid, "n.json", "c" * 64, "nhi_json", "1.0")
    name = "MYSTERY" if old_row else "NEW"
    if not old_row:
        _lab(s, pid, doc, name, "2026-02-02", flags="")
    s.con.execute("UPDATE lab_results SET canonical='不同內容'")
    assert _lab(s, pid, doc, name, "2026-02-02") == "collision"
    assert _lab(s, pid, doc, name, "2026-02-02") == "collision"
    assert _incremental(s)["quality_flags"] == {"fingerprint_collision": 1}
    s.close()


def test_shrunk_days_counted(tmp_path):
    s, pid = _reopened(tmp_path)
    s.register_source(pid, "a.xml", "c" * 64, "apple_health", "1.0")
    s.shrunk_days = 3
    assert _incremental(s)["quality_flags"] == {"partial_reimport_skipped": 3}
    s.close()


def test_incremental_requires_baseline(tmp_path):
    s, _ = _reopened(tmp_path)
    with pytest.raises(RuntimeError, match="基準值"):
        _incremental(s)
    s.close()


def test_render_text_states_scope(tmp_path):
    s = _seeded_store(tmp_path)
    inc = render_text(_incremental(s)).split("\n")
    assert "  本次新增 lab_results 期間：2026-01-01 ～ 2026-01-01" in inc
    assert "本次新增的品質旗標：unmapped×1" in inc
    assert "本次新增的未對照檢驗名：1 項" in inc
    full = render_text(build_full(s)).split("\n")
    assert "  lab_results 期間：2026-01-01 ～ 2026-01-01" in full
    assert "品質旗標：unmapped×1" in full
    assert "未對照檢驗名：1 項" in full
    s.close()
