# PalgongIndexSvc 통신 규약 v1 (`PROTOCOL.md`)

- **대상 서비스**: `PalgongIndexSvc` (실행 파일 `PalgongIndexSvc.exe`)
- **이름 있는 파이프**: `\\.\pipe\PalgongIndexSvc-v1`
- **규약 버전**: `1`
- **엔디언**: 리틀 엔디언(Little Endian)

---

## 1. 프레이밍 (길이 앞붙임 바이너리)

모든 요청과 응답은 아래 프레임을 따릅니다.

```text
+------------+----------+-----------------------------+
| len: u32   | tag: u8  | payload: (len - 1) bytes    |
+------------+----------+-----------------------------+
```

- `len`: `tag` 1바이트 + `payload` 바이트 수 (최소 `1`).
- 요청 최대 `len`: `1024` 바이트 (초과 시 즉시 `InvalidRequest` 오류 후 연결 종료).
- 응답 최대 `len`: `4 * 1024 * 1024` 바이트 (4 MiB).
- 문자열(`str`): 길이(`u16`) + UTF-8 바이트열. 경로 인자는 받지 않습니다.

---

## 2. 요청 메시지 (클라이언트 → 서비스)

| 태그 | 이름 | 페이로드 | 설명 |
|---|---|---|---|
| `0x01` | `Hello` | 없음 (`len = 1`) | 서비스 버전 및 규약 버전 조회 |
| `0x02` | `Volumes` | 없음 (`len = 1`) | 고정 NTFS 볼륨 목록 조회 |
| `0x03` | `Enum` | `[volume: u8]` (`len = 2`) | 해당 볼륨 MFT 전체 항목 열거(`FSCTL_ENUM_USN_DATA`). `volume`은 ASCII 대문자 `'A'..='Z'`만 허용 |
| `0x04` | `Changes` | `[volume: u8][journal_id: u64][from_usn: i64]` (`len = 18`) | 해당 볼륨 USN 변경분 조회(`FSCTL_READ_USN_JOURNAL`). `volume`은 `'A'..='Z'`, `from_usn >= 0`만 허용 |

---

## 3. 응답 메시지 (서비스 → 클라이언트)

| 태그 | 이름 | 페이로드 | 설명 |
|---|---|---|---|
| `0x81` | `HelloResp` | `[proto_version: u32][svc_ver_len: u16][svc_ver_utf8]` | `Hello` 응답 (`proto_version = 1`) |
| `0x82` | `VolumesResp` | `[count: u16]` + 반복 `[volume: u8][journal_id: u64][next_usn: i64]` | 고정 NTFS 볼륨 목록. USN 저널이 꺼져 있으면 `journal_id = 0, next_usn = 0` |
| `0x83` | `EnumChunk` | `[count: u32]` + 반복 `[file_ref: u64][parent_ref: u64][attrs: u32][name_len: u16][name_utf8]` | MFT 항목 청크(0개 이상 전송 후 `StreamEnd`) |
| `0x84` | `ChangesChunk` | `[count: u32]` + 반복 `[file_ref: u64][parent_ref: u64][usn: i64][reason: u32][attrs: u32][name_len: u16][name_utf8]` | USN 변경 레코드 청크(0개 이상 전송 후 `StreamEnd`) |
| `0x85` | `StreamEnd` | `[journal_id: u64][next_usn: i64]` | `Enum`/`Changes` 스트림 종료 및 최신 저널 커서 |
| `0xFF` | `Error` | `[code: u8][msg_len: u16][msg_utf8]` | 오류 응답 |

### 오류 코드 (`Error.code`)

| 코드 | 이름 | 의미 |
|---|---|---|
| `1` | `InvalidRequest` | 잘못된 태그·길이·볼륨 문자·USN 값 |
| `2` | `VolumeNotFound` | 존재하지 않거나 고정 NTFS 볼륨이 아님 |
| `3` | `JournalReset` | USN 저널 ID 불일치 또는 기록이 잘림(`from_usn < FirstUsn` 등) → 전체 `Enum` 재수행 필요 |
| `4` | `AccessDenied` | 클라이언트 신원(SID) 확인 실패 또는 접근 거부 |
| `5` | `InternalError` | Win32 I/O 또는 내부 오류 |

---

## 4. 보안 원칙

1. **읽기 전용**: 서비스는 디스크의 MFT·USN 메타데이터만 읽습니다. 파일 내용을 읽거나, 파일을 쓰거나, 임의 경로 인자를 받지 않습니다.
2. **입력 검증**: 볼륨 문자 `'A'..='Z'` 외 경로·문자열 입력을 받지 않고 검증합니다.
3. **파이프 보안**: `PIPE_REJECT_REMOTE_CLIENTS` 플래그와 SDDL `D:(A;;GA;;;SY)(A;;GRGW;;;IU)`로 SYSTEM 전체 권한 및 대화형 사용자(IU) 읽기·쓰기만 허용합니다.
4. **서비스 보안**: 등록 시 DACL에 대화형 사용자(IU) `SERVICE_START | SERVICE_QUERY_STATUS` 권한을 부여해, 비관리자 앱이 수동 시작 서비스(`SERVICE_DEMAND_START`)를 깨울 수 있게 합니다.
5. **타 사용자 프로필 격리**:
   - 연결 시 `GetNamedPipeClientProcessId` → 프로세스 토큰 SID → `HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList`에서 클라이언트 본인 프로필 경로와 타 사용자 프로필 경로를 판정합니다.
   - `Enum`·`Changes` 모두 요청한 사용자가 아닌 다른 사용자 프로필 폴더(`C:\Users\<다른 사람>`) 아래 항목은 전송하지 않습니다.
6. **자동 종료**: 연결된 클라이언트가 없는 상태가 **5분(300초)** 지속되면 서비스는 스스로 종료합니다.

---

## 5. CLI 실행 인자 및 종료 코드

- `--service`: Windows 서비스 본체(`StartServiceCtrlDispatcherW`) 실행
- `--install`: (관리자 권한) `%ProgramFiles%\PalgongIndexSvc\PalgongIndexSvc.exe` 복사 및 서비스 등록/교체
- `--uninstall`: (관리자 권한) 서비스 중지·삭제 및 `%ProgramFiles%\PalgongIndexSvc`, `%ProgramData%\PalgongIndexSvc` 삭제
- `--version`: 버전 출력 후 종료

| 종료 코드 | 의미 |
|---|---|
| `0` | 성공 |
| `1` | 잘못된 실행 인자 |
| `2` | 관리자 권한 필요(UAC 미승인) |
| `3` | 실행 파일 복사 또는 설치 폴더 생성 실패 |
| `4` | 서비스 제어 관리자(SCM) 열기 실패 |
| `5` | 서비스 등록 또는 설명 설정 실패 |
| `6` | 서비스 보안 설명자(DACL) 설정 실패 |
| `7` | 기존 서비스 중지 실패 |
| `8` | 서비스 삭제 실패 |
| `9` | 설치/데이터 폴더 삭제 실패 |
