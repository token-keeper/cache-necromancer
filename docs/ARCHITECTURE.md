# cache-necromancer 구조 (v0.13.0)

> 독자: 이 repo 를 고치는 사람. 기준: v0.13.0 코드 (`hooks/`·`scripts/`·`lib/`). 변경 이력은 [CHANGELOG](../CHANGELOG.md).

## 구성요소

| 구성요소 | 위치 | 하는 일 |
|---|---|---|
| mod | `hooks/register.tsx` (`hooks.json` 의 `modules`) | 입력창 아래 띠(`PromptHint` 자리, `[display] strip_position` 이 bottom(기본)이면 아래쪽 줄(엔진 힌트 줄 등) 뒤 빈 줄 1개 다음, top 이면 그 위. 다른 플러그인 줄과의 위아래는 엔진이 플러그인을 감싸는 순서가 정함 — 카운트다운·남은 시간 3단계 배경색·뒤 정보: 살린 횟수·남은 깨우기 또는 깨우기 꺼짐과 생존 시각), 경고·만료 토스트, 1초 tick 의 깨우기 타이머, 충전·끔 해제·`auto_wakes` 변경 시 재판정 |
| Stop·StopFailure 훅 | `scripts/on_recap.py` | `marker.latest_fire`(마지막 turn 끝 시각) 기록 — API 오류로 끝난 turn(`StopFailure`)도 같게 기록해 진행 중 turn 판정이 풀린다. config.toml 없으면 기본 템플릿 생성. 출력 없음 |
| UserPromptSubmit 훅 | `scripts/on_user_prompt.py` | ping·`/cn:*` 를 뺀 모든 프롬프트에 `last_turn_start_at_ns`(turn 시작) 기록. 그중 진짜 사용자 입력이면 `wake_count` 0·`last_user_activity_at_ns` 갱신(깨운 적 있으면 `[return]` 로그), 복귀 판정 시 `/cn:set` 덮어쓰기 해제. `<task-notification>`·`<cross-session-message`·`<teammate-message` 는 turn 시작만 기록하고 활동으로 안 셈. `wake_off` 는 안 건드림 |
| SessionStart 훅 (`clear\|compact`) | `scripts/on_session_start.py` | `suppressed_at_ns` 기록 — 그 뒤 진짜 입력이나 Stop 이 올 때까지 깨우기 억제 |
| SessionEnd 훅 (async) | `scripts/on_session_end.py` | 이 세션 marker 삭제 + 7일 넘은 marker 정리 |
| UserPromptExpansion 훅 | `scripts/on_status_command.py` | `/cn:status`·`/cn:set`·`/cn:config` 를 LLM turn 없이 처리 (`cn_status.py`·`cn_set.py`·`cn_config.py`) |
| 깨우기 판정 | `scripts/refresh.py --now` | mod 가 실행 (sleep 없음). 재확인(활성 설치본·세션 종료·진행 중 turn·억제) → `remaining_wakes` 0 이면 건너뜀 → `wake_count` 증가·덮어쓰기 차감을 marker 에 저장(실패 시 깨우지 않음) → stderr 에 ping 쓰고 exit 2 |
| 판정 공용 규칙 | `lib/wake_plan.py` | `remaining_wakes`(꺼짐 0 / 덮어쓰기 중 충전 남은 것 / 아니면 `auto_wakes - wake_count`), `survive_until_ns`(기준 + 남은 횟수 × interval + ttl). `refresh.py`·`cn_set.py`·`cn_status.py` 공유, mod 띠도 같은 식 |

## 깨우기 흐름

```
turn.step (메인 대화, 캐시 read+creation > 0)
  └─ base = 그 요청의 시작 시각           ← mod atom
1초 tick
  ├─ 띠·토스트 갱신 (base + cache_ttl_minutes 까지 남은 시간)
  └─ refresh_interval ≤ now - base < cache_ttl 이고 이 base 로 아직 안 깨웠으면
       └─ refresh.py --now  (stdin: session_id, 상한 1분)
            ├─ exit 0 → 끝 (건너뜀 — 사유는 cn.log 의 [refresh] 줄)
            └─ exit 2 → stderr 의 [cn:keepalive 줄만 prompt.submit
                          └─ ping turn 이 캐시를 읽음 → turn.step 이 base 갱신 → 다음 주기 (연쇄)
  └─ 이 base 로 이미 판정했어도, 남은 깨우기(자동 몫 포함) ≥ 1 이고 자격 서명(충전 시각·꺼짐·auto_wakes)이
     직전 판정과 다르면 refresh.py --now 를 1회 더 실행  ← /cn:set·[자동]·auto_wakes 재판정
```

- 연쇄 상한: 자리비움마다 `auto_wakes`, `/cn:set N` 덮어쓰기 중이면 N. `/cn:set 0|off`(`wake_off`)는 세션 끝까지 0.
- 마지막 Stop 뒤 turn 시작이 있으면 Python 이 건너뛴다: `max(last_user_activity_at_ns, last_turn_start_at_ns) > latest_fire` — 진짜 입력뿐 아니라 팀메이트·다른 세션 메시지·`<task-notification>` 으로 시작해 아직 Stop 이 없는 turn(권한·질문 대기 포함)에도 ping 을 끼우지 않는다.
- 억제는 `suppressed_at_ns > max(last_user_activity_at_ns, latest_fire)` 일 때만 — 압축 뒤 Stop 까지 간 새 캐시는 깨운다.

## 상태 저장소

| 저장소 | 쓰는 쪽 | 내용 |
|---|---|---|
| mod atom (세션 메모리) | mod 만 | `base`, 띠 `label`, `config`, 토스트·깨우기 1회 가드(`warnedFor`·`expiredFor`·`wokeFor`), 직전 판정의 자격 서명 문자열 `wokeCharge`(충전 시각·꺼짐·auto_wakes, null = 실행 중), 읽어 둔 `marker`·`markerReadAt`(마지막 marker 읽은 시각), 패널용 `items`(전체 설정 항목)·`sessionLine`(이 세션 상태 1줄)·`paneNote`(저장됨·실패 알림), 오류 로그 1회 가드(`tickErrorLogged`·`wakeErrorLogged`·`commandErrorLogged`·`configErrorLogged`) |
| `~/.cache-necromancer/marker/<sid>.json` | **Python 만** | `latest_fire`, `wake_count`, `last_wake_at`·`last_wake_at_ns`, `last_user_activity_at_ns`, `last_turn_start_at_ns`, `suppressed_at_ns`, `set_budget_remaining`·`set_budget_total`·`set_charged_at_ns`, `wake_off`, `last_prompt`·`cwd` |
| `~/.cache-necromancer/config.toml` | 사용자·설정 패널·터미널 설정 메뉴(`scripts/cn_config.py`, 원자 저장)·Python(템플릿 생성) | 설정 5개 키. 옛 키는 무시, 메뉴 저장 때 삭제 |
| `~/.cache-necromancer/cn.log.YYYY-MM-DD` | Python (`lib/logger.py`) | `[refresh]`·`[return]` 등 판정 로그. 자동 삭제 없음 |

mod 는 marker 를 기준 시각이 있는 동안 5초 간격·깨우기 직후에 **읽기만** 한다 (띠 표시와 무관 — 재판정에 필요). 경로 루트는 모두 `$CN_ROOT` 가 있으면 그것.

## 설정 반영 시점

- mod: tick 에서 5초마다 `config.toml` 텍스트를 읽어 직전과 다르면(처음 포함) `cn_config.py --json` 을 실행해 `config` atom 을 갱신한다 — 해석은 Python 하나, TS 파서 없음. 실패하면 이전 값을 유지하고 다음 주기에 재시도. 그래서 새 세션·리로드 없이 열린 세션 모두 최대 5초 안에 반영된다.
- Python: 실행마다 읽는다 → 깨우기 횟수(`auto_wakes`)·`/cn:*` 문구는 다음 판정부터.

## 설정 패널

띠 `[ ⚙ ]` 클릭 또는 `/cn:config`(`command.run`)가 같은 Pane 을 연다 (엔진이 폭에 따라 배치를 정함 — 넓으면 오른쪽). 위쪽 "이 세션" 버튼은 `cn_set.py off|auto|1h|2h|4h` 를, 아래쪽 "전체 설정" 버튼은 `cn_config.py --set <id>=<value>` 를 실행한다(`--json` 의 `items` 로 그린다). 저장 성공 직후에는 5초를 기다리지 않고 설정·marker 를 강제로 다시 읽는다. `--set` 은 값 검증 후 원자 저장(tempfile → `os.replace`). mod 가 없으면 `/cn:config` 는 터미널 메뉴 실행 안내(`--hint`)로 폴백한다.

## 알려진 제약

- 깨운 직후 ping turn 이 끝나기 전 몇 초 사이(또는 다른 세션이 `auto_wakes` 를 바꾼 직후)에 자격 서명이 바뀌면 같은 기준 시각에서 한 번 더 깨울 수 있다. `refresh.py` 가 "마지막 Stop 뒤 이미 깨움"을 막으면 ping 이 거부됐을 때 그 뒤 깨우기가 모두 막혀 더 비싸므로 막지 않는다.
- mods 는 Claude Code v2.1.286 이상. 그 미만은 `modules` 를 무시해 띠·깨우기가 없고 Python 훅·`/cn:*` 만 동작한다.
- `/reload-plugins` 뒤 `session.start` 가 안 올 수 있다 — 0.11.0 부터 `ui.render`·`turn.step` 중 먼저 오는 쪽에서 타이머를 건다. settings 훅(`hooks.json`)의 경로도 `/reload-plugins` 로 바뀐다는 실측은 [CLAUDE.md](../CLAUDE.md) 참고.
- Esc 로 중단한 turn 은 Stop 이 없어 다음 완료 turn 까지 깨우지 않는다.
- Claude Code 재시작은 SessionEnd 로 marker 를 지워 `/cn:set` 덮어쓰기·`wake_off` 가 사라진다 (resume 후 다시 설정).

실측 기록: 2026-10-07 깨우기 1회 cache_read 355,998 / creation 271
