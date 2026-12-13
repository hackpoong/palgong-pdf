//! 검색 속도 재기 (6-6·6-7차 최적화). 앱에는 들어가지 않는다.
//! 사용: cargo run --release -p finder-core --example benchsearch -- <index.db 복사본>
use std::path::PathBuf;
use std::time::Instant;

use finder_core::search::query::{search_with_options, start_browse_cache, SearchFilters};

fn run_filtered(
    r: &finder_core::db::DbReader,
    label: &str,
    q: &str,
    flat: bool,
    sort: &str,
    offset: usize,
    kinds: Vec<&str>,
    date_from: Option<i64>,
) {
    let f = SearchFilters {
        split: !flat,
        flat,
        kinds: kinds.into_iter().map(String::from).collect(),
        date_from,
        ..Default::default()
    };
    let mut times = Vec::new();
    let mut total = 0;
    let mut first = String::new();
    for _ in 0..3 {
        let t = Instant::now();
        let res = r
            .with_conn(|c| search_with_options(c, q, Some(sort), Some(offset), Some(100), &f, false))
            .expect("search");
        times.push(t.elapsed().as_secs_f64() * 1000.0);
        total = res.total;
        first = res.items.first().map(|i| i.name.clone()).unwrap_or_default();
    }
    println!(
        "{label}\t{}\t{sort}\t+{offset}\t{:?}\t건수 {total}\t첫 {:.1}ms\t다음 {:.1}ms {:.1}ms\t맨앞 {first}",
        if flat { "목록" } else { "카드" },
        q,
        times[0],
        times[1],
        times[2]
    );
}

fn run(r: &finder_core::db::DbReader, label: &str, q: &str, flat: bool, sort: &str, offset: usize) {
    run_filtered(r, label, q, flat, sort, offset, Vec::new(), None);
}

fn main() {
    let db = PathBuf::from(std::env::args().nth(1).expect("db 경로"));
    let (_w, r) = finder_core::db::open_db(&db).expect("open");
    let now_s = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let days30 = Some(now_s - 30 * 86400);
    let days365 = Some(now_s - 365 * 86400);

    for q in ["예산", "견적서", "회의 결과", "가"] {
        run(&r, "검색", q, false, "relRecent", 0);
    }
    run_filtered(&r, "조건(hwp)", "예산", false, "relRecent", 0, vec!["hwp"], None);
    run_filtered(&r, "조건(pdf)", "계획", false, "relRecent", 0, vec!["pdf"], None);
    run_filtered(&r, "조건(365일)", "예산", false, "relRecent", 0, Vec::new(), days365);
    run_filtered(&r, "조건(hwp+30일)", "예산", false, "relRecent", 0, vec!["hwp"], days30);
    run_filtered(&r, "빈+hwp", "", false, "relRecent", 0, vec!["hwp"], None);
    run_filtered(&r, "빈+pdf", "", false, "relRecent", 0, vec!["pdf"], None);
    run_filtered(&r, "빈+30일", "", false, "relRecent", 0, Vec::new(), days30);
    run_filtered(&r, "빈+hwp+30일", "", false, "relRecent", 0, vec!["hwp"], days30);
    for flat in [false, true] {
        run(&r, "예전", "", flat, "relRecent", 0);
    }
    run(&r, "예전", "", false, "name:asc", 0);

    start_browse_cache(&r, || println!("(뒤에서 다시 만듦)"));
    for flat in [false, true] {
        run(&r, "캐시", "", flat, "relRecent", 0);
        run(&r, "캐시", "", flat, "relRecent", 100);
        run(&r, "캐시", "", flat, "relRecent", 50000);
    }
    run(&r, "캐시", "", false, "name:asc", 0);
    run(&r, "캐시", "", false, "name:asc", 0);
}
