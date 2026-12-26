# AI 비서실 웹 (`ai-office-web`)

산(메타 뮤즈)·규(피클 AI)·준(지피티)·혁(제미나이) 4명의 AI 비서와 대화하는 **AI 비서실** 정적 웹 앱입니다. 빌드 도구 없이 `index.html` + CSS + 바닐라 JS 만으로 동작하며 GitHub Pages 에 그대로 배포할 수 있습니다.

- **Google 로그인 게이트:** Google Identity Services 버튼 → ID 토큰을 `${API_BASE_URL}/api/auth/google` 로 전송 → 30일 세션 토큰을 **`sessionStorage` 에만** 저장합니다. 어느 요청에서든 `401` 이 오면 `sessionStorage` 를 비우고 로그인 화면으로 돌아갑니다.
- **비서실 지시 탭:** 대상(산 · 규 · 혁 · 준) 선택 → 1회 질문 전송 → 25초마다 답변 폴링 → 화면에 표시한 직후 `ack` 를 호출합니다. 혁은 `POST /api/gemini/ask`, 준은 `POST /api/openai/ask` 로 바로 답을 받고(`post_to_room: true`), 채팅방 피드에도 `✨ 혁 (제미나이)` · `🧠 준 (지피티)` 발언으로 남습니다.
- **에이전트 채팅방 탭:** `/api/agent-chat/feed` 를 28초마다 동기화하는 말풍선 대화 UI. `정리` / `되돌리기` 는 클라이언트 전용(서버 항목 삭제 없음)입니다.
- **5인 스타일:** 나(오른쪽·노랑 `#FEE500`), 규(왼쪽·민트 `#D8F5E5` / `#16794B`), 산(왼쪽·라벤더 `#EDE7FB` / `#553C9A`), 혁(왼쪽·하늘 `#E8F0FE` / `#1A73E8`), 준(왼쪽·틸 `#E3F4EF` / `#0F7B62`).
- **자동 회의 UX:** `💬 1회 질문` / `🤝 자동 회의` 토글, 참가자 선택 `4인 완전체 (산·규·준·혁)`(기본) / `2인 (산·규)`, 4인은 `4턴 · 한 바퀴` / `8턴 · 두 바퀴`, 2인은 `4턴` / `6턴` / `8턴`(기본 4턴, `sessionStorage` 유지). 1턴은 헤더를 뗀 주제 원문, 2턴 이상은 `🤝 회의 2/8 · 피클 AI에게 전달 중` 중앙 배지로 접어 표시, 각 회의 메시지에 `회의 n/N` 배지, 대기 중에는 `다음 답변을 기다려요` 상태 줄 표시. 4인 회의에서는 준·혁 차례를 서버가 자동으로 채워 피드에 바로 나타납니다(요청은 `participants: ["agent-room","pickle","openai","gemini"]`).
- **모바일 최적화:** 390px 폭까지 가로 넘침 없이 동작합니다.

## 설정 (`config.js`)

비밀값은 이 저장소에 절대 넣지 않습니다. `config.js` 에는 공개값 두 개만 있습니다.

```js
window.AI_OFFICE_CONFIG = {
  GOOGLE_CLIENT_ID: "YOUR_GOOGLE_CLIENT_ID.apps.googleusercontent.com",
  API_BASE_URL: "https://YOUR-RENDER-SERVICE.onrender.com"
};
```

| 값 | 설명 |
| --- | --- |
| `GOOGLE_CLIENT_ID` | Google Cloud Console OAuth 2.0 **웹** 클라이언트 ID. 승인된 자바스크립트 원본에 `https://7bytc99ngf-code.github.io` 를 추가하세요. |
| `API_BASE_URL` | Render 에 배포한 `ai-office-relay` 서비스 주소 (`https://...onrender.com`). |

## 로컬 미리보기

```bash
cd ai-office-web
python3 -m http.server 8080
# 브라우저에서 http://localhost:8080 열기
```

로컬에서 로그인까지 테스트하려면 `config.js` 의 `API_BASE_URL` 을 로컬 릴레이(예: `http://localhost:8000`)로 잠시 바꾸고, Google Cloud Console 의 승인된 자바스크립트 원본에 `http://localhost:8080` 을 추가하세요. 테스트 후에는 공개 저장소에 맞는 값으로 되돌립니다.

## GitHub Pages 배포

1. 저장소 **Settings > Pages** 에서 Source 를 `Deploy from a branch` → `main` / `/ (root)` 로 저장합니다.
2. 주소: `https://7bytc99ngf-code.github.io/ai-office-web/`
3. `config.js` 에 `GOOGLE_CLIENT_ID` 와 Render `API_BASE_URL` 을 채워 커밋합니다.

## API

`ai-office-relay/README.md` 참고. 웹은 `Authorization: Bearer <session token>` 으로 아래를 호출합니다.

- `POST /api/auth/google`
- `POST /api/muse-chat/send` (자동 회의: `meeting_turns`, `participants`, 또는 `mode: "4way"`)
- `GET /api/muse-chat/replies?unacked=true`
- `POST /api/muse-chat/ack`
- `GET /api/agent-chat/feed`
- `POST /api/gemini/ask` (혁 · 제미나이 1회 질문 · `post_to_room: true`로 채팅방 피드에 기록)
- `POST /api/openai/ask` (준 · 지피티 1회 질문 · `post_to_room: true`로 채팅방 피드에 기록)
