const tauri = () => window.__TAURI__;

export function invoke(cmd, args = {}) {
  // 팔공 업무도구: Finder 명령은 팔공PDF 명령과 겹치지 않게 pf_ 앞말을 붙여 등록돼 있다
  return tauri().core.invoke('pf_' + cmd, args);
}

export function listen(event, handler) {
  return tauri().event.listen(event, handler);
}

export function getStatus() {
  return invoke('get_status');
}

export function setPaused(paused) {
  return invoke('set_paused', { paused });
}

export function search({
  q = '',
  sort = 'relRecent',
  offset = 0,
  limit = 100,
  kinds = null,
  dateFrom = null,
  dateTo = null,
  under = null,
  noConvert = false,
  flat = false,
  group = false,
  split = false,
  dateEdges = null,
  dateByMtime = false,
} = {}) {
  return invoke('search', {
    q,
    sort,
    offset,
    limit,
    kinds,
    dateFrom,
    dateTo,
    under,
    noConvert,
    flat,
    group,
    split,
    dateEdges,
    dateByMtime,
  });
}

export function getPreview(fileId, q = '') {
  return invoke('get_preview', { fileId, q });
}

export function specialFolders() {
  return invoke('special_folders');
}

export function recentDocs(limit = 100) {
  return invoke('recent_docs', { limit });
}

// find=false: 검색어는 기록만 하고 PDF에서 찾아 칠하지 않는다(이름으로 찾은 파일)
export function openPath(path, q = null, fileId = null, page = null, find = true) {
  return invoke('open_path', { path, q, fileId, page, find });
}

export function revealPath(path, q = null, fileId = null) {
  return invoke('reveal_path', { path, q, fileId });
}

export function recentQueries(limit = 8) {
  return invoke('recent_queries', { limit });
}

export function deleteQuery(query) {
  return invoke('delete_query', { query });
}

export function suggest(prefix) {
  return invoke('suggest', { prefix });
}

export function copyFiles(paths, q = null, cut = false) {
  return invoke('copy_files', { paths, q, cut });
}

// ===== 파일 관리 (6-3차) =====
export function fileMove(paths, dest, copy = false) {
  return invoke('file_move', { paths, dest, copy });
}

export function fileRecycle(paths) {
  return invoke('file_recycle', { paths });
}

export function fileRestore(paths) {
  return invoke('file_restore', { paths });
}

export function fileRename(path, newName) {
  return invoke('file_rename', { path, newName });
}

export function fileIcon(path, size) {
  return invoke('file_icon', { path, size });
}

export function missingPaths(paths) {
  return invoke('missing_paths', { paths });
}

export function copyText(text, q = null) {
  return invoke('copy_text', { text, q });
}

export function startDrag(paths, q = null) {
  return invoke('start_drag', { paths, q });
}

export function winMinimize() {
  return invoke('win_minimize');
}

export function winToggleMaximize() {
  return invoke('win_toggle_maximize');
}

export function winIsMaximized() {
  return invoke('win_is_maximized');
}

export function winClose() {
  return invoke('win_close');
}

export function winEscape() {
  return invoke('win_escape');
}

export function winSnapLayouts() {
  return invoke('win_snap_layouts');
}

export function getSettingsState() {
  return invoke('get_settings_state');
}

export function setTheme(theme) {
  return invoke('set_theme', { theme });
}

export function setHideRecent(hideRecent) {
  return invoke('set_hide_recent', { hideRecent });
}

export function setCloseToTray(closeToTray) {
  return invoke('set_close_to_tray', { closeToTray });
}

export function setAutorun(enabled) {
  return invoke('set_autorun', { enabled });
}

export function hotkeyPause(paused) {
  return invoke('hotkey_pause', { paused });
}

export function setHotkey(enabled, keys) {
  return invoke('set_hotkey', { enabled, keys });
}

export function pickFolder(title = null) {
  return invoke('pick_folder', { title });
}

export function addExtraRoot(path) {
  return invoke('add_extra_root', { path });
}

export function removeExtraRoot(path) {
  return invoke('remove_extra_root', { path });
}

export function setFullDrives(enabled) {
  return invoke('set_full_drives', { enabled });
}

export function extCounts() {
  return invoke('ext_counts');
}

export function setExts(exts, enabled) {
  return invoke('set_exts', { exts, enabled });
}

export function setIndexArchiveNames(enabled) {
  return invoke('set_index_archive_names', { enabled });
}

export function setExcludes(excludes) {
  return invoke('set_excludes', { excludes });
}

export function getIndexDetails() {
  return invoke('get_index_details');
}

export function getUnreadableFiles(reason, limit = 200) {
  return invoke('get_unreadable_files', { reason, limit });
}

export function rebuildIndex() {
  return invoke('rebuild_index');
}

export function enableFastIndex() {
  return invoke('enable_fast_index');
}

export function retryFastIndex() {
  return invoke('retry_fast_index');
}

export function getComponents() {
  return tauri().core.invoke('suite_get_components');
}

export function applyComponent(key, value) {
  return tauri().core.invoke('suite_apply_component', { key, value: !!value });
}

export function suiteEnableFastIndex() {
  return tauri().core.invoke('suite_enable_fast_index');
}

export function suiteRetryFastIndex() {
  return tauri().core.invoke('suite_retry_fast_index');
}

export function checkDataMoveTarget(targetParent) {
  return invoke('check_data_move_target', { targetParent });
}

export function moveDataDir(targetDir) {
  return invoke('move_data_dir', { targetDir });
}

export function resetAllData() {
  return invoke('reset_all_data');
}

export function openDataDir() {
  return invoke('open_data_dir');
}

export function previewPathRewrite(oldPrefix, newPrefix) {
  return invoke('preview_path_rewrite', { oldPrefix, newPrefix });
}

export function rewritePathPrefix(oldPrefix, newPrefix) {
  return invoke('rewrite_path_prefix', { oldPrefix, newPrefix });
}

export function fileInfo(path) {
  return invoke('file_info', { path });
}

export function showProperties(path) {
  return invoke('show_properties', { path });
}

export function readImage(fileId) {
  return invoke('read_image', { fileId });
}

/** PDF 쪽 그림 미리보기 (6-6차) */
export function pdfInfo(fileId) {
  return invoke('pdf_info', { fileId });
}

export function pdfPageImage(fileId, page, width) {
  return invoke('pdf_page_image', { fileId, page, width });
}

export function pdfHits(fileId, pages, q) {
  return invoke('pdf_hits', { fileId, pages, q });
}

export function zipList(fileId) {
  return invoke('zip_list', { fileId });
}

/** zip 안 파일 열기 → 'opened' | 'zip'(압축 프로그램) | 'fallback'(풀지 못해 압축 프로그램) */
export function zipOpen(fileId, index, name) {
  return invoke('zip_open', { fileId, index, name });
}

/** 폴더 안 항목 (하위 폴더 먼저, 이름순) */
export function folderList(path) {
  return invoke('folder_list', { path });
}

export function readClipboardText() {
  return invoke('read_clipboard_text');
}

// 즐겨찾기: { pinned: 고정한 것(정한 순서), auto: 자주 연 문서 }
/** 창을 부른 길("hotkey" · "other" · null)을 가져가고 비운다 */
export function takeShowVia() {
  return invoke('take_show_via');
}

export function favorites() {
  return invoke('favorites');
}

/** 편집에서 정한 고정 순서 */
export function setPinOrder(paths) {
  return invoke('set_pin_order', { paths });
}

/** 즐겨찾기에서 빼기(다시 자동으로 올라오지 않음) */
export function removeFavorite(path) {
  return invoke('remove_favorite', { path });
}

export function setPinned(paths, on) {
  return invoke('set_pinned', { paths, on });
}

// 팔공PDF와 함께: 여러 PDF를 팔공PDF 합치기 도구로, 한글 파일을 옆에 PDF로
export function mergeInSuite(paths) {
  return invoke('merge_in_suite', { paths });
}

export function hwpToPdf(paths) {
  return invoke('hwp_to_pdf', { paths });
}

// 팔공PDF와 함께 쓰는 공용 명령 (pf_ 앞말 없음)
export function openExternal(url) {
  return tauri().core.invoke('shell_external', { url });
}

export function updateInfo() {
  return tauri().core.invoke('app_update_info');
}

export function checkUpdate() {
  return tauri().core.invoke('app_check_update');
}

export function netStatus() {
  return tauri().core.invoke('app_net_status');
}

export function setLastQuery(q) {
  return invoke('set_last_query', { q });
}

export function takeInitialQuery() {
  return invoke('take_initial_query');
}
