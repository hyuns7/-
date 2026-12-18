# FTC 카메라 코치

폰 카메라 + 노트북의 Claude Code + Control Hub의 OnBot Java를 연결합니다.
Claude가 로봇을 보면서 대화하고, 코드를 고치고(팀 승인 후 저장), 빌드하고, 값을 튜닝합니다.

- 사용법: **[설명서.md](설명서.md)** (Windows: `시작.bat` 더블클릭)
- 구성
  - `server.js` — 노트북 서버 (https 웹 화면, WebSocket, 승인, 녹화 클립, OnBot Java 중계)
  - `lib/claude.js` — Claude Code(`claude -p --input-format stream-json`)를 계속 켜 두고 대화
  - `lib/onbot.js` — OnBot Java HTTP (`/java/file/*`, `/java/build/*`, FTC SDK 12.0에서 확인)
  - `mcp/ftc-tools.js` — Claude가 쓰는 도구(MCP): OnBot 파일/빌드, 튜닝 값, 카메라, 녹화 프레임
  - `java/Tune.java` — 빌드 없이 값 바꾸기(로봇용 도우미 클래스)
  - `workspace/CLAUDE.md` — Claude의 작업 규칙(팀이 고쳐 써도 됨)
  - `public/` — 폰/노트북 화면
- 테스트(Control Hub 없이): `node test/e2e.js` (가짜 OnBot Java + 가짜 claude + Playwright 가짜 카메라)
