import { describe, expect, test } from 'bun:test'

import { engine, handlers, startSession, typedTurn } from './mod-harness.ts'

const row = (props: Record<string, unknown>) => ({ props: { id: 'a1', label: 'Reading the parser', model: 'claude-haiku-5-5', isHidden: false, ...props } })

async function drawRow(props: Record<string, unknown>) {
  const { $ } = engine({ model: 'opus', contextTokens: 5_000 }, { model: 'haiku' })
  await startSession($)
  return handlers.get('ui.render:AgentRow')!($, row(props), async (e: any) => e)
}

describe('model tag on subagent rows', () => {
  test('puts the model and effort in front of the progress summary', async () => {
    // Act
    const drawn = await drawRow({ effort: 'low' })
    // Assert
    expect(drawn.props.label).toBe('[haiku · low] Reading the parser')
  })

  test('replaces the tag the spawn description already carries', async () => {
    // Act
    const drawn = await drawRow({ label: '[haiku · low] Review code', effort: 'low' })
    // Assert
    expect(drawn.props.label).toBe('[haiku · low] Review code')
  })

  test('shows a numeric effort as written', async () => {
    // Act
    const drawn = await drawRow({ effort: 8000 })
    // Assert
    expect(drawn.props.label).toBe('[haiku · 8000] Reading the parser')
  })

  test('takes the effort from the last request when the row has none', async () => {
    // Act
    const drawn = await drawRow({ lastRequest: { effort: 'medium' } })
    // Assert
    expect(drawn.props.label).toBe('[haiku · medium] Reading the parser')
  })

  test('shows the model alone when no effort is known', async () => {
    // Act
    const drawn = await drawRow({})
    // Assert
    expect(drawn.props.label).toBe('[haiku] Reading the parser')
  })

  test('uses the effort the relay picked when the row has none', async () => {
    // Arrange
    const { $ } = engine({ model: 'opus', contextTokens: 5_000 }, { model: 'haiku', effort: 'high', placement: 'subagent', agent: 'Explore' }, {
      agent: { spawn: async () => ({ agentId: 'a9', model: 'claude-haiku' }) },
    })
    await startSession($)
    await typedTurn($, 'find every caller of parse', 't9')
    // Act
    const drawn = await handlers.get('ui.render:AgentRow')!($, row({ id: 'a9' }), async (e: any) => e)
    // Assert
    expect(drawn.props.label).toBe('[haiku · high] Reading the parser')
  })

  test('keeps an unknown model id whole', async () => {
    // Act
    const drawn = await drawRow({ model: 'gpt-x', effort: 'high' })
    // Assert
    expect(drawn.props.label).toBe('[gpt-x · high] Reading the parser')
  })

  test('keeps only the first line of a multi-line summary', async () => {
    // Act
    const drawn = await drawRow({ label: 'Reading the parser\nand its tests' })
    // Assert
    expect(drawn.props.label).toBe('[haiku] Reading the parser')
  })

  test('leaves a row with no model unchanged', async () => {
    // Act
    const drawn = await drawRow({ model: undefined })
    // Assert
    expect(drawn.props.label).toBe('Reading the parser')
  })

  test('leaves a row the person draws with body unchanged', async () => {
    // Act
    const drawn = await drawRow({ body: 'custom row' })
    // Assert
    expect(drawn.props.label).toBe('Reading the parser')
  })
})
