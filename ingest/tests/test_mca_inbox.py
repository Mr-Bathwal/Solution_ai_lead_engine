"""The MCA inbox: an uploaded monthly file is loaded once, by the nightly run, and filed away."""
from leadengine import cli
from leadengine.config import load_settings
from leadengine.mca_inbox import inbox_status, load_inbox, sha256_file, waiting
from leadengine.sink import MongoSink

from test_mca import ROWS, make_report


def _quiet(*_a, **_k):
    pass


def test_a_new_file_is_loaded_once_and_filed_by_its_month(db, raw, tmp_path):
    inbox = tmp_path / "inbox"
    inbox.mkdir()
    f = inbox / "Incorporation-Report-20261005.xlsx"
    data = make_report(ROWS)                  # built once: openpyxl stamps the time into every workbook it writes
    f.write_bytes(data)
    (inbox / ".upload-123.part.xlsx").write_bytes(b"half written")       # an upload in progress is left alone
    (inbox / "notes.txt").write_text("not a workbook")
    digest = sha256_file(f)

    r = load_inbox(db, sink=MongoSink(db), rawstore=raw, inbox=inbox, log=_quiet)
    assert [x["file"] for x in r["loaded"]] == [f.name] and not r["failed"] and not r["duplicates"]
    assert r["loaded"][0]["period"] == "2026-09" and r["loaded"][0]["companies_up"] == 2
    assert (inbox / "loaded" / "2026-09" / f.name).exists() and not f.exists()
    run = db.ingest_runs.find_one({"_id": r["loaded"][0]["run"]})
    assert run["source"] == "mca_monthly" and run["status"] == "ok"
    assert run["params"] == {"file": f.name, "sha256": digest, "via": "inbox", "size": len(data)}
    assert db.source_records.count_documents({"source": "mca_monthly"}) == 2

    # the same file again, under another name: recognised by its content, not loaded twice
    again = inbox / "Incorporation-Report-20261005 (1).xlsx"
    again.write_bytes(data)
    assert sha256_file(again) == digest
    r2 = load_inbox(db, sink=MongoSink(db), rawstore=raw, inbox=inbox, log=_quiet)
    assert r2["duplicates"] == [{"file": again.name, "sha256": digest, "run": run["_id"]}] and not r2["loaded"]
    assert (inbox / "loaded" / "duplicates" / again.name).exists()
    assert db.ingest_runs.count_documents({"source": "mca_monthly"}) == 1
    assert waiting(inbox) == [] and inbox_status(inbox)["waiting"] == []


def test_a_file_that_is_not_the_report_is_set_aside_with_the_reason(db, raw, tmp_path):
    import io

    import openpyxl
    inbox = tmp_path / "inbox"
    inbox.mkdir()
    wb = openpyxl.Workbook()
    wb.active.append(["Some other spreadsheet"])
    buf = io.BytesIO()
    wb.save(buf)
    (inbox / "budget.xlsx").write_bytes(buf.getvalue())
    (inbox / "broken.xlsx").write_bytes(b"PK\x03\x04 not really a zip")

    r = load_inbox(db, sink=MongoSink(db), rawstore=raw, inbox=inbox, log=_quiet)
    assert sorted(x["file"] for x in r["failed"]) == ["broken.xlsx", "budget.xlsx"] and not r["loaded"]
    why = {x["file"]: x["why"] for x in r["failed"]}
    assert "not MCA's monthly incorporation report" in why["budget.xlsx"]
    assert (inbox / "failed" / "budget.xlsx").exists() and (inbox / "failed" / "budget.xlsx.why.txt").exists()
    assert (inbox / "failed" / "broken.xlsx").exists(), "nothing is deleted"
    assert inbox_status(inbox)["failed"] == ["broken.xlsx", "budget.xlsx"]
    assert db.ingest_runs.count_documents({"source": "mca_monthly", "status": {"$in": ["ok", "partial"]}}) == 0


def test_a_good_file_stays_in_the_inbox_when_the_engine_itself_fails(db, raw, tmp_path):
    import pytest

    class FullDisk:
        def put(self, *a, **kw):
            raise OSError(28, "No space left on device")

    inbox = tmp_path / "inbox"
    inbox.mkdir()
    (inbox / "Incorporation-Report-20261005.xlsx").write_bytes(make_report(ROWS))
    with pytest.raises(OSError):
        load_inbox(db, sink=MongoSink(db), rawstore=FullDisk(), inbox=inbox, log=_quiet)
    assert (inbox / "Incorporation-Report-20261005.xlsx").exists(), "not moved to failed/: the file is fine"
    assert not (inbox / "failed").exists()


def test_the_nightly_loads_the_inbox_first_and_alerts_on_a_bad_file(db, tmp_path, monkeypatch):
    import leadengine.enrich.waterfall as waterfall
    import leadengine.kb.build as kb_build
    import leadengine.need.leads as leads

    inbox = tmp_path / "inbox"
    inbox.mkdir()
    (inbox / "Incorporation-Report-20261105.xlsx").write_bytes(make_report(ROWS))
    (inbox / "wrong.xlsx").write_bytes(b"not a workbook")
    seen = {}

    class Vendorless:
        def __init__(self, *a, **kw):
            pass

        def run(self, month):
            return {}

    def need_run(db_, **kw):
        seen["mca_runs_before_need"] = db_.ingest_runs.count_documents({"source": "mca_monthly", "status": "ok"})
        return {"rules_engine_fallback": 7}

    monkeypatch.setattr(kb_build, "build", lambda *a, **kw: {"match": {}})
    monkeypatch.setattr(waterfall, "Waterfall", Vendorless)
    monkeypatch.setattr(leads, "run", need_run)
    st = load_settings({"LEADENGINE_ENV": "development", "RAW_STORE": str(tmp_path / "raw"), "MCA_INBOX": str(inbox)})
    code = cli.nightly(db, st, month="2026-11")
    assert seen["mca_runs_before_need"] == 1, "the uploaded file is in tonight's shortlist"
    run = db.ingest_runs.find_one({"source": "nightly"})
    assert run["stats"]["steps"]["mca_inbox"] == "failed" and run["status"] == "partial" and code == 1
    assert any("wrong.xlsx" in n for n in run["notes"])
    # a night when the platform's rules engine did not answer is never a quiet "ok"
    assert run["stats"]["steps"]["rules_engine"] == "failed" and any("did not answer for 7 companies" in n for n in run["notes"])


def test_loading_by_hand_checks_the_file_as_the_inbox_does(db, mongo_uri, tmp_path, monkeypatch, capsys):
    import io

    import openpyxl
    monkeypatch.setenv("MONGODB_URI", mongo_uri)
    monkeypatch.setenv("LEAD_DB", db.name)
    monkeypatch.setenv("RAW_STORE", str(tmp_path / "raw"))
    good = tmp_path / "Incorporation-Report-20261005.xlsx"
    good.write_bytes(make_report(ROWS))
    wb = openpyxl.Workbook()
    wb.active.append(["Some other spreadsheet"])
    buf = io.BytesIO()
    wb.save(buf)
    other = tmp_path / "budget.xlsx"
    other.write_bytes(buf.getvalue())
    broken = tmp_path / "broken.xlsx"
    broken.write_bytes(b"PK\x03\x04 not really a zip")

    assert cli.main(["ingest", "mca", str(good)]) == 0
    run = db.ingest_runs.find_one({"source": "mca_monthly"})
    assert run["params"]["sha256"] == sha256_file(good) and run["params"]["via"] == "cli", "the inbox sees it was loaded"
    assert cli.main(["ingest", "mca", str(other)]) == 1
    assert db.ingest_runs.find_one({"params.file": "budget.xlsx"})["status"] == "failed"
    assert cli.main(["ingest", "mca", str(broken), str(tmp_path / "missing.xlsx"), str(good)]) == 1
    err = capsys.readouterr().err
    assert "broken.xlsx: could not be read" in err and "missing.xlsx: no such file" in err
    assert db.ingest_runs.count_documents({"params.file": good.name}) == 2, "the good file after them is still loaded"


def test_a_file_whose_dates_could_not_be_read_is_repaired_by_uploading_it_again(db, raw, tmp_path, monkeypatch):
    """MCA changes its date format; the parser is taught the new one; the same file, uploaded again, fills in
    the cohorts the first load had to leave blank."""
    from leadengine.sources import mca

    inbox = tmp_path / "inbox"
    inbox.mkdir()
    data = make_report([(*ROWS[0][:3], "30|09|2026", *ROWS[0][4:]), (*ROWS[1][:3], "29|09|2026", *ROWS[1][4:])])
    ids = [ROWS[0][0], ROWS[1][0]]

    def upload():
        (inbox / "Incorporation-Report-20261005.xlsx").write_bytes(data)
        return load_inbox(db, sink=MongoSink(db), rawstore=raw, inbox=inbox, log=_quiet)

    upload()
    assert [db.companies.find_one({"_id": i}).get("cohort") for i in ids] == [None, None]
    known = mca.parse_date
    monkeypatch.setattr(mca, "parse_date", lambda v: known(v.replace("|", "-") if isinstance(v, str) else v))
    second = upload()
    assert len(second["loaded"]) == 1 and not second["duplicates"]
    assert [db.companies.find_one({"_id": i})["cohort"] for i in ids] == ["2026-09", "2026-09"]
    third = upload()
    assert len(third["duplicates"]) == 1 and not third["loaded"], "a file that was read whole is loaded once"
