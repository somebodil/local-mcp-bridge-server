---
type: meta
---

local-mcp-bridge-server에서 AI가 지킬 것과 목록. 사람이 읽는 설명: `README.md`.

- 고친 뒤 확인: `npm run check` (타입, lint, 테스트: 도구, HTTP 확인, 넘겨주는 서버, 설정, 명령줄), `npm run smoke` (빌드 뒤 `dist/cli.js`를 사용자처럼: `--version`, 토큰, `--home` 없이는 시작하지 않음, 시작, `tools/list`).
- 동작을 바꾸면 README의 그 설명(Tools, 폴더·지시·스킬, Hooks, Options, Log, Safety)을 맞춤.
- npm에 올리는 tgz: 버전의 태그로 GitHub Actions가 만든 릴리스의 것 그대로 (`gh release download <태그> -R <이 리포> -p '*.tgz'`).

목록:

- `src/`: 서버 코드와 단위 테스트 (명령줄, HTTP, 도구, 넘겨주는 MCP 서버, hooks, 기억, 스킬, 로그).
- `test/`: 시험에 쓰는 넘겨받는 쪽 MCP 서버 (`upstream.mjs`).
- `scripts/`: 빌드와 smoke 시험.
- `README.md`, `LICENSE`.
- `package.json`, `package-lock.json`, `tsconfig.json`, `eslint.config.mjs`: 빌드·검사 설정.
