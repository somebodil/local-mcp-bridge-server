---
type: meta
---

## 규칙

- 고친 뒤 확인: `npm run smoke`.

## 목록

- `src/`: 서버 코드와 단위 테스트 (명령줄, HTTP, 도구, Windows의 출력 글자, `edit_file`의 글 찾기, 넘겨주는 MCP 서버, hooks, 기억, 스킬, 로그).
- `test/`: 시험에 쓰는 넘겨받는 쪽 MCP 서버 (`upstream.mjs`), 시험이 도는 동안의 임시 폴더 (`temp.mjs`).
- `scripts/`: 빌드와 smoke 시험.
- `README.md`, `LICENSE`.
- `package.json`, `package-lock.json`, `tsconfig.json`, `eslint.config.mjs`: 빌드·검사 설정.
