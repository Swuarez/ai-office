#[test]
fn sqlite_fts5_and_core_crates_work() {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE VIRTUAL TABLE t USING fts5(title, body); INSERT INTO t VALUES('hello','world');",
    )
    .unwrap();
    let n: i64 = conn
        .query_row("SELECT COUNT(*) FROM t WHERE t MATCH 'hello'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(n, 1);
}
