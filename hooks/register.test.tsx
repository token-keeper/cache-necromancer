import { expect, mock, test } from 'claude-code/testing'
import type { Engine, MockClock } from 'claude-code/testing'
import type {
  AgentInfo,
  AgentStatus,
  On,
  PaneOpenArgs,
  ProcessRunResult,
  SessionCompactTrigger,
  SessionMessage,
  TurnUsage,
  UiOpenResult,
} from 'claude-code'

const PLUGIN = 'cache-necromancer'
const SURFACES = ['terminal', 'desktop'] as const
const T0 = 1_000_000
const MIN = 60_000
const WARN = '캐시 10분 남음'
const EXPIRED = '캐시 만료 — 다음 입력은 캐시를 새로 만듦'
const CACHED: TurnUsage = { model: 'm', input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 }
const SUMMARY: SessionMessage = { role: 'user', text: 'summary', toolUses: [] }

type World = {
  clock: MockClock
  toasts: string[]
  usage: TurnUsage | null
  agents: AgentInfo[]
  // compact 를 거부할 사유(있으면 skip), agent.list 를 붙잡아 둘 관문(tick 경합 재현용)
  compactSkip?: string
  gate?: Promise<void>
  // 깨우기: refresh.py 실행 기록·결과, 제출된 프롬프트, 디버그 로그. runGate 가 있으면 실행을 붙잡아 둔다.
  // drop 이 있으면 prompt.submit 이 그 사유로 거부한다
  runs: { argv: readonly string[]; stdin?: string; timeoutMs?: number; env?: Readonly<Record<string, string>> }[]
  run: Pick<ProcessRunResult, 'exitCode' | 'stderr'> & { stdout?: string }
  runGate?: Promise<void>
  runError?: Error
  submits: string[]
  drop?: string
  logs: string[]
  // $.session.id 가 돌려줄 id (marker 파일명)
  sid: string
  // 플러그인이 next 로 넘긴 명령 (= 엔진의 옛 경로)
  commands: { command: string; args: string }[]
  // cn_config.py --json 실행 횟수. configOut 이 있으면 설정 파일 대신 그 결과를, configError 면 실행 실패를 낸다. configGate 는 실행을 붙잡아 둔다
  configRuns: number
  configOut?: Pick<ProcessRunResult, 'exitCode' | 'stdout'>
  configError?: Error
  configGate?: Promise<void>
  // --json 의 items (패널 전체 설정), 패널 열기 기록·결과·거부, 닫기 기록
  items: unknown[]
  opens: PaneOpenArgs[]
  openResult?: UiOpenResult
  openError?: Error
  closes: string[]
}
type Env = Readonly<Record<string, string>>
type Files = Readonly<Record<string, string>>

const CONFIG = '/home/t/.cache-necromancer/config.toml'

// Python(cn_config.py --json → lib/config.py) 자리: 테스트 설정 파일에서 키 이름으로 값만 꺼낸다.
// 섹션·범위·옛 키 검증은 Python 테스트 몫이라 여기선 흉내 내지 않는다
function fakeConfig(text = '') {
  const get = (key: string) => new RegExp(`^${key}\\s*=\\s*("?)(\\w+)\\1`, 'm').exec(text)?.[2]
  const int = (key: string, fallback: number) => Number(get(key) ?? fallback)
  return {
    ttlMinutes: int('cache_ttl_minutes', 60),
    warnAfterMinutes: int('refresh_interval_minutes', 50),
    autoWakes: int('auto_wakes', 2),
    countdown: get('countdown') !== 'false',
    language: get('language') ?? 'en',
    stripPosition: get('strip_position') ?? 'bottom',
  }
}
// 대부분의 테스트는 한국어 설정으로 돈다. 기본값(en)·다른 언어는 따로 확인한다
const KO: Files = { [CONFIG]: '[general]\nlanguage = "ko"\n' }

// 엔진 자리: 띠는 'below' 텍스트, 모델 요청은 world.usage 를 응답 사용량으로, 에이전트 목록은 world.agents 를 돌려준다.
// 설정 파일은 files 에 있는 경로만 읽히고, 없으면 읽기가 실패한다 (= 파일 없음)
function setup(on: On, env: Env = { HOME: '/home/t' }, files: Files = KO): World {
  const w: World = {
    clock: mock.clock(on, { now: T0 }),
    toasts: [],
    usage: CACHED,
    agents: [],
    runs: [],
    run: { exitCode: 2, stderr: `${PING}\n` },
    submits: [],
    logs: [],
    sid: 'sid-1',
    commands: [],
    configRuns: 0,
    items: [],
    opens: [],
    closes: [],
  }
  on('agent.list', async () => {
    await w.gate
    return { value: w.agents }
  })
  mock.env(on, env)
  on('fs.read', (_$, e) => {
    const text = files[e.path]
    if (text === undefined) throw new Error(`ENOENT: ${e.path}`)
    return { value: text }
  })
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('session.end', (_$, e) => ({ sessionId: e.sessionId }))
  on('session.compact', () => (w.compactSkip === undefined ? { messages: [SUMMARY] } : { skip: w.compactSkip }))
  on('ui.toast', (_$, e) => {
    w.toasts.push(e.text)
    return { value: undefined }
  })
  on('turn.step', async function* (_$, e) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: w.usage ? ('end_turn' as const) : null, usage: w.usage }
  })
  on('ui.render', { component: 'PromptHint' }, ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>below</Text>
  })
  on('session.id', () => ({ value: w.sid }))
  const root = env['CN_ROOT'] || `${env['HOME']}/.cache-necromancer`
  on('process.run', async (_$, e) => {
    if (e.argv[1]?.endsWith('/scripts/cn_config.py') && e.argv[2] === '--json') {
      w.configRuns += 1
      // 실행 시작 때의 파일을 읽는다 (붙잡힌 동안 파일이 바뀌어도 결과는 시작 때 값)
      const out = w.configOut ?? { exitCode: 0, stdout: JSON.stringify({ config: fakeConfig(files[`${root}/config.toml`]), items: w.items }) }
      await w.configGate
      if (w.configError) throw w.configError
      return { value: { stderr: '', isStdoutTruncated: false, isStderrTruncated: false, ...out } }
    }
    w.runs.push({ argv: e.argv, stdin: e.init?.stdin, timeoutMs: e.init?.timeoutMs, env: e.init?.env })
    await w.runGate
    if (w.runError) throw w.runError
    return { value: { stdout: '', isStdoutTruncated: false, isStderrTruncated: false, ...w.run } }
  })
  on('prompt.submit', (_$, e) => {
    w.submits.push(e.text)
    return w.drop === undefined ? { text: e.text } : { drop: w.drop }
  })
  on('ui.log', (_$, e) => {
    w.logs.push(e.text)
    return { value: undefined }
  })
  on('command.run', (_$, e) => {
    w.commands.push({ command: e.command, args: e.args })
    return { text: 'core' }
  })
  on('ui.open', (_$, e) => {
    w.opens.push(e)
    if (w.openError) throw w.openError
    return { value: w.openResult ?? { isPlaced: true } }
  })
  on('ui.close', (_$, e) => {
    w.closes.push(e.id)
    return { value: undefined }
  })
  return w
}

const start = ($: Engine) => $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

async function step($: Engine, w: World, opts: { agentId?: string; usage?: TurnUsage | null } = {}) {
  w.usage = opts.usage === undefined ? CACHED : opts.usage
  const s = $.turn.step({ turnId: 't', index: 0, model: 'm', messageCount: 1, ...(opts.agentId ? { agentId: opts.agentId } : {}) })
  for await (const _ of s) {
    // 청크 없음
  }
}

// columns: 터미널 폭(e.viewport.columns), null 이면 viewport 없이 그린다
type BandOver = { isWorking?: boolean; isDraft?: boolean; columns?: number | null }

// 입력창 아래 힌트 줄(PromptHint) 자리에 그리는 mount 대상
const band = (surface: (typeof SURFACES)[number], over: BandOver = {}) => {
  const { columns = 80, isWorking = false, isDraft = false } = over
  return {
    plugin: PLUGIN,
    surface,
    component: 'PromptHint' as const,
    props: { isDraft, isWorking, hint: '? for shortcuts' },
    ...(columns === null ? {} : { viewport: { columns, rows: 24 } }),
  }
}

// 두 surface에 띠를 그려 캐시 줄(글자·색)을 읽는다. 두 surface 결과는 같아야 한다.
// 줄은 바깥 Text(전체 글자) 안에 카운트다운 Text·뒤 정보 Text 를 중첩한다: text 는 바깥 글자, bg 는 띠(배경색 있는 Box) 배경,
// color·bold 는 카운트다운 글자색·굵기, extraColor·extraBold 는 뒤 정보 색·굵기
async function shown($: Engine, over: BandOver = {}) {
  const seen = []
  for (const surface of SURFACES) {
    const ui = await $.ui.mount(band(surface, over))
    const [outer, countdown, extra] = (await ui.findAll({ type: 'Text' })).filter(t => t.text !== 'below')
    const strip = (await ui.findAll({ type: 'Box' })).find(b => b.props['backgroundColor'] !== undefined)
    seen.push({
      text: outer?.text,
      bg: strip?.props['backgroundColor'],
      color: countdown?.props['color'],
      bold: countdown?.props['bold'],
      extraColor: extra?.props['color'],
      extraBold: extra?.props['bold'],
      tree: await ui.drawn(),
    })
    await ui.unmount()
  }
  // 트리는 surface 마다 버튼 handle 이 달라 글자·색만 비교한다
  expect({ ...seen[1], tree: undefined }).toEqual({ ...seen[0], tree: undefined })
  return seen[0]
}

test('요청 전에는 tick이 돌아도 띠에 아무것도 더하지 않는다 (아래 그대로)', async ($, on) => {
  const w = setup(on)
  await start($)
  await w.clock.advance(5000)
  const s = await shown($)
  expect(s?.text).toBeUndefined()
  expect(s?.tree).toMatchObject({ type: 'Text', children: ['below'] })
  expect(w.toasts).toEqual([])
})

test('요청 49초 뒤 59:11, 기본(bottom)은 아래 트리 → 빈 줄 1개 → 초록 띠(wdis와 같은 규격)', async ($, on) => {
  const w = setup(on)
  await start($)
  await step($, w)
  await w.clock.advance(49_000)
  const s = await shown($)
  expect(s).toMatchObject({ text: '캐시 59:11 남음', bg: '#4fae70', color: '#111111', bold: true })
  expect(s?.tree).toMatchObject({
    type: 'Box',
    props: { flexDirection: 'column' },
    children: [
      { type: 'Text', children: ['below'] },
      { type: 'Box', props: { height: 1 } },
      { type: 'Box', props: { backgroundColor: '#4fae70', marginX: 1, paddingX: 2, width: 78 } },
    ],
  })
})

test('답변 중·폭을 모를 때(viewport 없음)는 표시하지 않고(아래 그대로), 글자 치는 중에는 표시한다', async ($, on) => {
  const w = setup(on)
  await start($)
  await step($, w)
  await w.clock.advance(1000)
  expect((await shown($))?.text).toBe('캐시 59:59 남음')
  for (const over of [{ isWorking: true }, { columns: null }] as const) {
    const hidden = await shown($, over)
    expect(hidden?.text).toBeUndefined()
    expect(hidden?.tree).toMatchObject({ type: 'Text', children: ['below'] })
  }
  expect((await shown($, { isDraft: true }))?.text).toBe('캐시 59:59 남음')
})

test('띠 폭 W 는 터미널 폭 - 2, 기본(bottom)은 엔진 힌트 줄이 띠 위', async ($, on) => {
  const w = setup(on)
  await start($)
  await step($, w)
  await w.clock.advance(1000)
  expect((await shown($, { columns: 120 }))?.tree).toMatchObject({
    type: 'Box',
    props: { flexDirection: 'column' },
    children: [{ type: 'Text', children: ['below'] }, { type: 'Box', props: { height: 1 } }, { type: 'Box', props: { width: 118 } }],
  })
})

test('50분 경과: 경고 토스트 1회, 이후 중복 없음 (색은 남은 시간 구간대로)', async ($, on) => {
  const w = setup(on)
  await start($)
  await step($, w)
  await w.clock.advance(50 * MIN - 1000)
  expect(await shown($)).toMatchObject({ text: '캐시 10:01 남음', bg: '#e0a040' })
  expect(w.toasts).toEqual([])
  await w.clock.advance(1000)
  expect(await shown($)).toMatchObject({ text: '캐시 10:00 남음', bg: '#e0a040' })
  expect(w.toasts).toEqual([WARN])
  await w.clock.advance(2 * MIN)
  expect(w.toasts).toEqual([WARN])
})

test('60분 경과: 빨강 배경(#e06c66) 캐시 만료 + 만료 토스트 1회, 이후 중복 없음', async ($, on) => {
  const w = setup(on)
  await start($)
  await step($, w)
  await w.clock.advance(60 * MIN)
  expect(await shown($)).toMatchObject({ text: '캐시 만료', bg: '#e06c66', color: '#111111' })
  expect(w.toasts).toEqual([WARN, EXPIRED])
  await w.clock.advance(2 * MIN)
  expect(w.toasts).toEqual([WARN, EXPIRED])
})

test('새 요청이 나가면 60:00부터 다시 세고 경고도 다시 울린다', async ($, on) => {
  const w = setup(on)
  await start($)
  await step($, w)
  await w.clock.advance(61 * MIN + 500)
  expect(w.toasts).toEqual([WARN, EXPIRED])
  await step($, w)
  await w.clock.advance(500)
  expect((await shown($))?.text).toBe('캐시 60:00 남음')
  await w.clock.advance(50 * MIN)
  expect(w.toasts).toEqual([WARN, EXPIRED, WARN])
})

for (const [name, opts] of [
  ['서브에이전트 요청', { agentId: 'agent-1' }],
  ['실패한 요청(usage 없음)', { usage: null }],
  ['캐시를 읽지도 쓰지도 않은 요청', { usage: { ...CACHED, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }],
] as const) {
  test(`${name}은 기준 시각을 바꾸지 않는다`, async ($, on) => {
    const w = setup(on)
    await start($)
    await step($, w)
    await w.clock.advance(10_000)
    await step($, w, opts)
    await w.clock.advance(39_000)
    expect((await shown($))?.text).toBe('캐시 59:11 남음')
  })
}

test('캐시를 새로 쓴 요청(cache_creation만)도 기준 시각이 된다', async ($, on) => {
  const w = setup(on)
  await start($)
  await step($, w, { usage: { ...CACHED, cache_read_input_tokens: 0, cache_creation_input_tokens: 50 } })
  await w.clock.advance(49_000)
  expect((await shown($))?.text).toBe('캐시 59:11 남음')
})

test('session.end(/clear) 뒤에는 표시하지 않는다', async ($, on) => {
  const w = setup(on)
  await start($)
  await step($, w)
  await w.clock.advance(1000)
  expect((await shown($))?.text).toBe('캐시 59:59 남음')
  await $.session.end({ reason: 'clear', sessionId: 's', resume: { id: 's' } })
  expect((await shown($))?.text).toBeUndefined()
  await w.clock.advance(3000)
  expect((await shown($))?.text).toBeUndefined()
})

test('띠가 떠 있는 동안 1초마다 글자가 바뀌어 다시 그려진다 (label 구독)', async ($, on) => {
  const w = setup(on)
  await start($)
  await step($, w)
  for (const surface of SURFACES) {
    const ui = await $.ui.mount(band(surface))
    const before = (await ui.find({ type: 'Text', text: /캐시/ }))?.text
    await w.clock.advance(1000)
    const after = (await ui.find({ type: 'Text', text: /캐시/ }))?.text
    expect(after).not.toBe(before)
    expect(after).toMatch(/^캐시 \d\d:\d\d 남음$/)
    await ui.unmount()
  }
})

// ── 설정 연동 (~/.cache-necromancer/config.toml 을 cn_config.py --json 으로 읽고, 바뀌면 5초 안에 다시 읽음) ──

test('cache_ttl_minutes·refresh_interval_minutes 를 읽어 남은 시간·경고 시점·문구를 정한다', async ($, on) => {
  const toml = [
    '[general]',
    'language = "ko"',
    'refresh_interval_minutes = 25   # 경고까지',
    'cache_ttl_minutes = 30',
  ].join('\n')
  const w = setup(on, undefined, { [CONFIG]: toml })
  await start($)
  await step($, w)
  await w.clock.advance(49_000)
  expect(await shown($)).toMatchObject({ text: '캐시 29:11 남음', bg: '#e0a040' })
  await w.clock.advance(25 * MIN - 49_000)
  expect(await shown($)).toMatchObject({ text: '캐시 05:00 남음', bg: '#e06c66' })
  expect(w.toasts).toEqual(['캐시 5분 남음'])
  await w.clock.advance(5 * MIN)
  expect((await shown($))?.text).toBe('캐시 만료')
  expect(w.toasts).toEqual(['캐시 5분 남음', EXPIRED])
})

test('[display] countdown = false 면 띠에 아무것도 안 그리고 토스트도 없다', async ($, on) => {
  const w = setup(on, undefined, { [CONFIG]: '[display]\nrecap_style = "box"\ncountdown = false\n' })
  await start($)
  await step($, w)
  await w.clock.advance(61 * MIN)
  const s = await shown($)
  expect(s?.text).toBeUndefined()
  expect(s?.tree).toMatchObject({ type: 'Text', children: ['below'] })
  expect(w.toasts).toEqual([])
})

test('CN_ROOT 가 있으면 그 아래 config.toml 을 읽는다', async ($, on) => {
  const w = setup(on, { HOME: '/home/t', CN_ROOT: '/custom' }, {
    '/custom/config.toml': '[general]\nlanguage = "ko"\ncache_ttl_minutes = 30\n',
    [CONFIG]: '[general]\ncache_ttl_minutes = 45\n',
  })
  await start($)
  await step($, w)
  await w.clock.advance(49_000)
  expect((await shown($))?.text).toBe('캐시 29:11 남음')
})

// --json 이 실패하면 처음엔 기본값(60분·50분 경고·표시·en)
for (const [name, fail] of [
  ['실행 실패', (w: World) => (w.configError = new Error('spawn python3 ENOENT'))],
  ['exit≠0', (w: World) => (w.configOut = { exitCode: 1, stdout: '' })],
  ['JSON 깨짐', (w: World) => (w.configOut = { exitCode: 0, stdout: '{"config": ' })],
  ['config 모양 틀림', (w: World) => (w.configOut = { exitCode: 0, stdout: JSON.stringify({ config: { ...fakeConfig(), ttlMinutes: '60' } }) })],
  ['stripPosition 틀림', (w: World) => (w.configOut = { exitCode: 0, stdout: JSON.stringify({ config: { ...fakeConfig(), stripPosition: 'middle' } }) })],
  ['stripPosition 없음(0.13.0 모양)', (w: World) => (w.configOut = { exitCode: 0, stdout: JSON.stringify({ config: { ...fakeConfig(), stripPosition: undefined } }) })],
] as const) {
  test(`--json 을 못 쓰면 기본값, 디버그 로그는 1회만 — ${name}`, async ($, on) => {
    const w = setup(on)
    fail(w)
    await start($)
    await step($, w)
    await w.clock.advance(49_000)
    expect((await shown($))?.text).toBe('Cache 59:11 left')
    expect(w.configRuns).toBeGreaterThan(2) // 다음 주기마다 다시 해 본다
    expect(w.logs).toHaveLength(1)
    expect(w.logs[0]).toMatch(/^cache-necromancer: config load failed \(.+\); later failures are not logged$/)
  })
}

test('config.toml 이 바뀌면 5초 안에 --json 을 다시 돌려 반영하고, 그대로면 다시 돌리지 않는다 (기준 시각 없어도)', async ($, on) => {
  const files: Record<string, string> = { ...KO }
  const w = setup(on, undefined, files)
  await start($)
  expect(w.configRuns).toBe(1)
  await w.clock.advance(30_000)
  expect(w.configRuns).toBe(1)
  files[CONFIG] = '[general]\nlanguage = "en"\ncache_ttl_minutes = 30\n'
  await w.clock.advance(5000)
  expect(w.configRuns).toBe(2)
  await step($, w)
  await w.clock.advance(1000)
  expect((await shown($))?.text).toBe('Cache 29:59 left')
  // countdown 을 끄면 띠를 바로 비운다
  files[CONFIG] = '[display]\ncountdown = false\n'
  await w.clock.advance(5000)
  expect((await shown($))?.text).toBeUndefined()
})

test('--json 이 실패하면 이전 설정을 두고 다음 주기에 다시 읽는다', async ($, on) => {
  const files: Record<string, string> = { ...KO }
  const w = setup(on, undefined, files)
  await start($)
  await step($, w)
  await w.clock.advance(1000) // 첫 tick 의 확인 (텍스트 그대로라 실행 안 함)
  files[CONFIG] = '[general]\nlanguage = "en"\n'
  w.configOut = { exitCode: 1, stdout: '' }
  await w.clock.advance(5000)
  expect(w.configRuns).toBe(2)
  expect((await shown($))?.text).toBe('캐시 59:54 남음')
  w.configOut = undefined
  await w.clock.advance(5000)
  expect(w.configRuns).toBe(3)
  expect((await shown($))?.text).toBe('Cache 59:49 left')
})

test('겹친 tick 이 --json 을 중복 실행하지 않는다', async ($, on) => {
  const files: Record<string, string> = { ...KO }
  const w = setup(on, undefined, files)
  await start($)
  let release = () => {}
  w.configGate = new Promise(resolve => (release = resolve))
  files[CONFIG] = '[general]\nlanguage = "en"\n'
  // 실행이 붙잡힌 동안 10초(확인 주기 2번) — 다음 tick 들은 실행 중인 읽기를 기다린다
  void w.clock.advance(10_000)
  await wait(30)
  expect(w.configRuns).toBe(2)
  release()
  await wait(30)
  expect(w.configRuns).toBe(2)
})

test('깨우기 창이 없어지면(interval ≥ ttl 로 바뀌면) 그때 1회만 "깨우기 꺼짐" 토스트', async ($, on) => {
  const files: Record<string, string> = { ...KO }
  const w = setup(on, undefined, files)
  await start($)
  const NO_WINDOW = '캐시 깨우기 꺼짐 — refresh_interval_minutes 가 cache_ttl_minutes 이상'
  files[CONFIG] = '[general]\nlanguage = "ko"\nrefresh_interval_minutes = 60\n'
  await w.clock.advance(5000)
  expect(w.toasts).toEqual([NO_WINDOW])
  // 창 없는 채로 다른 값만 바뀌면 다시 울리지 않는다
  files[CONFIG] = '[general]\nlanguage = "ko"\nrefresh_interval_minutes = 70\n'
  await w.clock.advance(5000)
  expect(w.configRuns).toBe(3)
  expect(w.toasts).toEqual([NO_WINDOW])
  // 창이 생겼다 없어지면 다시 1회
  files[CONFIG] = '[general]\nlanguage = "ko"\n'
  await w.clock.advance(5000)
  files[CONFIG] = '[general]\nlanguage = "ko"\nrefresh_interval_minutes = 60\n'
  await w.clock.advance(5000)
  expect(w.toasts).toEqual([NO_WINDOW, NO_WINDOW])
})

// 타이머 수를 세려고 mock.clock 대신 clock.every 를 직접 받는다 (같은 이벤트를 두 번 등록할 수 없다)
async function timersAfterStart($: Engine, on: On, files: Files): Promise<number> {
  let timers = 0
  mock.env(on, { HOME: '/home/t' })
  on('fs.read', (_$, e) => {
    const text = files[e.path]
    if (text === undefined) throw new Error(`ENOENT: ${e.path}`)
    return { value: text }
  })
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('clock.every', () => {
    timers += 1
    return { value: undefined }
  })
  await start($)
  return timers
}

test('countdown = false 여도 1초 타이머를 1개 건다 (깨우기용)', async ($, on) => {
  expect(await timersAfterStart($, on, { [CONFIG]: '[display]\ncountdown = false\n' })).toBe(1)
})

test('countdown 기본값이면 타이머를 1개 건다', async ($, on) => {
  expect(await timersAfterStart($, on, {})).toBe(1)
})

test('countdown = false 로 다시 시작하면(리로드) 남아 있던 띠를 바로 지운다', async ($, on) => {
  const files: Record<string, string> = { ...KO }
  const w = setup(on, undefined, files)
  await start($)
  await step($, w)
  await w.clock.advance(1000)
  expect((await shown($))?.text).toBe('캐시 59:59 남음')
  files[CONFIG] = '[display]\ncountdown = false\n'
  await start($) // 시계를 움직이지 않는다 — tick 이 아니라 session.start 가 지워야 한다
  expect((await shown($))?.text).toBeUndefined()
})

// 테스트 환경에는 setTimeout 이 있지만 hooks 모듈 타입(lib: es2023, DOM 없음)에는 선언이 없다
declare function setTimeout(callback: () => void, ms: number): unknown
// 같은 이유로 import.meta.url(테스트 런타임은 ESM)의 선언을 더한다
declare global {
  interface ImportMeta {
    readonly url: string
  }
}
const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

// tick 실패: 시계를 직접 쥐고(주기마다 테스트가 풀어 줌) clock.now 를 실패시킨다
test('tick 이 실패하면 첫 실패만 디버그 로그에 남기고 이후는 조용하다', async ($, on) => {
  let now = T0
  let isFailing = false
  const periods: (() => void)[] = []
  const logs: { text: string; to: string }[] = []
  mock.env(on, { HOME: '/home/t' })
  on('fs.read', () => ({ value: '[general]\nlanguage = "ko"\n' }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: JSON.stringify({ config: fakeConfig() }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('agent.list', () => ({ value: [] }))
  on('clock.now', () => {
    if (isFailing) throw new Error('clock down')
    return { value: now }
  })
  on('clock.every', () => new Promise(resolve => periods.push(() => resolve({ value: undefined }))))
  on('ui.log', (_$, e) => {
    logs.push({ text: e.text, to: e.to })
    return { value: undefined }
  })
  on('turn.step', async function* (_$, e) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn' as const, usage: CACHED }
  })
  const fire = async () => {
    const period = periods.shift()
    expect(period).toBeDefined()
    period?.()
    // 다음 주기를 청할 때까지(= fn 실행) 기다린 뒤, 그 tick 의 실패 처리까지 끝나도록 조금 더 기다린다
    for (let i = 0; i < 20 && periods.length === 0; i++) await wait(5)
    await wait(20)
  }
  await start($)
  const s = $.turn.step({ turnId: 't', index: 0, model: 'm', messageCount: 1 })
  for await (const _ of s) {
    // 청크 없음
  }
  now += 1000
  isFailing = true
  await fire()
  await fire()
  await fire()
  expect(logs).toHaveLength(1)
  expect(logs[0]).toMatchObject({ to: 'debug' })
  expect(logs[0]?.text).toMatch(/countdown tick failed \(.+\); later failures are not logged/)
})

for (const [lang, line, warn, expired, expiredToast] of [
  ['en', 'Cache 59:11 left', 'Cache: 10 min left', 'Cache expired', 'Cache expired — your next input rebuilds it'],
  ['ko', '캐시 59:11 남음', '캐시 10분 남음', '캐시 만료', '캐시 만료 — 다음 입력은 캐시를 새로 만듦'],
  ['ja', 'キャッシュ残り 59:11', 'キャッシュ残り10分', 'キャッシュ期限切れ', 'キャッシュ期限切れ — 次の入力でキャッシュを作り直します'],
  ['zh', '缓存剩余 59:11', '缓存剩余 10 分钟', '缓存已过期', '缓存已过期 — 下次输入将重新创建缓存'],
] as const) {
  test(`language = "${lang}" 이면 띠·토스트 문구가 그 언어로 나온다`, async ($, on) => {
    const w = setup(on, undefined, { [CONFIG]: `[general]\nlanguage = "${lang}"\n` })
    await start($)
    await step($, w)
    await w.clock.advance(49_000)
    expect((await shown($))?.text).toBe(line)
    await w.clock.advance(60 * MIN)
    expect((await shown($))?.text).toBe(expired)
    expect(w.toasts).toEqual([warn, expiredToast])
  })
}

// ── 백그라운드 에이전트가 도는 동안은 숨김 ──
const agent = (status: AgentStatus): AgentInfo => ({ id: `a-${status}`, description: 'lane', type: 'general-purpose', status })

for (const status of ['pending', 'running', 'waiting'] as const) {
  test(`백그라운드 에이전트가 ${status} 이면 띠를 숨기고, 끝나면 다시 보인다`, async ($, on) => {
    const w = setup(on)
    await start($)
    await step($, w)
    w.agents = [agent('idle'), agent(status)]
    await w.clock.advance(1000)
    const hidden = await shown($)
    expect(hidden?.text).toBeUndefined()
    expect(hidden?.tree).toMatchObject({ type: 'Text', children: ['below'] })
    w.agents = [agent('idle'), agent('completed'), agent('failed'), agent('killed')]
    await w.clock.advance(1000)
    expect((await shown($))?.text).toBe('캐시 59:58 남음')
  })
}

test('에이전트가 도는 동안에도 경고·만료 토스트는 울린다 (캐시 시계는 흐른다)', async ($, on) => {
  const w = setup(on)
  await start($)
  await step($, w)
  w.agents = [agent('running')]
  await w.clock.advance(60 * MIN)
  expect((await shown($))?.text).toBeUndefined()
  expect(w.toasts).toEqual([WARN, EXPIRED])
})

// ── /compact 직후 띠 비움 ──
const compact = ($: Engine, trigger: SessionCompactTrigger, agentId?: string) =>
  $.session.compact({ trigger, messages: [SUMMARY], ...(agentId ? { agentId } : {}) })

for (const trigger of ['manual', 'plugin'] as const) {
  test(`${trigger} compact 뒤에는 띠를 비우고, 다음 캐시 요청부터 60:00 으로 다시 센다`, async ($, on) => {
    const w = setup(on)
    await start($)
    await step($, w)
    await w.clock.advance(1000)
    expect((await shown($))?.text).toBe('캐시 59:59 남음')
    await compact($, trigger)
    expect((await shown($))?.text).toBeUndefined()
    await w.clock.advance(3000)
    expect((await shown($))?.text).toBeUndefined()
    await step($, w)
    await w.clock.advance(1000)
    expect((await shown($))?.text).toBe('캐시 59:59 남음')
  })
}

for (const [name, run] of [
  ['거부된(skip) compact', ($: Engine, w: World) => ((w.compactSkip = 'blocked'), compact($, 'manual'))],
  ['서브에이전트 compact', ($: Engine) => compact($, 'manual', 'agent-1')],
  ['auto compact(답변 도중)', ($: Engine) => compact($, 'auto')],
  ['precompute', ($: Engine) => compact($, 'precompute')],
] as const) {
  test(`${name}은 띠를 그대로 둔다`, async ($, on) => {
    const w = setup(on)
    await start($)
    await step($, w)
    await w.clock.advance(1000)
    await run($, w)
    expect((await shown($))?.text).toBe('캐시 59:59 남음')
    await w.clock.advance(1000)
    expect((await shown($))?.text).toBe('캐시 59:58 남음')
  })
}

test('compact 순간 진행 중이던 tick 이 옛 글자를 다시 써도 띠는 되살아나지 않는다', async ($, on) => {
  const w = setup(on)
  await start($)
  await step($, w)
  await w.clock.advance(1000)
  // tick 을 base 를 읽은 뒤(agent.list)에서 붙잡아 두고 그 사이에 compact
  let release = () => {}
  w.gate = new Promise(resolve => (release = resolve))
  await w.clock.advance(1000)
  await compact($, 'manual')
  release()
  await wait(20)
  expect((await shown($))?.text).toBeUndefined()
  w.gate = undefined
  await w.clock.advance(1000)
  expect((await shown($))?.text).toBeUndefined()
})

// ── 깨우기: 캐시 마지막 적중 + refresh_interval 에 refresh.py --now, exit 2 면 ping 을 프롬프트로 ──
const PING = "[cn:keepalive 10:00, 1/3] reply with exactly 'ok @10:00 (1/3)'. No tools, no analysis. Use minimal output tokens."
const STDIN = JSON.stringify({ session_id: 'sid-1' })

test('refresh_interval 이 지나면 refresh.py --now 를 1회 돌리고, exit 2 면 stderr 를 프롬프트로 낸다', async ($, on) => {
  const w = setup(on)
  await start($)
  await step($, w)
  await w.clock.advance(50 * MIN - 1000)
  expect(w.runs).toEqual([])
  await w.clock.advance(1000)
  await wait(20)
  expect(w.runs).toHaveLength(1)
  expect(w.runs[0]).toMatchObject({ argv: [expect.any(String), expect.any(String), '--now'], stdin: STDIN, timeoutMs: 60_000 })
  expect(w.runs[0]?.argv[0]).toBe('python3')
  expect(w.submits).toEqual([PING])
  // 같은 기준 시각으로는 다시 하지 않는다
  await w.clock.advance(5 * MIN)
  await wait(20)
  expect(w.runs).toHaveLength(1)
  // 깨우기 turn 이 캐시를 읽으면 기준 시각이 갱신되어 다음 주기로 이어진다
  await step($, w)
  await w.clock.advance(50 * MIN)
  await wait(20)
  expect(w.runs).toHaveLength(2)
  expect(w.submits).toEqual([PING, PING])
})

test('실행하는 스크립트는 로드된 플러그인 디렉터리($.plugin.root)의 scripts/refresh.py 다', async ($, on) => {
  const w = setup(on)
  await start($)
  await step($, w)
  await w.clock.advance(50 * MIN)
  await wait(20)
  // 이 테스트 파일(hooks/register.test.tsx) 옆 플러그인 디렉터리 = 테스트가 로드한 플러그인의 root
  const pluginRoot = decodeURIComponent(import.meta.url.replace(/^file:\/\//, '')).replace(/\/hooks\/[^/]+$/, '')
  expect(w.runs[0]?.argv[1]).toBe(`${pluginRoot}/scripts/refresh.py`)
})

test('실행이 끝나기 전에 tick 이 계속 돌아도 중복 실행하지 않는다', async ($, on) => {
  const w = setup(on)
  let release = () => {}
  w.runGate = new Promise(resolve => (release = resolve))
  await start($)
  await step($, w)
  await w.clock.advance(50 * MIN)
  await w.clock.advance(30_000)
  await wait(20)
  expect(w.runs).toHaveLength(1)
  expect(w.submits).toEqual([])
  release()
  await wait(20)
  expect(w.runs).toHaveLength(1)
  expect(w.submits).toEqual([PING])
})

test('겹친 tick(앞 tick 이 끝나기 전에 다음 tick)이 동시에 판정해도 1회만 실행한다', async ($, on) => {
  const w = setup(on)
  await start($)
  await step($, w)
  await w.clock.advance(50 * MIN - 1000)
  // tick 을 agent.list 에서 붙잡아 50:00 이후 tick 여러 개를 쌓은 뒤 한꺼번에 푼다
  let release = () => {}
  w.gate = new Promise(resolve => (release = resolve))
  await w.clock.advance(3000)
  release()
  await wait(20)
  w.gate = undefined
  expect(w.runs).toHaveLength(1)
  expect(w.submits).toEqual([PING])
})

test('stderr 에 경고 줄이 섞여도 ping 줄만 프롬프트로 낸다', async ($, on) => {
  const w = setup(on)
  w.run = { exitCode: 2, stderr: `[cn:warn] invalid general.auto_wakes: 'x' — 기본값 2\n${PING}\n[cn:warn] other\n` }
  await start($)
  await step($, w)
  await w.clock.advance(50 * MIN)
  await wait(20)
  expect(w.submits).toEqual([PING])
})

test('exit 2 여도 ping 줄이 없으면 프롬프트를 내지 않는다', async ($, on) => {
  const w = setup(on)
  w.run = { exitCode: 2, stderr: '[cn:warn] only a warning\n' }
  await start($)
  await step($, w)
  await w.clock.advance(50 * MIN)
  await wait(20)
  expect(w.runs).toHaveLength(1)
  expect(w.submits).toEqual([])
})

for (const exitCode of [0, 1] as const) {
  test(`exit ${exitCode} 이면 stderr 에 ping 줄이 있어도 프롬프트를 내지 않는다`, async ($, on) => {
    const w = setup(on)
    w.run = { exitCode, stderr: `${PING}\n` }
    await start($)
    await step($, w)
    await w.clock.advance(51 * MIN)
    await wait(20)
    expect(w.runs).toHaveLength(1)
    expect(w.submits).toEqual([])
  })
}

// 시계를 직접 쥔다: 주기는 테스트가 하나씩 풀고, 그 사이 시각은 tick 없이 옮긴다 (리로드·잠자기 복귀 뒤 첫 tick 재현)
function heldClock(on: On) {
  const c = { now: T0, periods: [] as (() => void)[], runs: 0 }
  mock.env(on, { HOME: '/home/t' })
  on('fs.read', () => ({ value: '[general]\nlanguage = "ko"\n' }))
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'sid-1' }))
  on('agent.list', () => ({ value: [] }))
  on('ui.toast', () => ({ value: undefined }))
  on('clock.now', () => ({ value: c.now }))
  on('clock.every', () => new Promise(resolve => c.periods.push(() => resolve({ value: undefined }))))
  on('process.run', (_$, e) => {
    // 설정 읽기(--json)는 깨우기 횟수에서 뺀다
    const isConfig = e.argv[2] === '--json'
    if (!isConfig) c.runs += 1
    const stdout = isConfig ? JSON.stringify({ config: fakeConfig('language = "ko"') }) : ''
    return { value: { stdout, stderr: '', exitCode: 0, isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('turn.step', async function* (_$, e) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn' as const, usage: CACHED }
  })
  const fire = async () => {
    c.periods.shift()?.()
    await wait(30)
  }
  return { c, fire }
}

for (const [name, gap, runs] of [
  ['캐시가 이미 만료된 기준 시각(ttl 경과 후 첫 tick)이면 깨우지 않는다', 61 * MIN, 0],
  ['첫 tick 이 정확히 ttl 이면(경계) 깨우지 않는다', 60 * MIN, 0],
  ['첫 tick 이 깨우기 창(경고 ~ 만료) 안이면 깨운다 (대조군)', 55 * MIN, 1],
] as const) {
  test(name, async ($, on) => {
    const { c, fire } = heldClock(on)
    await start($)
    const s = $.turn.step({ turnId: 't', index: 0, model: 'm', messageCount: 1 })
    for await (const _ of s) {
      // 청크 없음
    }
    c.now = T0 + gap
    await fire()
    await fire()
    expect(c.runs).toBe(runs)
  })
}

// 시계를 50분씩 두 번 움직여(1초 주기 약 6000회) 스위트에서 가장 무겁다 — 부하 시 기본 5초 상한에 걸려 넉넉히 둔다
test('process.run 이 실패해도 tick·띠는 계속 돌고 디버그 로그는 1회만 남긴다', { timeoutMs: 15000 }, async ($, on) => {
  const w = setup(on)
  w.runError = new Error('spawn python3 ENOENT')
  await start($)
  await step($, w)
  await w.clock.advance(50 * MIN)
  await wait(20)
  expect(w.runs).toHaveLength(1)
  expect(w.submits).toEqual([])
  expect(w.logs).toHaveLength(1)
  // 엔진은 실패한 process.run 을 자기 말로 감싸 reject 한다
  expect(w.logs[0]).toMatch(/^cache-necromancer: wake failed \(.+\); later failures are not logged$/)
  await w.clock.advance(1000)
  expect((await shown($))?.text).toBe('캐시 09:59 남음')
  // 다음 기준 시각의 실패는 로그를 더하지 않는다
  await step($, w)
  await w.clock.advance(50 * MIN)
  await wait(20)
  expect(w.runs).toHaveLength(2)
  expect(w.logs).toHaveLength(1)
})

for (const [name, clear] of [
  ['session.end(/clear)', ($: Engine) => $.session.end({ reason: 'clear', sessionId: 's', resume: { id: 's' } })],
  ['manual compact', ($: Engine) => compact($, 'manual')],
] as const) {
  test(`${name} 뒤에는 기준 시각이 없어 깨우지 않는다`, async ($, on) => {
    const w = setup(on)
    await start($)
    await step($, w)
    await w.clock.advance(10 * MIN)
    await clear($)
    await w.clock.advance(60 * MIN)
    await wait(20)
    expect(w.runs).toEqual([])
  })
}

test('countdown = false 여도 깨우기는 동작하고 띠는 없다', async ($, on) => {
  const w = setup(on, undefined, { [CONFIG]: '[display]\ncountdown = false\n' })
  await start($)
  await step($, w)
  await w.clock.advance(50 * MIN)
  await wait(20)
  expect(w.runs).toHaveLength(1)
  expect(w.submits).toEqual([PING])
  expect((await shown($))?.text).toBeUndefined()
})

test('refresh_interval_minutes ≥ cache_ttl_minutes 면 세션 시작 때 "깨우기 꺼짐" 토스트 1회, 깨우지 않는다', async ($, on) => {
  const w = setup(on, undefined, { [CONFIG]: '[general]\nlanguage = "ko"\nrefresh_interval_minutes = 60\ncache_ttl_minutes = 60\n' })
  await start($)
  expect(w.toasts).toEqual(['캐시 깨우기 꺼짐 — refresh_interval_minutes 가 cache_ttl_minutes 이상'])
  await step($, w)
  await w.clock.advance(61 * MIN)
  await wait(20)
  expect(w.runs).toEqual([])
  expect(w.toasts).toEqual(['캐시 깨우기 꺼짐 — refresh_interval_minutes 가 cache_ttl_minutes 이상', EXPIRED])
})

// ── 띠 뒤 정보: 살린 횟수·꺼짐·남은 깨우기 (Python 이 쓰는 marker 를 읽음) ──
const MARKER = '/home/t/.cache-necromancer/marker/sid-1.json'
// 기대 시각은 런타임 로컬 시각대로 계산한다 (mod 와 같은 Date 기준)
const hhmm = (ms: number) => {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}
// 생존 시각 = 기준 시각(step 시점 T0) + n × 50분 + 60분 (lib/wake_plan.py survive_until_ns 와 같은 식, grace 없음)
const until = (n: number) => hhmm(T0 + n * 50 * MIN + 60 * MIN)
// 기본 auto_wakes = 2
const AUTO = KO[CONFIG] ?? ''

async function bandWith($: Engine, on: On, toml: string, mark: string | undefined, over: BandOver = {}) {
  const w = setup(on, undefined, { [CONFIG]: toml, ...(mark === undefined ? {} : { [MARKER]: mark }) })
  await start($)
  await step($, w)
  await w.clock.advance(49_000)
  return (await shown($, over))?.text
}

for (const [name, toml, mark, tail] of [
  ['자동: 남은 = auto_wakes(기본 2) - wake_count', AUTO, '{"wake_count": 0}', ` · 깨우기 2회 남음 (${until(2)}까지)`],
  ['자동 깨운 직후: 살린 횟수 + 줄어든 남은 횟수', AUTO, '{"wake_count": 1}', ` · 1번 살림 · 깨우기 1회 남음 (${until(1)}까지)`],
  ['자동 다 씀: 살린 횟수만 (남은 0 은 생략)', AUTO, '{"wake_count": 2}', ' · 2번 살림'],
  ['덮어쓰기 충전 직후', AUTO, '{"set_budget_remaining": 3, "set_budget_total": 3}', ` · 깨우기 3회 남음 (${until(3)}까지)`],
  ['덮어쓰기 소비 중 (자동 몫과 무관)', AUTO, '{"wake_count": 1, "set_budget_remaining": 2, "set_budget_total": 3}', ` · 1번 살림 · 깨우기 2회 남음 (${until(2)}까지)`],
  ['덮어쓰기 다 씀: 자동 몫으로 돌아가지 않는다', AUTO, '{"wake_count": 3, "set_budget_remaining": 0, "set_budget_total": 3}', ' · 3번 살림'],
  ['wake_off: 깨우기 꺼짐', AUTO, '{"wake_off": true}', ' · 깨우기 꺼짐'],
  ['wake_off 이면 충전·자동 몫보다 꺼짐이 앞선다', AUTO, '{"wake_count": 1, "wake_off": true, "set_budget_remaining": 2, "set_budget_total": 3}', ' · 1번 살림 · 깨우기 꺼짐'],
  ['wake_off 가 true 가 아니면(문자열 등) 꺼짐 아님', AUTO, '{"wake_off": "yes"}', ` · 깨우기 2회 남음 (${until(2)}까지)`],
  ['auto_wakes = 5', `${AUTO}auto_wakes = 5\n`, '{"wake_count": 1}', ` · 1번 살림 · 깨우기 4회 남음 (${until(4)}까지)`],
  ['auto_wakes = 10 (상한)', `${AUTO}auto_wakes = 10\n`, '{}', ` · 깨우기 10회 남음 (${until(10)}까지)`],
  ['auto_wakes = 0: 자동 몫 없음', `${AUTO}auto_wakes = 0\n`, '{}', ''],
  ['auto_wakes = 0 이어도 덮어쓰기는 보인다', `${AUTO}auto_wakes = 0\n`, '{"set_budget_remaining": 1, "set_budget_total": 1}', ` · 깨우기 1회 남음 (${until(1)}까지)`],
  ['refresh_interval ≥ ttl(깨우기 창 없음)이면 남은 0 — 자동·덮어쓰기 모두 생략', `${AUTO}refresh_interval_minutes = 60\n`, '{"wake_count": 1, "set_budget_remaining": 2, "set_budget_total": 3}', ' · 1번 살림'],
  ['marker 없음', AUTO, undefined, ''],
  ['marker 깨짐', AUTO, '{"wake_count": ', ''],
  ['marker 가 객체 아님', AUTO, '[1, 2]', ''],
] as const) {
  test(`띠 뒤 정보 — ${name}`, async ($, on) => {
    expect(await bandWith($, on, toml, mark)).toBe(`캐시 59:11 남음${tail}`)
  })
}

test('기본 설정(en) 문구 — 1회는 단수 wake', async ($, on) => {
  expect(await bandWith($, on, '', '{"wake_count": 1}')).toBe(`Cache 59:11 left · Revived 1× · 1 wake left (until ${until(1)})`)
})

test('기본 설정(en) 문구 — 2회 이상은 복수 wakes', async ($, on) => {
  expect(await bandWith($, on, '', '{}')).toBe(`Cache 59:11 left · 2 wakes left (until ${until(2)})`)
})

for (const [lang, mark, line] of [
  ['en', '{"wake_count": 1, "wake_off": true}', 'Cache 59:11 left · Revived 1× · Wake off'],
  ['ja', '{"wake_count": 1}', `キャッシュ残り 59:11 · 1回蘇生 · 残り1回 (${until(1)}まで)`],
  ['ja', '{"wake_off": true}', 'キャッシュ残り 59:11 · 自動延長オフ'],
  ['zh', '{"wake_count": 1}', `缓存剩余 59:11 · 已复活 1 次 · 还剩 1 次唤醒 (至 ${until(1)})`],
  ['zh', '{"wake_off": true}', '缓存剩余 59:11 · 唤醒已关闭'],
] as const) {
  test(`띠 뒤 정보 문구 — ${lang} ${mark}`, async ($, on) => {
    expect(await bandWith($, on, `[general]\nlanguage = "${lang}"\n`, mark)).toBe(line)
  })
}

test('session id 가 marker 파일명 모양이 아니면 읽지 않는다', async ($, on) => {
  const w = setup(on, undefined, { [CONFIG]: AUTO, '/home/t/.cache-necromancer/marker/../x.json': '{}' })
  w.sid = '../x'
  await start($)
  await step($, w)
  await w.clock.advance(49_000)
  expect((await shown($))?.text).toBe('캐시 59:11 남음')
})

// "캐시 59:11 남음"(15칸) · "1번 살림"(+11) · "깨우기 1회 남음 (HH:MM까지)"(+30). 글자 폭 = columns - 6 - ⚙ 버튼 7칸
for (const [columns, tail] of [
  [69, ` · 1번 살림 · 깨우기 1회 남음 (${until(1)}까지)`],
  [68, ` · 깨우기 1회 남음 (${until(1)}까지)`],
  [58, ` · 깨우기 1회 남음 (${until(1)}까지)`],
  [57, ''],
] as const) {
  test(`폭이 좁으면 살린 횟수 → 남은 깨우기 순으로 뺀다 (columns ${columns})`, async ($, on) => {
    expect(await bandWith($, on, AUTO, '{"wake_count": 1}', { columns })).toBe(`캐시 59:11 남음${tail}`)
  })
}

test('만료되면 뒤 정보를 붙이지 않는다', async ($, on) => {
  const w = setup(on, undefined, { [CONFIG]: AUTO, [MARKER]: '{"wake_count": 0}' })
  await start($)
  await step($, w)
  await w.clock.advance(60 * MIN)
  expect((await shown($))?.text).toBe('캐시 만료')
})

test('marker 가 바뀌면 5초 안에 띠에 반영한다', async ($, on) => {
  const files: Record<string, string> = { [CONFIG]: AUTO, [MARKER]: '{"wake_count": 0}' }
  const w = setup(on, undefined, files)
  await start($)
  await step($, w)
  await w.clock.advance(1000)
  expect((await shown($))?.text).toBe(`캐시 59:59 남음 · 깨우기 2회 남음 (${until(2)}까지)`)
  files[MARKER] = '{"wake_count": 1}'
  await w.clock.advance(5000)
  expect((await shown($))?.text).toBe(`캐시 59:54 남음 · 1번 살림 · 깨우기 1회 남음 (${until(1)}까지)`)
})

test('깨우기를 마치면 다음 tick 에 바뀐 marker 를 바로 띠에 반영한다', async ($, on) => {
  const files: Record<string, string> = { [CONFIG]: AUTO, [MARKER]: '{"wake_count": 0}' }
  const w = setup(on, undefined, files)
  w.run = { exitCode: 0, stderr: '' }
  await start($)
  await step($, w)
  await w.clock.advance(50 * MIN - 1000)
  // refresh.py 가 marker 를 바꾼 것처럼
  files[MARKER] = '{"wake_count": 1}'
  await w.clock.advance(1000)
  await wait(20)
  expect(w.runs).toHaveLength(1)
  await w.clock.advance(1000)
  expect((await shown($))?.text).toBe(`캐시 09:59 남음 · 1번 살림 · 깨우기 1회 남음 (${until(1)}까지)`)
})

// ── 충전 재판정: 같은 기준 시각으로 이미 돌렸는데(알림 없이 끝남) 그 뒤 /cn:set 으로 충전이 바뀌면 1회 더 ──
const CHARGED = (at: number, left = 3) => `{"set_budget_remaining": ${left}, "set_budget_total": 3, "set_charged_at_ns": ${at}}`

for (const countdown of [true, false]) {
  test(`충전이 바뀌면 같은 기준 시각에서 refresh.py 를 1회 더 돌리고, 그대로면 다시 안 한다 (countdown ${countdown})`, async ($, on) => {
    const files: Record<string, string> = { [CONFIG]: `${AUTO}[display]\ncountdown = ${countdown}\n`, [MARKER]: CHARGED(100) }
    const w = setup(on, undefined, files)
    // Python 이 깨우지 않고 끝난 경우 (예: 진행 중 turn)
    w.run = { exitCode: 0, stderr: '' }
    await start($)
    await step($, w)
    await w.clock.advance(50 * MIN)
    await wait(20)
    expect(w.runs).toHaveLength(1)
    // 충전 그대로(남은 횟수가 있어도)면 다시 돌리지 않는다
    await w.clock.advance(MIN)
    await wait(20)
    expect(w.runs).toHaveLength(1)
    // /cn:set 으로 새 충전 → 5초 안에 marker 를 다시 읽고 1회 더
    files[MARKER] = CHARGED(200)
    await w.clock.advance(5000)
    await wait(20)
    expect(w.runs).toHaveLength(2)
    expect(w.runs[1]).toMatchObject({ stdin: STDIN })
    await w.clock.advance(MIN)
    await wait(20)
    expect(w.runs).toHaveLength(2)
  })
}

for (const [name, mark] of [
  ['wake_off', '{"wake_off": true, "set_charged_at_ns": 200}'],
  ['충전 남은 0', CHARGED(200, 0)],
] as const) {
  test(`충전이 바뀌어도 ${name} 이면 다시 돌리지 않는다`, async ($, on) => {
    const files: Record<string, string> = { [CONFIG]: AUTO, [MARKER]: CHARGED(100) }
    const w = setup(on, undefined, files)
    w.run = { exitCode: 0, stderr: '' }
    await start($)
    await step($, w)
    await w.clock.advance(50 * MIN)
    await wait(20)
    files[MARKER] = mark
    await w.clock.advance(MIN)
    await wait(20)
    expect(w.runs).toHaveLength(1)
  })
}

test('충전 재판정도 겹친 tick 이 동시에 판정하면 1회만 실행한다', async ($, on) => {
  const files: Record<string, string> = { [CONFIG]: AUTO, [MARKER]: CHARGED(100) }
  const w = setup(on, undefined, files)
  w.run = { exitCode: 0, stderr: '' }
  await start($)
  await step($, w)
  await w.clock.advance(50 * MIN)
  await wait(20)
  expect(w.runs).toHaveLength(1)
  files[MARKER] = CHARGED(200)
  // tick 을 agent.list 에서 붙잡아 marker 재읽기 이후 tick 여러 개를 쌓은 뒤 한꺼번에 푼다
  let release = () => {}
  w.gate = new Promise(resolve => (release = resolve))
  await w.clock.advance(8000)
  release()
  await wait(20)
  w.gate = undefined
  expect(w.runs).toHaveLength(2)
})

test('깨우기 직전에 충전이 바뀌어 Python 이 새 충전으로 깨웠으면 재판정하지 않는다 (claim 때 본 marker 가 묵었어도)', async ($, on) => {
  const files: Record<string, string> = { [CONFIG]: AUTO, [MARKER]: CHARGED(100) }
  const w = setup(on, undefined, files)
  await start($)
  await step($, w)
  await w.clock.advance(50 * MIN - 2000)
  // mod 가 마지막으로 읽은 뒤(5초 안) 충전이 바뀌고 곧바로 깨우기 tick
  files[MARKER] = CHARGED(200, 2)
  await w.clock.advance(2000)
  await wait(20)
  expect(w.submits).toEqual([PING])
  // ping turn 이 아직 기준 시각을 바꾸기 전에도 같은 충전으로 다시 돌리지 않는다
  await w.clock.advance(10_000)
  await wait(20)
  expect(w.runs).toHaveLength(1)
})

test('refresh.py 가 도는 동안 충전이 바뀌어도 재판정이 겹치지 않는다 (실행 중엔 재판정 안 함)', async ($, on) => {
  const files: Record<string, string> = { [CONFIG]: AUTO, [MARKER]: CHARGED(100) }
  const w = setup(on, undefined, files)
  let release = () => {}
  w.runGate = new Promise(resolve => (release = resolve))
  await start($)
  await step($, w)
  await w.clock.advance(50 * MIN)
  await wait(20)
  expect(w.runs).toHaveLength(1)
  // 실행이 붙잡힌 동안 /cn:set → 5초 marker 재읽기가 새 충전을 본다
  files[MARKER] = CHARGED(200)
  await w.clock.advance(6000)
  await wait(20)
  expect(w.runs).toHaveLength(1)
  // 끝나면 Python 이 본 충전(200)을 적으므로 같은 충전으로 다시 돌지 않는다
  release()
  await wait(20)
  await w.clock.advance(6000)
  await wait(20)
  expect(w.runs).toHaveLength(1)
  expect(w.submits).toEqual([PING])
})

test('refresh.py 실행이 실패해도 충전 기록이 채워져, 그 뒤 충전이 바뀌면 재판정한다', async ($, on) => {
  const files: Record<string, string> = { [CONFIG]: AUTO, [MARKER]: CHARGED(100) }
  const w = setup(on, undefined, files)
  w.runError = new Error('spawn python3 ENOENT')
  await start($)
  await step($, w)
  await w.clock.advance(50 * MIN)
  await wait(20)
  expect(w.runs).toHaveLength(1)
  // 실패 직후 충전 그대로면 다시 안 한다
  await w.clock.advance(6000)
  await wait(20)
  expect(w.runs).toHaveLength(1)
  files[MARKER] = CHARGED(200)
  await w.clock.advance(6000)
  await wait(20)
  expect(w.runs).toHaveLength(2)
})

test('리로드 직후(wokeFor 는 남고 wokeCharge 는 null 로 시작) 같은 기준 시각으로 재실행하지 않는다', async ($, on) => {
  const w = setup(on, undefined, { [CONFIG]: AUTO, [MARKER]: CHARGED(100) })
  // 옛 모듈이 이 기준 시각(step 시점 T0)으로 이미 깨운 상태를 host 에 남긴 것처럼
  on('state.get', (_$, e, next) => (e.key === 'wokeFor' ? { value: { value: T0, version: 1 } } : next(e)))
  await step($, w)
  await w.clock.advance(55 * MIN)
  await wait(20)
  expect(w.runs).toEqual([])
})

test('prompt.submit 이 ping 을 거부(drop)하면 디버그 로그를 1회만 남긴다', async ($, on) => {
  const w = setup(on)
  w.drop = 'a Stop stands'
  await start($)
  await step($, w)
  await w.clock.advance(50 * MIN)
  await wait(20)
  expect(w.submits).toEqual([PING])
  expect(w.logs).toEqual(['cache-necromancer: ping dropped (a Stop stands); later failures are not logged'])
  await step($, w)
  await w.clock.advance(50 * MIN)
  await wait(20)
  expect(w.submits).toEqual([PING, PING])
  expect(w.logs).toHaveLength(1)
})

// ── 리로드: session.start 없이 render·turn.step 만 와도 타이머가 걸린다 (모듈 로드당 1개) ──
function countTimers(on: On): { timers: number } {
  const c = { timers: 0 }
  mock.env(on, { HOME: '/home/t' })
  on('fs.read', () => ({ value: '[general]\nlanguage = "ko"\n' }))
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('clock.now', () => ({ value: T0 }))
  // 첫 주기를 풀지 않아 타이머 1개 = 호출 1번
  on('clock.every', () => {
    c.timers += 1
    return new Promise<never>(() => {})
  })
  on('ui.render', { component: 'PromptHint' }, ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>below</Text>
  })
  on('turn.step', async function* (_$, e) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn' as const, usage: CACHED }
  })
  return c
}

async function mountBand($: Engine) {
  const ui = await $.ui.mount(band('terminal'))
  await ui.unmount()
}

async function stepOnce($: Engine) {
  for await (const _ of $.turn.step({ turnId: 't', index: 0, model: 'm', messageCount: 1 })) {
    // 청크 없음
  }
}

test('리로드 뒤 띠만 그려져도(render) 타이머를 1개 걸고, 다시 그려도 늘지 않는다', async ($, on) => {
  const c = countTimers(on)
  await mountBand($)
  await mountBand($)
  expect(c.timers).toBe(1)
})

test('리로드 뒤 요청(turn.step)만 와도 타이머를 1개 걸고, render·session.start 가 더 와도 늘지 않는다', async ($, on) => {
  const c = countTimers(on)
  await stepOnce($)
  await stepOnce($)
  expect(c.timers).toBe(1)
  await mountBand($)
  await start($)
  expect(c.timers).toBe(1)
})

test('session.start 없이 시작해도 첫 tick 이 설정을 읽어 띠·깨우기가 동작한다', async ($, on) => {
  const w = setup(on)
  await step($, w)
  await w.clock.advance(49_000)
  expect((await shown($))?.text).toBe('캐시 59:11 남음')
  await w.clock.advance(50 * MIN - 49_000)
  await wait(20)
  expect(w.runs).toHaveLength(1)
  expect(w.submits).toEqual([PING])
})

test('render 로 먼저 기동한 타이머도 띠를 갱신하고 깨우기(process.run·prompt.submit)를 한다', async ($, on) => {
  const w = setup(on)
  expect((await shown($))?.text).toBeUndefined()
  await step($, w)
  await w.clock.advance(49_000)
  expect((await shown($))?.text).toBe('캐시 59:11 남음')
  await w.clock.advance(50 * MIN - 49_000)
  await wait(20)
  expect(w.runs).toHaveLength(1)
  expect(w.submits).toEqual([PING])
  expect(w.logs).toEqual([])
})

// ── 옛 코드(0.10.0)가 남긴 모양의 label 이 host 에 남은 채 리로드 ──
for (const withStart of [true, false]) {
  test(`0.10.0 모양 label({text,tone})이 남아 있어도 띠·깨우기가 동작한다 (session.start ${withStart ? '옴' : '안 옴'})`, async ($, on) => {
    const w = setup(on)
    let isStale = true
    // shape 태그 없이 저장된 옛 값을 label 을 새로 쓰기 전까지 돌려준다
    on('state.get', (_$, e, next) => {
      if (isStale && e.key === 'label') return { value: { value: { text: '캐시 10:00 남음', tone: 'normal' }, version: 1 } }
      return next(e)
    })
    on('state.set', (_$, e, next) => {
      if (e.key === 'label') isStale = false
      return next(e)
    })
    if (withStart) await start($)
    await step($, w)
    await w.clock.advance(49_000)
    await wait(20)
    expect((await shown($))?.text).toBe('캐시 59:11 남음')
    await w.clock.advance(50 * MIN - 49_000)
    await wait(30)
    expect(w.runs).toHaveLength(1)
    expect(w.logs).toEqual([])
  })
}

// ── 띠 배경: 남은 시간 3단계 (경계는 위 구간 — 표시 초 기준), 글자는 카운트다운·뒤 정보 모두 #111111 ──
for (const [left, bg] of [
  ['59:59', '#4fae70'],
  ['40:00', '#4fae70'],
  ['39:59', '#e0a040'],
  ['10:00', '#e0a040'],
  ['09:59', '#e06c66'],
  ['00:01', '#e06c66'],
] as const) {
  test(`남은 ${left} 이면 배경 ${bg}`, async ($, on) => {
    const w = setup(on)
    await start($)
    await step($, w)
    const [mm = 0, ss = 0] = left.split(':').map(Number)
    await w.clock.advance(60 * MIN - (mm * 60 + ss) * 1000)
    expect(await shown($)).toMatchObject({ text: `캐시 ${left} 남음`, bg, color: '#111111', bold: true })
  })
}

test('만료면 배경 빨강(#e06c66)', async ($, on) => {
  const w = setup(on)
  await start($)
  await step($, w)
  await w.clock.advance(61 * MIN)
  expect(await shown($)).toMatchObject({ text: '캐시 만료', bg: '#e06c66', color: '#111111' })
})

test('ttl 이 60분보다 길어도 남은 초로 색을 정한다 (90분 ttl: 89:00·40:00 초록, 39:59 주황)', async ($, on) => {
  const w = setup(on, undefined, { [CONFIG]: '[general]\nlanguage = "ko"\ncache_ttl_minutes = 90\nrefresh_interval_minutes = 80\n' })
  await start($)
  await step($, w)
  await w.clock.advance(MIN)
  expect(await shown($)).toMatchObject({ text: '캐시 89:00 남음', bg: '#4fae70' })
  await w.clock.advance(49 * MIN)
  expect(await shown($)).toMatchObject({ text: '캐시 40:00 남음', bg: '#4fae70' })
  await w.clock.advance(1000)
  expect(await shown($)).toMatchObject({ text: '캐시 39:59 남음', bg: '#e0a040' })
})

test('뒤 정보도 카운트다운과 같은 글자색(#111111), 굵기는 카운트다운만', async ($, on) => {
  const w = setup(on, undefined, { [CONFIG]: AUTO, [MARKER]: '{"wake_count": 0}' })
  await start($)
  await step($, w)
  await w.clock.advance(55 * MIN)
  const s = await shown($)
  expect(s).toMatchObject({ text: `캐시 05:00 남음 · 깨우기 2회 남음 (${until(2)}까지)`, bg: '#e06c66', color: '#111111', bold: true, extraColor: '#111111' })
  expect(s?.extraBold).toBeUndefined()
})

// ── 띠 위치: [display] strip_position (bottom 기본 = 아래 트리 → 빈 줄 → 띠, top = 띠 → 아래 트리, 빈 줄 없음) ──
for (const columns of [39, 90, 128]) {
  test(`strip_position = "top" 이면 띠가 먼저, 빈 줄 없음 · 폭·규격은 bottom 과 같다 (columns ${columns})`, async ($, on) => {
    const w = setup(on, undefined, { [CONFIG]: '[general]\nlanguage = "ko"\n[display]\nstrip_position = "top"\n' })
    await start($)
    await step($, w)
    await w.clock.advance(49_000)
    const strip = { type: 'Box', props: { backgroundColor: '#4fae70', marginX: 1, paddingX: 2, width: columns - 2, justifyContent: 'space-between' } }
    const top = await shown($, { columns })
    expect(top?.tree).toEqual(expect.objectContaining({ type: 'Box', props: { flexDirection: 'column' } }))
    expect(top?.tree).toMatchObject({ children: [strip, { type: 'Text', children: ['below'] }] })
    expect((top?.tree as { children?: unknown[] }).children).toHaveLength(2)
  })
}

test('strip_position 이 바뀌면 5초 안에 순서가 바뀐다 (bottom → top → bottom)', async ($, on) => {
  const files: Record<string, string> = { ...KO }
  const w = setup(on, undefined, files)
  await start($)
  await step($, w)
  await w.clock.advance(1000)
  const order = async () => ((await shown($))?.tree as { children: { type: string; props?: Record<string, unknown> }[] }).children.map(c => (c.props?.['backgroundColor'] ? 'strip' : c.props?.['height'] === 1 ? 'blank' : c.type))
  expect(await order()).toEqual(['Text', 'blank', 'strip'])
  files[CONFIG] = '[general]\nlanguage = "ko"\n[display]\nstrip_position = "top"\n'
  await w.clock.advance(5000)
  expect(await order()).toEqual(['strip', 'Text'])
  files[CONFIG] = '[general]\nlanguage = "ko"\n[display]\nstrip_position = "bottom"\n'
  await w.clock.advance(5000)
  expect(await order()).toEqual(['Text', 'blank', 'strip'])
})

test('bottom 의 빈 줄은 자식 없는 높이 1 Box 하나다 (빈 문자열 Text 가 아니다)', async ($, on) => {
  const w = setup(on)
  await start($)
  await step($, w)
  await w.clock.advance(1000)
  const children = ((await shown($))?.tree as { children: unknown[] }).children
  expect(children).toHaveLength(3)
  expect(children[1]).toEqual(expect.objectContaining({ type: 'Box', props: { height: 1 } }))
  expect((children[1] as { children?: unknown[] }).children ?? []).toEqual([])
})

// ── label shape 태그: 옛 모듈(v0.12, color = 글자색)이 남긴 값은 새 렌더에서 읽지 않는다 ──
test('v0.12 shape 의 label 은 없는 것으로 읽혀 띠를 그리지 않고, 다음 tick 이 새 배경으로 그린다', async ($, on) => {
  const w = setup(on)
  let isStale = true
  on('state.get', (_$, e, next) => {
    if (isStale && e.key === 'label') return { value: { value: { shape: 'v0.12', value: { text: '캐시 59:59 남음', tone: 'normal', color: '#b8c4d4', extra: [] } }, version: 1 } }
    return next(e)
  })
  on('state.set', (_$, e, next) => {
    if (e.key === 'label') isStale = false
    return next(e)
  })
  await start($)
  await step($, w)
  expect((await shown($))?.text).toBeUndefined()
  await w.clock.advance(1000)
  expect(await shown($)).toMatchObject({ text: '캐시 59:59 남음', bg: '#4fae70' })
})

// ── /cn:* 명령: mod 가 Python 스크립트를 직접 실행해 답한다 (next 안 부름 → 입력창에 명령이 다시 들어가지 않음) ──
// 엔진은 인자 없는 명령(`/cn:status`)도 args 를 "" 로 채워 넘긴다
const runCmd = ($: Engine, command: string, args = '') => $.command.run({ command, args })
const OUT = { exitCode: 0, stdout: 'out line\n\n', stderr: '' }

for (const prefix of ['', 'cache-necromancer:'] as const) {
  for (const [name, args, script, scriptArgs] of [
    ['cn:status', undefined, 'cn_status.py', []],
    ['cn:set', undefined, 'cn_set.py', []],
    ['cn:set', '0', 'cn_set.py', ['0']],
    ['cn:set', 'off', 'cn_set.py', ['off']],
    ['cn:set', '3', 'cn_set.py', ['3']],
    ['cn:set', '  3  extra 5 ', 'cn_set.py', ['3']],
  ] as const) {
    test(`/${prefix}${name} ${args ?? ''} → python3 scripts/${script} ${scriptArgs.join(' ')} 출력으로 답하고 next 를 부르지 않는다`, async ($, on) => {
      const w = setup(on)
      w.run = OUT
      const r = await runCmd($, `${prefix}${name}`, args)
      expect(r.text).toBe('out line')
      expect(w.commands).toEqual([])
      expect(w.runs).toHaveLength(1)
      const [py, path, ...rest] = w.runs[0]?.argv ?? []
      expect(py).toBe('python3')
      expect(path).toMatch(new RegExp(`/scripts/${script.replace('.', '\\.')}$`))
      expect(rest).toEqual([...scriptArgs])
      // env 는 host 환경 위에 덧씌우므로 세션 id 만 넘긴다
      expect(w.runs[0]).toMatchObject({ env: { CLAUDE_CODE_SESSION_ID: 'sid-1' }, timeoutMs: 10_000 })
      expect(Object.keys(w.runs[0]?.env ?? {})).toEqual(['CLAUDE_CODE_SESSION_ID'])
    })
  }
}

test('exit≠0 이면 stdout 뒤에 exit 코드와 stderr 끝 10줄을 붙인다', async ($, on) => {
  const w = setup(on)
  const stderr = Array.from({ length: 12 }, (_, i) => `e${i + 1}`).join('\n') + '\n'
  w.run = { exitCode: 1, stdout: 'partial\n', stderr }
  expect((await runCmd($, 'cn:set', '3')).text).toBe(`partial\n\n[exit 1]\n[stderr]\n${['e3', 'e4', 'e5', 'e6', 'e7', 'e8', 'e9', 'e10', 'e11', 'e12'].join('\n')}`)
  w.run = { exitCode: 2, stdout: '', stderr: '' }
  expect((await runCmd($, 'cn:status')).text).toBe('(empty)\n\n[exit 2]')
  expect(w.commands).toEqual([])
})

test('스크립트를 실행하지 못하면(python3 없음 등) next 로 옛 경로에 넘기고 디버그 로그는 1회만', async ($, on) => {
  const w = setup(on)
  w.runError = new Error('spawn python3 ENOENT')
  expect((await runCmd($, 'cn:set', '0')).text).toBe('core')
  expect((await runCmd($, 'cache-necromancer:cn:status')).text).toBe('core')
  expect(w.commands).toEqual([
    { command: 'cn:set', args: '0' },
    { command: 'cache-necromancer:cn:status', args: '' },
  ])
  expect(w.logs).toHaveLength(1)
  expect(w.logs[0]).toMatch(/^cache-necromancer: \/cn:set failed \(.+\), falling back; later failures are not logged$/)
})

test('다른 명령(/compact·/cn:other)은 건드리지 않는다', async ($, on) => {
  const w = setup(on)
  expect((await runCmd($, 'compact')).text).toBe('core')
  expect((await runCmd($, 'cn:other', '1')).text).toBe('core')
  expect(w.runs).toEqual([])
  expect(w.commands.map(c => c.command)).toEqual(['compact', 'cn:other'])
})

// ── 설정 패널 (/cn:config·띠 ⚙ → Pane): 이 세션 버튼은 cn_set.py, 전체 설정 버튼은 cn_config.py --set ──
const ITEMS = [
  {
    id: 'general.auto_wakes',
    label: '자동 깨우기 — 자리비움마다 최대 횟수',
    current: '2',
    options: [
      { value: '0', text: '0 · 끔' },
      { value: '2', text: '2 · 기본' },
      { value: '5', text: '5 · 많이' },
    ],
  },
  { id: 'display.countdown', label: '카운트다운 띠', current: 'true', options: [{ value: 'true', text: '켬' }, { value: 'false', text: '끔' }] },
]
const PANE_PROPS = { title: 'Cache Necromancer 설정', isFocused: true, bodyColumns: 60, placement: 'dock' as const, scroll: { offset: 0, bodyRows: 20 }, view: {} }
const pane = (surface: (typeof SURFACES)[number]) => ({ plugin: PLUGIN, surface, component: 'Pane' as const, requestId: 'cn-config', props: PANE_PROPS })
// 패널 본문의 글자(버튼 제외)와 버튼(key·글자·variant)
async function panel($: Engine, surface: (typeof SURFACES)[number] = 'terminal') {
  const ui = await $.ui.mount(pane(surface))
  const texts = (await ui.findAll({ type: 'Text' })).map(t => t.text)
  const buttons = (await ui.findAll({ type: 'Button' })).map(b => ({ key: b.key, text: b.text, variant: b.props['variant'] }))
  await ui.unmount()
  return { texts, buttons }
}
const argsOf = (w: World) => w.runs.map(r => r.argv.slice(1).map(a => a.replace(/^.*\/scripts\//, '')))

for (const prefix of ['', 'cache-necromancer:'] as const) {
  test(`/${prefix}cn:config 는 패널을 열고 짧은 글자로 답한다 — 설정·상태 줄을 새로 받는다`, async ($, on) => {
    const w = setup(on)
    w.items = ITEMS
    w.run = { exitCode: 0, stdout: '자동 · 깨우기 2회 남음\n', stderr: '' }
    await start($)
    expect((await runCmd($, `${prefix}cn:config`)).text).toBe('설정 패널을 열었습니다')
    expect(w.opens).toEqual([{ id: 'cn-config', title: 'Cache Necromancer 설정', focus: true, closeOnEscape: true }])
    expect(w.commands).toEqual([])
    expect(argsOf(w)).toEqual([['cn_set.py']])
    expect(w.runs[0]).toMatchObject({ env: { CLAUDE_CODE_SESSION_ID: 'sid-1' } })
    // 세션 시작 1회 + 패널 열 때 강제 1회
    expect(w.configRuns).toBe(2)
    for (const surface of SURFACES) {
      const p = await panel($, surface)
      expect(p.texts).toEqual(expect.arrayContaining(['이 세션', '자동 · 깨우기 2회 남음', '전체 설정', ITEMS[0]?.label, ITEMS[1]?.label]))
      expect(p.buttons).toEqual([
        { key: 'session:off', text: '끄기', variant: undefined },
        { key: 'session:auto', text: '자동', variant: undefined },
        { key: 'session:1h', text: '1시간', variant: undefined },
        { key: 'session:2h', text: '2시간', variant: undefined },
        { key: 'session:4h', text: '4시간', variant: undefined },
        { key: 'general.auto_wakes=0', text: '0 · 끔', variant: undefined },
        { key: 'general.auto_wakes=2', text: '2 · 기본', variant: 'primary' },
        { key: 'general.auto_wakes=5', text: '5 · 많이', variant: undefined },
        { key: 'display.countdown=true', text: '켬', variant: 'primary' },
        { key: 'display.countdown=false', text: '끔', variant: undefined },
      ])
    }
  })
}

for (const [name, fail] of [
  ['그려지지 못하면(isPlaced false) 닫고', (w: World) => (w.openResult = { isPlaced: false, reason: 'no-surface' })],
  ['열기가 거부되면', (w: World) => (w.openError = new Error('held by another plugin'))],
] as const) {
  test(`/cn:config — 패널이 ${name} 지금처럼 cn_config.py --hint 출력`, async ($, on) => {
    const w = setup(on)
    fail(w)
    w.run = OUT
    expect((await runCmd($, 'cn:config')).text).toBe('out line')
    expect(argsOf(w)).toEqual([['cn_config.py', '--hint']])
    expect(w.closes).toEqual(w.openResult ? ['cn-config'] : [])
    expect(w.commands).toEqual([])
  })
}

test('옵션 밖 현재값(직접 편집)이면 어떤 버튼도 강조하지 않는다', async ($, on) => {
  const w = setup(on)
  w.items = [{ ...ITEMS[0], current: '7' }]
  await runCmd($, 'cn:config')
  expect((await panel($)).buttons.filter(b => b.variant === 'primary')).toEqual([])
})

test('전체 설정 버튼: --set 성공이면 바로 다시 읽어 반영하고 "저장됨"을 4초 보인다', async ($, on) => {
  const files: Record<string, string> = { ...KO }
  const w = setup(on, undefined, files)
  w.items = ITEMS
  await runCmd($, 'cn:config')
  w.runs = []
  // Python 이 저장한 결과를 흉내: 파일과 items 가 바뀐다
  files[CONFIG] = '[general]\nlanguage = "en"\nauto_wakes = 5\n'
  w.items = [{ ...ITEMS[0], current: '5' }]
  w.run = { exitCode: 0, stdout: 'saved\n', stderr: '' }
  const ui = await $.ui.mount(pane('terminal'))
  await ui.press({ key: 'general.auto_wakes=5' })
  await ui.unmount()
  // 저장 뒤 이 세션 상태 줄도 다시 받는다
  expect(argsOf(w)).toEqual([['cn_config.py', '--set', 'general.auto_wakes=5'], ['cn_set.py']])
  expect(w.configRuns).toBe(2)
  // 언어가 바뀌어 같은 id 로 다시 열어 제목을 바꾼다
  expect(w.opens.at(-1)).toEqual({ id: 'cn-config', title: 'Cache Necromancer settings', closeOnEscape: true })
  const p = await panel($)
  expect(p.texts).toContain('Saved · applied to every open session right away')
  expect(p.buttons.find(b => b.key === 'general.auto_wakes=5')?.variant).toBe('primary')
  await w.clock.advance(3999)
  expect((await panel($)).texts).toContain('Saved · applied to every open session right away')
  await w.clock.advance(1)
  expect((await panel($)).texts).not.toContain('Saved · applied to every open session right away')
})

test('전체 설정 버튼: --set 실패면 stderr 첫 줄을 빨간 줄로 두고 설정은 그대로 (자동 재시도 없음)', async ($, on) => {
  const w = setup(on)
  w.items = ITEMS
  await runCmd($, 'cn:config')
  w.run = { exitCode: 1, stdout: '', stderr: 'refresh_interval_minutes 는 cache_ttl_minutes 보다 작아야 함\nmore\n' }
  const ui = await $.ui.mount(pane('terminal'))
  await ui.press({ key: 'general.auto_wakes=0' })
  const line = await ui.find({ type: 'Text', text: 'refresh_interval_minutes 는 cache_ttl_minutes 보다 작아야 함' })
  expect(line?.props['color']).toBe('error')
  await ui.unmount()
  expect(w.configRuns).toBe(1)
  await w.clock.advance(5000)
  expect((await panel($)).texts).toContain('refresh_interval_minutes 는 cache_ttl_minutes 보다 작아야 함')
  expect(argsOf(w).filter(a => a[1] === '--set')).toHaveLength(1)
})

for (const [arg, label] of [['off', '끄기'], ['auto', '자동'], ['1h', '1시간'], ['2h', '2시간'], ['4h', '4시간']] as const) {
  test(`이 세션 [${label}] → cn_set.py ${arg} 뒤 상태 줄을 다시 받는다`, async ($, on) => {
    const w = setup(on)
    await runCmd($, 'cn:config')
    w.runs = []
    w.run = { exitCode: 0, stdout: `after ${arg}\n`, stderr: '' }
    const ui = await $.ui.mount(pane('terminal'))
    await ui.press({ key: `session:${arg}` })
    await ui.unmount()
    expect(argsOf(w)).toEqual([['cn_set.py', arg], ['cn_set.py']])
    expect(w.runs.every(r => r.env?.['CLAUDE_CODE_SESSION_ID'] === 'sid-1')).toBe(true)
    expect((await panel($)).texts).toContain(`after ${arg}`)
  })
}

test('이 세션 버튼을 누르면 5초를 기다리지 않고 다음 tick 에 marker 를 다시 읽어 띠에 반영한다', async ($, on) => {
  const files: Record<string, string> = { ...KO, [MARKER]: '{"wake_count": 0}' }
  const w = setup(on, undefined, files)
  await start($)
  await step($, w)
  await w.clock.advance(1000)
  expect((await shown($))?.text).toBe(`캐시 59:59 남음 · 깨우기 2회 남음 (${until(2)}까지)`)
  files[MARKER] = '{"set_budget_remaining": 6, "set_budget_total": 6}'
  w.run = { exitCode: 0, stdout: 'charged\n', stderr: '' }
  const ui = await $.ui.mount(pane('terminal'))
  await ui.press({ key: 'session:4h' })
  await ui.unmount()
  await w.clock.advance(1000)
  expect((await shown($))?.text).toBe(`캐시 59:58 남음 · 깨우기 6회 남음 (${until(6)}까지)`)
})

test('이 세션 버튼이 실패하면(exit≠0) stderr 첫 줄을 빨간 줄로', async ($, on) => {
  const w = setup(on)
  w.run = { exitCode: 1, stdout: '', stderr: 'usage: /cn:set ...\n' }
  const ui = await $.ui.mount(pane('terminal'))
  await ui.press({ key: 'session:off' })
  // 상태 줄도 같은 목 결과(실패)를 받으니 같은 글자 중 알림 줄이 빨강인지 본다
  const lines = await ui.findAll({ type: 'Text', text: 'usage: /cn:set ...' })
  expect(lines.map(t => t.props['color'])).toContain('error')
  await ui.unmount()
})

test('띠 오른쪽 ⚙ 버튼을 누르면 같은 패널을 연다', async ($, on) => {
  const w = setup(on)
  await start($)
  await step($, w)
  await w.clock.advance(1000)
  for (const surface of SURFACES) {
    const ui = await $.ui.mount(band(surface))
    expect((await ui.find({ key: 'cn-gear' }))?.text).toBe('⚙')
    await ui.press({ key: 'cn-gear' })
    await ui.unmount()
  }
  expect(w.opens.map(o => o.id)).toEqual(['cn-config', 'cn-config'])
})

test('이 세션 버튼이 성공하면 cn_set 출력 첫 줄을 초록 알림 줄로 4초 보인다', async ($, on) => {
  const w = setup(on)
  w.run = { exitCode: 0, stdout: '2회 충전 — 캐시 최대 19:56까지\n상태 줄\n', stderr: '' }
  const ui = await $.ui.mount(pane('terminal'))
  await ui.press({ key: 'session:2h' })
  // 상태 줄도 같은 목 출력을 받으니 같은 글자를 가진 줄 중 알림 줄이 초록인지 본다
  const lines = await ui.findAll({ type: 'Text', text: '2회 충전 — 캐시 최대 19:56까지' })
  expect(lines.map(t => t.props['color'])).toContain('success')
  await ui.unmount()
  await w.clock.advance(3999)
  expect((await panel($)).texts).toContain('2회 충전 — 캐시 최대 19:56까지')
  await w.clock.advance(1)
  expect((await panel($)).texts).not.toContain('2회 충전 — 캐시 최대 19:56까지')
})

test('이 세션 버튼을 다시 누르면 알림 줄이 새 결과로 바뀌고, 앞 알림의 타이머가 새 알림을 지우지 않는다', async ($, on) => {
  const w = setup(on)
  w.run = { exitCode: 0, stdout: '이미 19:00까지 살아 있어요\n', stderr: '' }
  const ui = await $.ui.mount(pane('terminal'))
  await ui.press({ key: 'session:1h' })
  await w.clock.advance(2000)
  w.run = { exitCode: 0, stdout: '살아 있는 캐시 없음\n', stderr: '' }
  await ui.press({ key: 'session:4h' })
  await ui.unmount()
  await w.clock.advance(2000)
  const texts = (await panel($)).texts
  expect(texts).toContain('살아 있는 캐시 없음')
  expect(texts).not.toContain('이미 19:00까지 살아 있어요')
})

// ── 리뷰 r1 반영: 깨우기 자격 서명 재판정·알림 타이머·⚙ 실패 안내·저장과 5초 읽기 겹침 ──
test('깨우기 창 안에서 판정이 끝난 뒤 끔을 풀면([자동]·/cn:set auto) 1회 더 판정한다', async ($, on) => {
  const files: Record<string, string> = { [CONFIG]: AUTO, [MARKER]: '{"wake_off": true}' }
  const w = setup(on, undefined, files)
  w.run = { exitCode: 0, stderr: '' } // Python 은 끔이라 깨우지 않고 끝난다
  await start($)
  await step($, w)
  await w.clock.advance(50 * MIN)
  await wait(20)
  expect(w.runs).toHaveLength(1)
  // auto: wake_off=false, 충전 0 → 남은 깨우기 2, 서명이 바뀐다
  files[MARKER] = '{}'
  await w.clock.advance(5000)
  await wait(20)
  expect(w.runs).toHaveLength(2)
  await w.clock.advance(MIN)
  await wait(20)
  expect(w.runs).toHaveLength(2)
})

test('깨우기 창 안에서 판정이 끝난 뒤 auto_wakes 를 0 → 2 로 올리면 1회 더 판정한다', async ($, on) => {
  const files: Record<string, string> = { [CONFIG]: `${AUTO}auto_wakes = 0\n`, [MARKER]: '{}' }
  const w = setup(on, undefined, files)
  w.run = { exitCode: 0, stderr: '' }
  await start($)
  await step($, w)
  await w.clock.advance(50 * MIN)
  await wait(20)
  expect(w.runs).toHaveLength(1)
  files[CONFIG] = `${AUTO}auto_wakes = 2\n`
  await w.clock.advance(5000)
  await wait(20)
  expect(w.runs).toHaveLength(2)
  await w.clock.advance(MIN)
  await wait(20)
  expect(w.runs).toHaveLength(2)
})

test('남은 깨우기가 있어도 자격 서명이 그대로면 다시 판정하지 않는다', async ($, on) => {
  const w = setup(on, undefined, { [CONFIG]: AUTO, [MARKER]: '{}' })
  w.run = { exitCode: 0, stderr: '' }
  await start($)
  await step($, w)
  await w.clock.advance(50 * MIN)
  await wait(20)
  await w.clock.advance(5 * MIN)
  await wait(20)
  expect(w.runs).toHaveLength(1)
})

test('같은 글자 알림이 연달아 떠도 앞 타이머가 새 알림을 일찍 지우지 않는다', async ($, on) => {
  const w = setup(on)
  w.items = ITEMS
  await runCmd($, 'cn:config')
  w.run = { exitCode: 0, stdout: 'saved\n', stderr: '' }
  const SAVED_KO = '저장됨 · 열린 세션 모두에 바로 반영'
  const ui = await $.ui.mount(pane('terminal'))
  await ui.press({ key: 'general.auto_wakes=5' })
  await w.clock.advance(2000)
  await ui.press({ key: 'general.auto_wakes=0' })
  await ui.unmount()
  await w.clock.advance(2000)
  expect((await panel($)).texts).toContain(SAVED_KO)
  await w.clock.advance(2000)
  expect((await panel($)).texts).not.toContain(SAVED_KO)
})

test('띠 ⚙ 로 패널을 못 띄우면 /cn:config 안내 토스트 1줄', async ($, on) => {
  const w = setup(on)
  w.openResult = { isPlaced: false, reason: 'no-surface' }
  await start($)
  await step($, w)
  await w.clock.advance(1000)
  const ui = await $.ui.mount(band('terminal'))
  await ui.press({ key: 'cn-gear' })
  await ui.unmount()
  expect(w.toasts).toEqual(['설정 패널을 띄울 수 없음 — /cn:config 를 입력해 보세요'])
})

test('저장 순간 5초 주기 읽기가 겹쳐도 저장 전 텍스트의 결과가 저장 후 결과를 덮지 않는다', async ($, on) => {
  const files: Record<string, string> = { ...KO }
  const w = setup(on, undefined, files)
  w.items = ITEMS
  await start($)
  await w.clock.advance(1000) // 첫 tick 확인 (그대로)
  await runCmd($, 'cn:config')
  expect(w.configRuns).toBe(2)
  // 저장 전에 바뀐 텍스트(ko, auto_wakes 3)로 5초 읽기가 시작돼 붙잡힌다
  let release = () => {}
  w.configGate = new Promise(resolve => (release = resolve))
  files[CONFIG] = '[general]\nlanguage = "ko"\nauto_wakes = 3\n'
  await w.clock.advance(5000)
  expect(w.configRuns).toBe(3)
  // 그 사이 패널에서 저장 → Python 이 파일을 en 으로 쓴다
  files[CONFIG] = '[general]\nlanguage = "en"\n'
  w.run = { exitCode: 0, stdout: 'saved\n', stderr: '' }
  const ui = await $.ui.mount(pane('terminal'))
  const pressing = ui.press({ key: 'general.auto_wakes=5' })
  await wait(20)
  // 강제 읽기는 붙잡힌 읽기 뒤에 줄 선다
  expect(w.configRuns).toBe(3)
  release()
  await pressing
  await ui.unmount()
  expect(w.configRuns).toBe(4)
  const texts = (await panel($)).texts
  expect(texts).toContain('Settings')
  expect(texts).toContain('Saved · applied to every open session right away')
})

test('이 세션 버튼 실패에 stderr 가 비면 stdout 첫 줄(marker 저장 실패 안내)을, 둘 다 비면 "실패"를 빨간 줄·상태 줄에', async ($, on) => {
  const w = setup(on)
  await start($)
  w.run = { exitCode: 1, stdout: '⚠️ marker 저장 실패 — 다시 시도해 주세요\n충전 안 됨\n', stderr: '' }
  let ui = await $.ui.mount(pane('terminal'))
  await ui.press({ key: 'session:1h' })
  const lines = await ui.findAll({ type: 'Text', text: '⚠️ marker 저장 실패 — 다시 시도해 주세요' })
  await ui.unmount()
  // 알림 줄(빨강) + 같은 규칙의 상태 줄
  expect(lines.map(t => t.props['color'])).toEqual(expect.arrayContaining(['error', undefined]))
  w.run = { exitCode: 1, stdout: '', stderr: '' }
  ui = await $.ui.mount(pane('terminal'))
  await ui.press({ key: 'session:off' })
  expect((await ui.findAll({ type: 'Text', text: '실패' })).map(t => t.props['color'])).toEqual(expect.arrayContaining(['error', undefined]))
  await ui.unmount()
})

test('실패 사유를 고를 때 stderr 의 설정 경고([cn:warn]) 줄은 건너뛴다 — 경고만 있으면 stdout 안내를 보인다', async ($, on) => {
  const w = setup(on)
  await start($)
  w.run = { exitCode: 1, stdout: '⚠️ marker 저장 실패 — 다시 시도해 주세요\n', stderr: '[cn:warn] auto_wakes = 11 은 0~10 이 아니라 기본값 2 를 씀\n' }
  const ui = await $.ui.mount(pane('terminal'))
  await ui.press({ key: 'session:2h' })
  const lines = await ui.findAll({ type: 'Text', text: '⚠️ marker 저장 실패 — 다시 시도해 주세요' })
  expect(lines.map(t => t.props['color'])).toContain('error')
  expect(await ui.findAll({ type: 'Text', text: /\[cn:warn\]/ })).toEqual([])
  await ui.unmount()
})
