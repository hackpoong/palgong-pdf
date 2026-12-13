// 팔공PDF / 팔공 업무도구 통계 키 사전 (한 줄에 하나씩, 시트 분석 스크립트가 함께 읽는다)
// --- 기능별 공통 (<기능>.start / <기능>.done / <기능>.cancel / fail.<기능> / <기능>Ms.<구간>) ---
// open: 문서 열기
// view: 보기 모드·확대·화면 그림
// find: 문서 찾기·명령 찾기
// save: 문서 저장
// extract: 선택 쪽 PDF 추출
// split: 문서 분할 저장
// merge: PDF·이미지 병합
// compress: PDF 압축
// img2pdf: 이미지→PDF 변환
// hwp2pdf: 한글→PDF 변환
// pdf2hwpx: PDF→한글(HWPX) 변환
// pdf2img: PDF→이미지 내보내기
// images: 이미지 묶음 추출·복사·그림 OCR
// protect: 암호 설정
// unlock: 암호 해제
// ocr: 문자인식(OCR)
// print: 인쇄
// gwannae: 관내출장 지급명세서
// gwanoe: 관외출장 여비(열렸을 때만)
// nameplate: 명패 만들기
// engine: MuPDF 작업자 엔진
// app: 앱 일반·예상 밖 오류
// organize: 페이지 정리(회전·삭제·복제·이동·삽입)
// watermark: 워터마크
// crop: 페이지 자르기
// pnum: 머리글·쪽 번호
// mask: 개인정보 마스킹
// pen: 펜 그리기
// hl: 형광펜
// ul: 밑줄
// st: 취소선
// eraser: 지우개
// shape: 도형
// textedit: 텍스트 수정(기존 글자)
// textbox: 새 글상자
// note: 메모
// stamp: 도장
// imageins: 이미지 삽입
// scanclean: 스캔 문서 정리
// settings: 설정 변경
// update: 자동 업데이트
// startup: 앱 시작·복귀
// memory: 상주 메모리 압박·감축
// finder: 팔공Finder 색인·검색
// --- 진입 경로 (<기능>.via.<경로>) ---
// via.quick: 첫 화면·빠른 도구 카드
// via.side: 오른쪽 도구 레일·패널
// via.menu: 상단 메뉴
// via.key: 단축키
// via.ctx: 우클릭 메뉴
// via.toolbar: 상단 도구 막대
// via.find: 명령 찾기(Ctrl+K/검색)
// via.drop: 파일 끌어 놓기
// via.verb: 탐색기 우클릭 바로 실행
// via.finder: 팔공Finder에서 실행
// --- 오른쪽 도구 패널 (<패널>.panel.<open|apply|noapply>) ---
// panel.open: 도구 패널 열림
// panel.apply: 도구 패널에서 실행·적용함
// panel.noapply: 도구 패널을 열고 적용 없이 닫음
// --- 문서 종류 (doc.kind.<종류>, 열 때 한 번) ---
// doc.kind.hwp: 한글(한컴)에서 만든 PDF
// doc.kind.office: MS 오피스·인쇄 드라이버 PDF
// doc.kind.oz: OZ 리포트 PDF
// doc.kind.unidocs: 유니닥스 PDF
// doc.kind.browser: Chrome·Edge·Skia 등 브라우저 PDF
// doc.kind.scan: 글자 층 없는 이미지 쪽이 절반 넘는 스캔 PDF
// doc.kind.other: 그 밖의 제작 도구 PDF
// doc.kind.unknown: 제작 도구 정보 없음
// --- 예상 오류 (err.<코드>) ---
// err.<CODE>: 예상된 오류 코드별 발생 횟수(원문 제외)
// --- 설치·업데이트·하루 사용 ---
// install.new: 새 설치 첫 실행
// install.update: 이전 판에서 업데이트 후 첫 실행
// install.same: 같은 판 재확인
// from.<ver>: 업데이트 직전 버전(major.minor.patch)
// update.check.auto|manual.<unconfigured|latest|downloaded|already|error>: 업데이트 확인 결과
// update.install.trigger|restart|close: 업데이트 설치 실행([지금 다시 시작]·닫을 때)
// day.launch: 하루 실행·창 복귀 횟수
// day.fg.<5|30|120|120+>: 하루 포그라운드 활성 시간 구간(분)
// day.docs.<0|1|2-5|6-20|21+>: 하루 연 문서 수 구간
// --- 기능별 세부 키 ---
// open.tab.new|reuse|reject|cancel: 새 탭·기존 탭·형식 거부·선택 취소
// open.unlock.0|1|2+: 암호 해제 재시도 횟수 구간
// view.mode.single|cont|two|side: 보기 방식 전환
// view.zoom.fit|custom: 맞춤·직접 확대 전환
// view.paint.cache|redraw: 화면 캐시 적중·다시 그림
// find.doc.hit|zero|partial|cancel: 문서 찾기 결과
// find.cmd.done|cancel: 명령 찾기 결과
// save.kind.unchanged|new|overwrite: 저장 유형
// save.conflict.rename|overwrite|cancel: 저장 충돌 선택
// save.inc.req|inc|full: 증분 저장 요청·실제 증분·전체 재작성
// save.write.done|fail: 파일 쓰기 결과
// save.reload.done|fail: 저장 후 탭 다시 읽기 결과
// print.layout.single|nup|tile: 인쇄 배치
// print.prep.cancel: 인쇄 준비 중단
// print.ui_closed: 인쇄 대화상자 열림·닫힘(실제 출력 결과 미상)
// print.direct.done|fail: 직접 인쇄 요청 결과
// print.dpi_down: 인쇄 해상도 하향 적용
// organize.op.rotate|delete|dup|move|insert: 페이지 정리 조작 종류
// organize.pages.<0|1|2-5|6-20|21+>: 페이지 정리 대상 쪽 수 구간
// edit.undo|redo: 실행 취소·다시 실행
// edit.close.save|discard|cancel: 편집 문서 닫기 선택
// export.pages.<0|1|2-5|6-20|21+>: 추출·분할 선택 쪽 수 구간
// export.files.<0|1|2-5|6-20|21+>: 추출·분할 출력 파일 수 구간
// export.res.zero|partial|all: 추출·분할 출력 결과
// merge.files.<0|1|2-5|6-20|21+>: 병합 입력 파일 수 구간
// merge.mix.pdf|mixed|img: 병합 입력 구성
// merge.add.all|partial|fail: 병합 입력 추가 결과
// merge.write.done|fail: 병합 저장 결과
// compress.preset.basic|strong: 압축 강도
// compress.ratio.grow|0-20|20-50|50+: 압축 절감률 구간
// compress.dpi_down: 압축 해상도 하향 적용
// scanclean.preview|apply|changed|unchanged|ocr_unavail: 스캔 정리 동작·결과
// scanclean.blank.<0|1|2-5|6-20|21+>: 스캔 정리 빈 쪽 삭제 수 구간
// ocr.offer.accept|decline|unavail: OCR 제안 수락·거절·사용 불가
// ocr.engine.ko|profile|none: 사용된 OCR 엔진 종류
// ocr.hit.<0|0-50|50-100|100>: OCR 글자 추출 성공 쪽 비율 구간
// ocr.partial.<0|0-50|50-100|100>: OCR 중단 전 처리 비율 구간
// hwpx.img.<0|0-50|50-100|100>: PDF→한글 그림 대체 쪽 비율 구간
// hwpx.ocr.<0|0-50|50-100|100>: PDF→한글 OCR 사용 쪽 비율 구간
// hwpx.tables.<0|1|2-5|6-20|21+>: PDF→한글 변환 표 수 구간
// hwpx.complex_table: PDF→한글 복잡한 표 포함
// hwpx.font_sub: PDF→한글 글꼴 대체 발생
// hwp.ext.hwp|hwpx: 한글→PDF 원본 확장자
// hwp.access_wait: 한글 접근 허용 대화상자 대기 발생
// hwp.beside.done|fail: 한글→PDF 원본 옆 쓰기 결과
// img2pdf.files.<0|1|2-5|6-20|21+>: 이미지→PDF 입력 개수 구간
// pdf2img.fmt.png|jpeg: PDF→이미지 출력 형식
// pdf2img.dpi_down: PDF→이미지 해상도 하향
// pdf2img.files.<0|1|2-5|6-20|21+>: PDF→이미지 저장 건수 구간
// images.act.extract|save1|copy1|copypage|ocr: 이미지 추출·복사 동작
// images.res.done|fail|cancel: 이미지 추출·복사 결과
// imageins.act.add|crop|reset: 이미지 삽입 추가·자르기·원본 비율 복원
// imageins.res.done|cancel: 이미지 삽입 완료·취소
// mask.mode.manual|find|auto: 마스킹 방식(수동·검색 일괄·자동 검토)
// mask.res.exported|cleared|unexported: 마스킹 후 출력·해제·미출력 종료
// textedit.act.edit|delete|box: 텍스트 수정·삭제·글상자
// textedit.res.done|cancel: 텍스트 수정 확정·취소
// textedit.font.orig|sub: 텍스트 수정 원본 글꼴 유지·대체
// stamp.act.place|cutout|sign: 도장 찍기·배경 자르기·직접 서명
// stamp.res.done|cancel: 도장 작업 완료·취소
// note.act.new|edit|open|empty_close: 메모 새 작성·수정·열기·빈 초안 닫기
// annot.<hl|ul|st|pen|shape|eraser|watermark|pnum>.<apply|change|remove>: 표시·꾸미기 신규·변경·제거
// gwannae.read.all|partial|fail: 관내출장 읽기 결과
// gwannae.restore.done|cancel: 관내출장 기존 작업 복원
// gwannae.out.pdf|upload|evidence: 관내출장 출력 종류
// gwanoe.read.done|fail: 관외출장 읽기 결과
// gwanoe.restore.done|cancel: 관외출장 복원
// gwanoe.out.pdf|upload|travel: 관외출장 출력 종류
// nameplate.val.ok|invalid: 명패 입력 검사
// nameplate.out.pdf|print: 명패 출력 종류
// nameplate.pages.<0|1|2-5|6-20|21+>: 명패 출력 장수 구간
// setting.<quickStart|restorePage|rememberDir>.<on|off>: 설정 변경
// startup.kind.cold|resident|install: 시작 유형
// startup.abort_before_show: 창 표시 전 종료
// engine.worker.viewer|export|spare: 엔진 작업자 종류
// engine.cmd.open|render|edit: 엔진 중단 명령 계열
// engine.res.crash|timeout: 엔진 중단 원인
// engine.recover.done|fail|cancel: 엔진 복구 결과
// mem.pressure: 메모리 압박 수신
// mem.reduce.done|cancel: 메모리 감축 결과
// mem.<show|hide|restore>.<150|300|600|600+>: 단계별 프로세스 전용 메모리 구간(MiB)
// finder.search: 팔공Finder 검색 횟수
// finder.index.run: 팔공Finder 색인 완료 횟수
// finder.docs.total|ok|drm: 팔공Finder 전체·색인 완료·문서보안(DRM) 문서 수
// finder.ext.<확장자>: 팔공Finder 형식별 문서 수
// finder.large.50_100|100_200|200+: 팔공Finder 큰 파일 용량 분포
// finder.large.files|ms_sum|ms_max: 팔공Finder 큰 파일 처리 건수·합계·최대 시간(ms)
// finder.scan.files|ocr_pages_sum: 팔공Finder 스캔 파일 수·OCR 쪽수 합계
// finder.ocr.files|ms_sum|ms_max: 팔공Finder OCR 처리 건수·합계·최대 시간(ms)
// finder.fast_index.on|off|blocked|outdated: 팔공Finder 빠른 색인 서비스 상태
// finder.fast_scan.run|secs_sum|secs_max: 팔공Finder 빠른 색인 훑기 횟수·합계·최대 시간(초)
// finder.err.<drm|encrypted|corrupt|too_large|timeout|crashed|no_text>: 팔공Finder 오류 종류별 수

export const FEATURES = new Set([
  'open', 'view', 'find', 'save', 'extract', 'split', 'merge', 'compress',
  'img2pdf', 'hwp2pdf', 'pdf2hwpx', 'pdf2img', 'images', 'protect', 'unlock',
  'ocr', 'print', 'gwannae', 'gwanoe', 'nameplate', 'engine', 'app', 'organize',
  'watermark', 'crop', 'pnum', 'mask', 'pen', 'hl', 'ul', 'st', 'eraser',
  'shape', 'textedit', 'textbox', 'note', 'stamp', 'imageins', 'scanclean',
  'settings', 'update', 'startup', 'memory', 'finder'
]);

export const TIMES = new Set([
  'open', 'view', 'find', 'save', 'extract', 'split', 'merge', 'compress',
  'img2pdf', 'hwp2pdf', 'pdf2hwpx', 'pdf2img', 'images', 'protect', 'unlock',
  'ocr', 'print', 'gwannae', 'gwanoe', 'nameplate', 'engine', 'scanclean'
]);

export const VIA_SOURCES = new Set(['quick', 'side', 'menu', 'key', 'ctx', 'toolbar', 'find', 'drop', 'verb', 'finder']);

export const PANELS = new Set([
  'split', 'insert', 'extract', 'watermark', 'crop', 'pnum', 'mask', 'scanClean',
  'ocr', 'textedit', 'stamp', 'images', 'gwannae', 'gwanoe', 'memoList', 'save',
  'printNup', 'printTile'
]);

export const DOC_KINDS = new Set(['hwp', 'office', 'oz', 'unidocs', 'browser', 'scan', 'other', 'unknown']);

export const EXPECTED = new Set([
  'EBUSY', 'ENOENT', 'EACCES', 'EPERM', 'ENOSPC', 'EROFS', 'EIO',
  'PASSWORD_REQUIRED', 'PASSWORD_WRONG', 'CANCELED', 'CANCELLED', 'FILE_TOO_LARGE',
  'BADPDF', 'NO_FILE', 'NOGLYPH', 'ENGINE_TIMEOUT', 'TIMEOUT', 'UNSUPPORTED', 'EMPTY',
  'HWP_MISSING', 'HWP_CANCELED', 'HWP_BUSY', 'OCR_UNAVAILABLE', 'PRINT_FAILED', 'PRINTER_UNAVAILABLE'
]);

export const DURATIONS = [250, 1000, 3000, 10000, 30000, 120000];
export const FILE_SIZES = [1, 10, 50, 100, 500];
export const PAGE_COUNTS = [2, 11, 51, 201, 1001];

export const KEY_DOCS = {
  'open': '문서 열기', 'view': '보기·확대·렌더', 'find': '찾기', 'save': '저장',
  'extract': '추출', 'split': '분할', 'merge': '병합', 'compress': '압축',
  'img2pdf': '이미지→PDF', 'hwp2pdf': '한글→PDF', 'pdf2hwpx': 'PDF→한글', 'pdf2img': 'PDF→이미지',
  'images': '이미지 추출·복사', 'protect': '암호 설정', 'unlock': '암호 해제', 'ocr': '문자인식(OCR)',
  'print': '인쇄', 'gwannae': '관내출장', 'gwanoe': '관외출장', 'nameplate': '명패',
  'engine': 'PDF 엔진', 'app': '앱 일반', 'organize': '페이지 정리', 'watermark': '워터마크',
  'crop': '자르기', 'pnum': '쪽 번호·머리글', 'mask': '마스킹', 'pen': '펜',
  'hl': '형광펜', 'ul': '밑줄', 'st': '취소선', 'eraser': '지우개',
  'shape': '도형', 'textedit': '텍스트 수정', 'textbox': '새 글상자', 'note': '메모',
  'stamp': '도장', 'imageins': '이미지 삽입', 'scanclean': '스캔 정리',
  'settings': '설정', 'update': '업데이트', 'startup': '시작·복귀', 'memory': '메모리', 'finder': '팔공Finder',
  'day.launch': '하루 실행·복귀 횟수',
  'day.fg': '하루 포그라운드 시간 구간(분)',
  'day.docs': '하루 연 문서 수 구간',
  'install.new': '새 설치 첫 실행',
  'install.update': '업데이트 후 첫 실행',
  'install.same': '같은 버전 실행',
  'print.ui_closed': '인쇄 대화상자 닫힘(결과 미상)',
  'print.direct.done': '직접 인쇄 요청 성공',
  'print.direct.fail': '직접 인쇄 요청 실패',
  'finder.search': 'Finder 검색 횟수',
  'finder.index.run': 'Finder 색인 완료 횟수',
  'finder.docs.total': 'Finder 색인 대상 전체 문서 수',
  'finder.docs.ok': 'Finder 색인 완료 문서 수',
  'finder.docs.drm': 'Finder 문서보안(DRM) 파일 수',
  'finder.large.50_100': 'Finder 큰 파일 50~100MB 수',
  'finder.large.100_200': 'Finder 큰 파일 100~200MB 수',
  'finder.large.200+': 'Finder 큰 파일 200MB 초과 수',
  'finder.scan.files': 'Finder 스캔(OCR) 문서 수',
  'finder.scan.ocr_pages_sum': 'Finder OCR 완료 누적 쪽수',
  'finder.fast_index.on': 'Finder 빠른 색인 켜짐',
  'finder.fast_index.off': 'Finder 빠른 색인 꺼짐',
  'finder.fast_index.blocked': 'Finder 빠른 색인 막힘',
  'finder.fast_index.outdated': 'Finder 빠른 색인 업데이트 필요',
  'finder.fast_scan.run': 'Finder 빠른 색인 훑기 횟수',
  'finder.fast_scan.secs_sum': 'Finder 빠른 색인 훑기 시간 합계(초)',
  'finder.fast_scan.secs_max': 'Finder 빠른 색인 훑기 최대 시간(초)',
  'finderFastScan': 'Finder 빠른 색인 훑기'
};

const EXACT_USE_KEYS = new Set([
  'install.new', 'install.update', 'install.same',
  'day.launch', 'day.fg.5', 'day.fg.30', 'day.fg.120', 'day.fg.120+',
  'day.docs.0', 'day.docs.1', 'day.docs.2-5', 'day.docs.6-20', 'day.docs.21+',
  'open.tab.new', 'open.tab.reuse', 'open.tab.reject', 'open.tab.cancel',
  'open.unlock.0', 'open.unlock.1', 'open.unlock.2+',
  'view.mode.single', 'view.mode.cont', 'view.mode.two', 'view.mode.side',
  'view.zoom.fit', 'view.zoom.custom', 'view.paint.cache', 'view.paint.redraw',
  'find.doc.hit', 'find.doc.zero', 'find.doc.partial', 'find.doc.cancel',
  'find.cmd.done', 'find.cmd.cancel',
  'save.kind.unchanged', 'save.kind.new', 'save.kind.overwrite',
  'save.conflict.rename', 'save.conflict.overwrite', 'save.conflict.cancel',
  'save.inc.req', 'save.inc.inc', 'save.inc.full',
  'save.write.done', 'save.write.fail', 'save.reload.done', 'save.reload.fail',
  'print.layout.single', 'print.layout.nup', 'print.layout.tile',
  'print.prep.cancel', 'print.ui_closed', 'print.direct.done', 'print.direct.fail', 'print.dpi_down',
  'organize.op.rotate', 'organize.op.delete', 'organize.op.dup', 'organize.op.move', 'organize.op.insert',
  'edit.undo', 'edit.redo', 'edit.close.save', 'edit.close.discard', 'edit.close.cancel',
  'export.res.zero', 'export.res.partial', 'export.res.all',
  'merge.mix.pdf', 'merge.mix.mixed', 'merge.mix.img',
  'merge.add.all', 'merge.add.partial', 'merge.add.fail', 'merge.write.done', 'merge.write.fail',
  'compress.preset.basic', 'compress.preset.strong',
  'compress.ratio.grow', 'compress.ratio.0-20', 'compress.ratio.20-50', 'compress.ratio.50+', 'compress.dpi_down',
  'scanclean.preview', 'scanclean.apply', 'scanclean.changed', 'scanclean.unchanged', 'scanclean.ocr_unavail',
  'ocr.offer.accept', 'ocr.offer.decline', 'ocr.offer.unavail',
  'ocr.engine.ko', 'ocr.engine.profile', 'ocr.engine.none',
  'hwpx.complex_table', 'hwpx.font_sub',
  'hwp.ext.hwp', 'hwp.ext.hwpx', 'hwp.access_wait', 'hwp.beside.done', 'hwp.beside.fail', 'hwp.via.verb', 'hwp.via.finder',
  'pdf2img.fmt.png', 'pdf2img.fmt.jpeg', 'pdf2img.dpi_down',
  'images.act.extract', 'images.act.save1', 'images.act.copy1', 'images.act.copypage', 'images.act.ocr',
  'images.res.done', 'images.res.fail', 'images.res.cancel',
  'imageins.act.add', 'imageins.act.crop', 'imageins.act.reset', 'imageins.res.done', 'imageins.res.cancel',
  'mask.mode.manual', 'mask.mode.find', 'mask.mode.auto',
  'mask.res.exported', 'mask.res.cleared', 'mask.res.unexported',
  'textedit.act.edit', 'textedit.act.delete', 'textedit.act.box', 'textedit.res.done', 'textedit.res.cancel',
  'textedit.font.orig', 'textedit.font.sub',
  'stamp.act.place', 'stamp.act.cutout', 'stamp.act.sign', 'stamp.res.done', 'stamp.res.cancel',
  'note.act.new', 'note.act.edit', 'note.act.open', 'note.act.empty_close',
  'gwannae.read.all', 'gwannae.read.partial', 'gwannae.read.fail',
  'gwannae.restore.done', 'gwannae.restore.cancel',
  'gwannae.out.pdf', 'gwannae.out.upload', 'gwannae.out.evidence',
  'gwanoe.read.done', 'gwanoe.read.fail',
  'gwanoe.restore.done', 'gwanoe.restore.cancel',
  'gwanoe.out.pdf', 'gwanoe.out.upload', 'gwanoe.out.travel',
  'nameplate.val.ok', 'nameplate.val.invalid', 'nameplate.out.pdf', 'nameplate.out.print',
  'setting.quickStart.on', 'setting.quickStart.off',
  'setting.restorePage.on', 'setting.restorePage.off',
  'setting.rememberDir.on', 'setting.rememberDir.off',
  'startup.kind.cold', 'startup.kind.resident', 'startup.kind.install', 'startup.abort_before_show',
  'engine.worker.viewer', 'engine.worker.export', 'engine.worker.spare',
  'engine.cmd.open', 'engine.cmd.render', 'engine.cmd.edit',
  'engine.res.crash', 'engine.res.timeout',
  'engine.recover.done', 'engine.recover.fail', 'engine.recover.cancel',
  'mem.pressure', 'mem.reduce.done', 'mem.reduce.cancel',
  'update.install.trigger', 'update.install.restart', 'update.install.close',
  'finder.search', 'finder.index.run', 'finder.docs.total', 'finder.docs.ok', 'finder.docs.drm',
  'finder.large.50_100', 'finder.large.100_200', 'finder.large.200+',
  'finder.scan.files', 'finder.scan.ocr_pages_sum',
  'finder.fast_index.on', 'finder.fast_index.off', 'finder.fast_index.blocked', 'finder.fast_index.outdated',
  'finder.fast_scan.run'
]);

const COUNT_BUCKET_PREFIXES = new Set([
  'organize.pages', 'export.pages', 'export.files', 'merge.files', 'scanclean.blank',
  'hwpx.tables', 'img2pdf.files', 'pdf2img.files', 'nameplate.pages'
]);
const RATIO_BUCKET_PREFIXES = new Set(['ocr.hit', 'ocr.partial', 'hwpx.img', 'hwpx.ocr']);
const COUNT_BUCKET_SUFFIXES = new Set(['0', '1', '2-5', '6-20', '21+']);
const RATIO_BUCKET_SUFFIXES = new Set(['0', '0-50', '50-100', '100']);
const ANNOT_TYPES = new Set(['hl', 'ul', 'st', 'pen', 'shape', 'eraser', 'watermark', 'pnum']);
const ANNOT_ACTS = new Set(['apply', 'change', 'remove']);
const DURATION_SUFFIXES = new Set([...DURATIONS.map(String), 'max', `${DURATIONS.at(-1)}+`]);
const EXTRA_MS_KEYS = new Set([
  'startupMs', 'winShowMs', 'firstPaintMs', 'paintMs', 'hwpAccessMs',
  'restoreMs', 'updateWaitMs', 'finderIndexMs', 'finderLargeMs', 'finderOcrMs', 'finderFastScanMs'
]);
const FINDER_ERR_KINDS = new Set(['drm', 'encrypted', 'corrupt', 'too_large', 'timeout', 'crashed', 'no_text']);

export function isAllowedUseKey(key) {
  if (typeof key !== 'string' || !key) return false;
  if (EXACT_USE_KEYS.has(key)) return true;
  if (/^from\.\d+\.\d+\.\d+$/.test(key)) return true;
  if (/^update\.check\.(?:auto|manual)\.(?:unconfigured|latest|downloaded|already|error)$/.test(key)) return true;
  if (/^finder\.ext\.[a-z0-9_]{1,16}$/.test(key)) return true;
  const parts = key.split('.');
  if (parts.length === 2) {
    const [feat, op] = parts;
    return FEATURES.has(feat) && (op === 'start' || op === 'done' || op === 'cancel');
  }
  if (parts.length === 3) {
    const [a, b, c] = parts;
    if (b === 'via' && FEATURES.has(a) && VIA_SOURCES.has(c)) return true;
    if (b === 'panel' && PANELS.has(a) && (c === 'open' || c === 'apply' || c === 'noapply')) return true;
    if (a === 'doc' && b === 'kind' && DOC_KINDS.has(c)) return true;
    if (a === 'annot' && ANNOT_TYPES.has(b) && ANNOT_ACTS.has(c)) return true;
    const prefix = `${a}.${b}`;
    if (COUNT_BUCKET_PREFIXES.has(prefix) && COUNT_BUCKET_SUFFIXES.has(c)) return true;
    if (RATIO_BUCKET_PREFIXES.has(prefix) && RATIO_BUCKET_SUFFIXES.has(c)) return true;
  }
  return false;
}

export function isAllowedPerfKey(key) {
  if (typeof key !== 'string' || !key) return false;
  if (key.startsWith('fail.')) return FEATURES.has(key.slice(5));
  if (key.startsWith('err.')) return EXPECTED.has(key.slice(4));
  if (/^mem\.(?:show|hide|restore)\.(?:150|300|600|600\+)$/.test(key)) return true;
  if (/^finder\.(?:large|ocr)\.(?:files|ms_sum|ms_max)$/.test(key)) return true;
  if (/^finder\.fast_scan\.(?:secs_sum|secs_max)$/.test(key)) return true;
  if (key.startsWith('finder.err.')) return FINDER_ERR_KINDS.has(key.slice(11));
  const dot = key.indexOf('.');
  if (dot <= 0) return false;
  const head = key.slice(0, dot);
  const tail = key.slice(dot + 1);
  if (head === 'fileMiB') return FILE_SIZES.some(s => String(s) === tail) || tail === 'max' || tail === `${FILE_SIZES.at(-1)}+`;
  if (head === 'pages') return PAGE_COUNTS.some(s => String(s) === tail) || tail === 'max' || tail === `${PAGE_COUNTS.at(-1)}+`;
  if (head.endsWith('Ms')) {
    const base = head.slice(0, -2);
    return (TIMES.has(base) || EXTRA_MS_KEYS.has(head)) && DURATION_SUFFIXES.has(tail);
  }
  return false;
}

export function bucketCount(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return '0';
  if (v === 1) return '1';
  if (v <= 5) return '2-5';
  if (v <= 20) return '6-20';
  return '21+';
}

export function bucketRatio(part, total) {
  if (!(total > 0) || !(part > 0)) return '0';
  const r = part / total;
  if (r >= 1) return '100';
  if (r >= 0.5) return '50-100';
  return '0-50';
}

export function bucketFgMinutes(minutes) {
  const m = Number(minutes);
  if (!Number.isFinite(m) || m < 5) return '5';
  if (m < 30) return '30';
  if (m < 120) return '120';
  return '120+';
}

export function describeKey(key) {
  if (KEY_DOCS[key]) return KEY_DOCS[key];
  const [head, mid, tail] = key.split('.');
  if (!mid) return key;
  if (head === 'fail' && KEY_DOCS[mid]) return `${KEY_DOCS[mid]} 실패`;
  if (head === 'err') return `예상 오류(${mid})`;
  if (head.endsWith('Ms')) return `${KEY_DOCS[head.slice(0, -2)] || head} 소요 시간(${mid}ms 미만)`;
  if (head === 'fileMiB') return `파일 크기(${mid}MiB)`;
  if (head === 'pages') return `쪽 수(${mid}쪽)`;
  if (mid === 'start' || mid === 'done' || mid === 'cancel') {
    const lbl = { start: '시작', done: '완료', cancel: '취소' }[mid];
    return `${KEY_DOCS[head] || head} ${lbl}`;
  }
  if (mid === 'via') return `${KEY_DOCS[head] || head} 진입(${tail})`;
  if (mid === 'panel') return `${head} 패널(${tail})`;
  if (head === 'finder' && mid === 'ext') return `Finder 형식(${tail})`;
  if (head === 'finder' && mid === 'err') return `Finder 오류(${tail})`;
  return key;
}
