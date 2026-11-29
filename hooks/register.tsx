import type { EngineInterface, Register } from 'claude-code'

import { AGENTS, siblingFlags } from '../src/agents.mjs'
import { handoffAdvice } from '../src/handoff.mjs'
import { gitOriginArgv, isEnabled, isSelfRouted, resolveConfig } from '../src/defaults.mjs'
import { parseEnv } from '../src/envfile.mjs'
import { createProviders } from '../src/providers.mjs'
import { isChange, sendNotification, transcriptPath } from '../src/notify.mjs'
import { classify, excerptOf } from '../src/classify.mjs'
import { claudeLine, parseTranscript } from '../src/transcripts.mjs'
import { appliedNotice, bandLabel, decisionLabel } from '../src/nudge.mjs'
import { configFile, jevEnvFile, legacyConfigFile, modLogFile, relayerEnvFile, stateDir } from '../src/paths.mjs'
import { allowsInlineSwitch } from '../src/switching.mjs'
import { isDowngrade, sameModel, tierOf } from '../src/tiers.mjs'
import { dependsOnConversation } from '../src/heuristics.mjs'
import { isCorrection } from '../src/regret.mjs'
import { taskLabel } from '../src/task-label.mjs'
import { memoryBreaker } from '../src/breaker.mjs'
import { createBufferedLog } from '../src/buffered-log.mjs'
import { DEADLINE_MS, MISSED, composeBrief, repoState, MISSING_CONTEXT, MISSING_CONTEXT_MAX_CHARS, fetchLike, isEngineEffort, isUnavailable, modelLabel, withinDeadline } from './support.ts'
import type { Decision, EngineEffort, Vars } from './support.ts'

const SIBLING_QUIET_PROMPTS = 10

const breaker = memoryBreaker()

const state = {
  config: resolveConfig(),
  env: {} as Vars,
  jevEnv: {} as Vars,
  baseline: null as string | null,
  isManual: false,
  latest: null as Decision | null,
  pending: new Map<string, Promise<Decision | null>>(),
  byText: new Map<string, Promise<Decision | null>>(),
  spawned: new Set<string>(),
  agentEffort: new Map<string, EngineEffort>(),
  handedOff: false,
  handoffTokens: null as number | null,
  typedPrompts: 0,
  lastStopAt: 0,
  lastWasDowngrade: false,
  siblingQuietUntil: 0,
  home: '',
  missed: new WeakSet<object>(),
  logs: new Map<string, (entry: Record<string, unknown>) => Promise<void>>(),
}

async function load($: EngineInterface) {
  const home = (await $.env.get('HOME')) ?? ''
  state.home = home
  const read = async (path: string) => resolveConfig(JSON.parse(await $.fs.read(path)))
  state.config = await read(configFile(home)).catch(() => read(legacyConfigFile(home))).catch(() => resolveConfig())
  try {
    state.jevEnv = parseEnv(await $.fs.read(jevEnvFile(home))) as Vars
  } catch {
    state.jevEnv = {}
  }
  const fileEnv = await $.fs.read(relayerEnvFile(home)).then(parseEnv).catch(() => ({}))
  const real = {
    JEV_RELAYER: await $.env.get('JEV_RELAYER'),
    JEV_RELAY: await $.env.get('JEV_RELAY'),
    ANTHROPIC_CUSTOM_MODEL_OPTION_NAME: await $.env.get('ANTHROPIC_CUSTOM_MODEL_OPTION_NAME'),
    OPENROUTER_API_KEY: await $.env.get('OPENROUTER_API_KEY'),
    TYPESAFE_API_KEY: await $.env.get('TYPESAFE_API_KEY'),
    JEV_API_KEY: await $.env.get('JEV_API_KEY'),
  }
  state.env = Object.fromEntries(Object.entries({ ...fileEnv, ...real }).filter(([, value]) => value))
}

async function remoteOf($: EngineInterface, cwd: string) {
  try {
    const result = await $.process.run(gitOriginArgv(cwd), { timeoutMs: 2000 })
    return result.stdout.trim()
  } catch {
    return ''
  }
}

const TYPED_ORIGINS = ['composer', 'bridge', 'sdk']
const RESULT_PREFIX = 'jev-relayer: the subagent finished.'
const isOn = () => isEnabled(state.config, 'claude', state.env)

const logFailure = ($: EngineInterface, where: string) => (err: unknown) => {
  void record($, { event: 'crash', hook: `mod ${where}`, error: String((err as Error)?.message ?? err) })
  return null
}

async function publish($: EngineInterface, status: Record<string, unknown>) {
  try {
    const tmp = ((await $.env.get('TMPDIR')) ?? '/tmp').replace(/\/+$/, '')
    const id = (await $.session.id()).replace(/[^\w-]/g, '')
    await $.fs.write(`${tmp}/jev-claude/${id}.json`, JSON.stringify(status))
  } catch {
    // The status line is cosmetic and must never interfere with a turn.
  }
}

async function record($: EngineInterface, entry: Record<string, unknown>) {
  try {
    const session = (await $.session.id()).replace(/[^\w-]/g, '')
    if (!state.logs.has(session)) {
      const path = modLogFile(stateDir(state.home), session)
      const existing = await $.fs.read(path).catch(() => '')
      state.logs.set(session, createBufferedLog((text: string) => $.fs.write(path, text), typeof existing === 'string' ? existing : ''))
    }
    await state.logs.get(session)!({ agent: 'claude', session, ...entry })
  } catch {
    // Metrics are best effort and must never interfere with a turn.
  }
}

async function transcriptFile($: EngineInterface) {
  const configDir = (await $.env.get('CLAUDE_CONFIG_DIR')) || `${state.home}/.claude`
  return transcriptPath({ configDir, cwd: await $.session.cwd(), id: await $.session.id() })
}

async function notify($: EngineInterface, message: string) {
  const path = await transcriptFile($)
  await sendNotification({
    message,
    readTranscript: () => $.fs.read(path),
    run: (argv: string[]) => $.process.run(argv, { timeoutMs: 3000 }),
  })
}

async function decide($: EngineInterface, prompt: string, trigger: string, isFirstPrompt = false): Promise<Decision | null> {
  const providers = createProviders(state.config, {
    env: state.env,
    fetch: fetchLike($),
    run: (argv: string[], { timeoutMs }: { timeoutMs: number }) => $.process.run(argv, { timeoutMs }),
    readJevEnv: () => state.jevEnv,
  })
  const cwd = await $.session.cwd()
  const remote = await remoteOf($, cwd)
  const transcript = await $.fs.read(await transcriptFile($)).catch(() => '')
  const signals = {
    text: excerptOf(parseTranscript(String(transcript), claudeLine).turns, prompt, state.config.excerptTurns),
    prompt,
    agent: 'claude',
    contextTokens: (await $.session.usage()).context.tokens ?? 0,
    currentModel: await $.session.model().catch(() => null),
    idleMs: 0,
    cwd,
    isFirstPrompt,
  }
  const { verdict, heuristic, fields } = await classify(signals, state.config, { providers, remoteOf: () => remote, breaker })
  void record($, {
    event: 'decision',
    trigger,
    contextTokens: signals.contextTokens,
    promptChars: prompt.length,
    ...fields,
  })
  if (heuristic || (!verdict.model && !verdict.effort)) return null
  const changed = isChange(state.latest, verdict)
  state.latest = verdict
  if (state.config.macNotifications && changed) void notify($, decisionLabel(verdict))
  return { ...verdict, provider: fields.provider, context: signals.text }
}

async function spawnSibling($: EngineInterface, request: string, model: string, toolset: string | null, title?: string, context?: string) {
  const cwd = await $.session.cwd()
  const prompt = composeBrief(request, context, await repoState($, cwd), 'a background session that may read and edit files', await transcriptFile($))
  const flags = siblingFlags('claude', toolset, state.config, state.home)
  try {
    const ran = await $.process.run([...AGENTS.claude.siblingArgv(model, flags), prompt], { cwd, timeoutMs: 30_000 })
    return ran.exitCode === 0
  } catch (err) {
    if (!isUnavailable(err)) return false
  }
  try {
    const started = await $.agent.spawn({ prompt, model, subagentType: 'general-purpose', name: 'jev-sibling', description: modelLabel(model, title ?? taskLabel(request)), cwd })
    if ('agentId' in started && started.agentId) state.spawned.add(started.agentId)
    return 'agentId' in started
  } catch {
    return false
  }
}

async function act($: EngineInterface, prompt: string, decision: Decision, attachments: readonly unknown[] = []): Promise<string | null> {
  const model = decision.model ?? 'sonnet'
  if (decision.placement === 'subagent') {
    if (dependsOnConversation(prompt, attachments) || !(decision.agent === 'Explore' || decision.agent === 'Plan')) {
      void record($, { event: 'action', placement: 'subagent', outcome: 'kept-inline', model })
      return null
    }
    const brief = composeBrief(prompt, decision.context, await repoState($, await $.session.cwd()), 'a read-only subagent', await transcriptFile($))
    const effort = isEngineEffort(decision.effort) ? decision.effort : null
    const tag = [model, effort].filter(Boolean).join(' · ')
    const started = await $.agent.spawn({ prompt: brief, model, subagentType: decision.agent ?? 'general-purpose', description: modelLabel(tag, decision.title ?? taskLabel(prompt)) }).catch(() => null)
    if (started && 'agentId' in started && started.agentId) {
      state.spawned.add(started.agentId)
      if (effort) state.agentEffort.set(started.agentId, effort)
      state.handedOff = true
      void record($, { event: 'action', placement: 'subagent', outcome: 'spawned', model })
      return `jev-relayer: reply with exactly "jev-relayer: started a subagent (${started.model}) for this request." and stop; its result arrives when it finishes.`
    }
    void record($, { event: 'action', placement: 'subagent', outcome: 'delegated-to-model', model })
    return `jev-relayer: delegate this request to a subagent (model ${model}) with the Agent tool, using ${decision.agent ?? 'Explore for read-only searches'}. Do not do the work in this conversation.`
  }
  if (decision.placement !== 'sibling') return null
  if (state.typedPrompts <= state.siblingQuietUntil) {
    void record($, { event: 'action', placement: 'sibling', outcome: 'quiet-after-decline', model })
    return null
  }
  const answer = await $.ui.ask(`Run this in a background session (${model})?`, { options: ['Keep here', 'Run in background'], header: 'jev-relayer' })
  if (answer !== 'Run in background') {
    state.siblingQuietUntil = state.typedPrompts + SIBLING_QUIET_PROMPTS
    void record($, { event: 'action', placement: 'sibling', outcome: 'declined', model })
    return null
  }
  if (!(await spawnSibling($, prompt, model, decision.toolset, decision.title, decision.context))) {
    void record($, { event: 'action', placement: 'sibling', outcome: 'spawn-failed', model })
    return null
  }
  state.handedOff = true
  void record($, { event: 'action', placement: 'sibling', outcome: 'accepted', model })
  return `jev-relayer: the user's request was handed to a background session (${model}). Reply with one short sentence saying so and stop; do not do the work here.`
}

async function resumeAtBaseline($: EngineInterface) {
  if (!state.isManual || (await $.session.model().catch(() => null)) !== state.baseline) return
  state.isManual = false
  void record($, { event: 'resume' })
  await publish($, {})
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await load($)
    state.typedPrompts = 0
    state.isManual = false
    state.lastStopAt = 0
    state.lastWasDowngrade = false
    state.siblingQuietUntil = 0
    state.handedOff = false
    state.handoffTokens = null
    state.baseline = await $.session.model()
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    const result = await next(e)
    if (!e.agentId) await resumeAtBaseline($)
    if (e.agentId || state.isManual || !isOn() || e.text.trim() === '' || e.text.includes(RESULT_PREFIX)) return result

    const sessionModel = await $.session.model()
    if (sessionModel !== state.baseline) {
      state.isManual = true
      void record($, { event: 'manual', where: 'turn.start', baseline: state.baseline, model: sessionModel })
      await publish($, { manual: true })
      return result
    }
    state.pending.set(e.turnId, state.byText.get(e.text) ?? decide($, e.text, 'turn').catch(logFailure($, 'turn')))
    state.byText.delete(e.text)
    return result
  })

  on('prompt.submit', async ($, e, next) => {
    await resumeAtBaseline($)
    if (!TYPED_ORIGINS.includes(e.origin.kind) || e.command || state.isManual || !isOn() || e.text.trim() === '' || e.text.includes(RESULT_PREFIX)) return next(e)

    state.handedOff = false
    const isFirstPrompt = state.typedPrompts++ === 0
    if (state.lastWasDowngrade && isCorrection(e.text)) void record($, { event: 'regret' })
    state.lastWasDowngrade = false
    const pending = decide($, e.text, 'submit', isFirstPrompt).catch(logFailure($, 'submit'))
    state.byText.set(e.text, pending)
    const decision = await withinDeadline($, pending)
    if (decision === MISSED) {
      state.missed.add(pending)
      void record($, { event: 'deadline-miss', where: 'submit', deadlineMs: DEADLINE_MS })
    }
    const directive = decision && decision !== MISSED ? await act($, e.text, decision, e.attachments).catch(logFailure($, 'act')) : null
    const handoff = handoffAdvice({ contextTokens: (await $.session.usage().catch(() => null))?.context.tokens ?? 0, lastTokens: state.handoffTokens, config: state.config })
    if (handoff) {
      state.handoffTokens = handoff.tokens
      void record($, { event: 'handoff', contextTokens: handoff.tokens })
      $.ui.log(handoff.notice)
    }
    const added = [directive, handoff?.context].filter((line): line is string => Boolean(line))
    return next(added.length ? { ...e, context: [...(e.context ?? []), ...added] } : e)
  })

  on('turn.step', async function* ($, e, next) {
    if (e.agentId !== undefined) {
      const effort = state.agentEffort.get(e.agentId)
      return yield* next(effort && e.effort !== undefined ? { ...e, effort } : e)
    }
    if (state.isManual) return yield* next(e)
    if (!isOn()) {
      if (e.index === 0) void publish($, {})
      return yield* next(e)
    }

    const pending = state.pending.get(e.turnId)
    const raced = await withinDeadline($, pending)
    if (raced === MISSED && pending && !state.missed.has(pending) && e.index === 0) {
      state.missed.add(pending)
      void record($, { event: 'deadline-miss', where: 'step', deadlineMs: DEADLINE_MS })
    }
    const decision = raced === MISSED ? undefined : raced
    const current = await $.session.model().catch(() => null)
    if (current === null) return yield* next(e)
    if (current !== state.baseline) {
      state.isManual = true
      void record($, { event: 'manual', where: 'turn.step', baseline: state.baseline, model: current })
      return yield* next(e)
    }
    const picked = decision?.placement === 'inline' ? decision.model : null
    const wantsSwitch = picked !== null && !sameModel(picked, current)
    const contextTokens = wantsSwitch ? ((await $.session.usage().catch(() => null))?.context.tokens ?? 0) : 0
    const idleMs = state.lastStopAt ? Date.now() - state.lastStopAt : 0
    const allowed = wantsSwitch && (decision?.explicit === true || allowsInlineSwitch({ current, picked, contextTokens, idleMs }, state.config.gate))
    const model = allowed ? picked : null
    const downgrade = Boolean(model) && isDowngrade(current, model)
    const wanted = decision?.placement === 'inline' ? decision.effort : null
    const effort = isEngineEffort(wanted) && e.effort !== undefined ? wanted : null
    if (e.index === 0 && state.config.statusNotice && decision && (picked || effort)) {
      const text = appliedNotice({ current, picked, effort, switched: Boolean(model), blocked: wantsSwitch && !allowed, contextTokens, confidence: decision.confidence, provider: decision.provider })
      $.ui.log(text)
    }
    const stream = next(model || effort ? { ...e, ...(model && { model }), ...(effort && { effort }) } : e)
    for await (const chunk of stream) {
      if (e.index === 0 && chunk.kind === 'stop') {
        const served = chunk.usage?.model
        void record($, {
          event: 'applied',
          placement: decision?.placement ?? null,
          picked,
          effortWanted: wanted,
          effortApplied: effort,
          sessionModel: current,
          switched: Boolean(model),
          served: served ?? null,
          servedMatches: picked && served ? sameModel(picked, served) : null,
          inputTokens: chunk.usage?.input_tokens ?? null,
          cacheReadTokens: chunk.usage?.cache_read_input_tokens ?? null,
          cacheCreationTokens: chunk.usage?.cache_creation_input_tokens ?? 0,
          downgrade,
          downgradeBlocked: wantsSwitch && !allowed,
          outputTokens: chunk.usage?.output_tokens ?? null,
        })
        state.lastStopAt = Date.now()
        state.lastWasDowngrade = downgrade
        if (chunk.stopReason === 'end_turn') state.handedOff = false
        if (picked && served) void publish($, { tier: tierOf(served) ?? served.toLowerCase(), model: served, effort })
      }
      yield chunk
    }
    return await stream.result
  })

  on('turn.complete', async ($, e, next) => {
    state.pending.delete(e.turnId)
    if (!e.agentId) state.handedOff = false
    if (e.agentId) state.agentEffort.delete(e.agentId)
    const finishedSpawn = Boolean(e.agentId) && state.spawned.delete(e.agentId!)
    if (finishedSpawn) state.handedOff = false
    if (finishedSpawn && e.answer) {
      if (e.answer.length <= MISSING_CONTEXT_MAX_CHARS && MISSING_CONTEXT.test(e.answer)) {
        void record($, { event: 'action', placement: 'subagent', outcome: 'result-skipped' })
        return next(e)
      }
      void $.prompt.submit({ text: `${RESULT_PREFIX} Its result:\n\n${e.answer}\n\nTell the user what it found.` })
    }
    return next(e)
  })

  on('agent.spawn', async ($, e, next) => {
    if (state.handedOff && !e.parentAgentId) {
      void record($, { event: 'action', placement: 'subagent', outcome: 'duplicate-denied', subagentType: e.subagentType ?? null })
      return { deny: 'jev-relayer already started a subagent for this request and it is running now. Its result arrives when it finishes.' }
    }
    const labeled = (spawn: typeof e, model?: string | null, effort?: string | null) => {
      const tag = [model, effort].filter(Boolean).join(' · ')
      return tag ? { ...spawn, description: modelLabel(tag, spawn.description) } : spawn
    }
    if (e.fork || e.model || !isOn() || isSelfRouted(state.env)) return next(labeled(e, e.model))
    const raced = await withinDeadline($, decide($, e.prompt, 'spawn').catch(logFailure($, 'spawn')))
    const decision = raced === MISSED ? null : raced
    if (raced === MISSED) void record($, { event: 'deadline-miss', where: 'spawn', deadlineMs: DEADLINE_MS })
    void record($, { event: 'spawn-model', picked: decision?.model ?? null, effort: decision?.effort ?? null })
    const model = decision?.model ?? null
    const effort = decision && isEngineEffort(decision.effort) ? decision.effort : null
    const started = await next(labeled(model ? { ...e, model } : e, model ?? e.model, effort))
    if (effort && started && 'agentId' in started && started.agentId) state.agentEffort.set(started.agentId, effort)
    return started
  })

  on('tool.call', async ($, e, next) => {
    if (!state.handedOff || e.agentId || e.tool === 'Agent') return next(e)
    void record($, { event: 'action', placement: 'subagent', outcome: 'tool-denied', tool: e.tool })
    return { deny: 'jev-relayer handed this request to a subagent, which is running it now. Tools are blocked in this session until its reply ends; the result arrives when the subagent finishes.' }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const verdict = state.latest
    if (!state.config.band.enabled || !verdict) return next(e)

    const { Box, Button, Text } = $.ui.resolve(e)
    const target = verdict.model
    const isSwitch = target !== null && !sameModel(target, await $.session.model())

    return (
      <Box>
        <Text dimColor>{bandLabel(verdict)} </Text>
        {isSwitch && <Button key="model" label={`🟢 Switch to ${target}`} onPress={() => $.command.run({ command: 'model', args: target })} />}
      </Box>
    )
  })
}
