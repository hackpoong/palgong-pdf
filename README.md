# 팔공PDF

Windows에서 PDF를 보고 페이지를 편집하며 주석과 마스킹을 추가하는 도구입니다.

## 빌드

Windows x64에서 Node.js 24, Rust MSVC 도구 체인, Visual Studio C++ 빌드 도구, WebView2 런타임이 필요합니다. [Tauri 빌드 환경](https://tauri.app/start/prerequisites/)

```powershell
npm.cmd ci
npm.cmd run tauri:build
npm.cmd run test:engine
```

설치 파일은 `dist-tauri/PalgongPDF-Setup-<버전>.exe`에 생성됩니다. 개발 중에는 `npm.cmd run tauri:dev`로 실행할 수 있습니다.

한컴 보안 모듈은 한컴 자동화 SDK에서 따로 받아 `vendor/hwp`에 넣습니다. 빌드할 때 `FilePathCheckerModuleExample.dll`이 있으면 설치 파일에 포함됩니다. 한글 자동화에는 한컴오피스도 필요합니다.

## 자동 업데이트와 배포

`src-tauri/updater.json`의 `githubRepo`에 GitHub 저장소의 `owner/repo`를 지정합니다. 빈 문자열로 빌드하면 자동 업데이트가 꺼집니다.

`scripts/release.ps1`은 업데이터 개인 키로 서명하고 `release/v<버전>/`에 설치 파일, 서명, `latest.json`, 소스 ZIP을 모읍니다. 마지막 줄에 실행할 GitHub CLI 명령을 표시합니다. 릴리스에는 해당 버전의 소스 ZIP을 설치 파일과 함께 제공합니다.

공개 소스 사본은 `scripts/export-public.ps1`로 만들 수 있습니다.

## 라이선스

팔공PDF는 GNU AGPL-3.0-or-later로 배포합니다. [라이선스 전문](LICENSE)

| 구성 요소 | 라이선스 |
| --- | --- |
| MuPDF.js 1.28.6 및 MuPDF WebAssembly | AGPL-3.0-or-later. [MuPDF 1.28.6 문서 및 소스](https://mupdf.readthedocs.io/en/1.28.6/guide/install.html), [WebAssembly 빌드](https://github.com/ArtifexSoftware/mupdf/blob/master/platform/wasm/BUILDING.md), [MuPDF.js](https://github.com/ArtifexSoftware/mupdf.js/) |
| Tauri 및 Tauri 플러그인 | MIT 또는 Apache-2.0 |
| NSIS | zlib/libpng |
| Fluent UI System Icons | MIT |
| Pretendard | SIL Open Font License 1.1 |
| Electron 및 electron-updater | MIT |
