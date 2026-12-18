import test from 'node:test'
import assert from 'node:assert/strict'

import {
  analyzePrefixChange,
  canonicalJson,
  changedSpan,
  createPromptSnapshot,
  excerpt,
  extractText,
  projectToolUpdates,
} from '../lib/prefix-guard.js'

let nextId = 1

function systemMessage(sections) {
  const list = Array.isArray(sections) ? sections : [{ name: 'base', text: String(sections), order: 0 }]
  return {
    id: `message-${nextId++}`,
    role: 'system',
    source: {
      kind: 'system-prompt',
      sections: list.map((section, contentIndex) => ({
        name: section.name,
        order: section.order ?? 0,
        state: 'active',
        contentIndex,
      })),
    },
    content: list.map(section => ({ type: 'text', text: section.text })),
  }
}

function userMessage(text, source = { kind: 'user' }) {
  return {
    id: `message-${nextId++}`,
    role: 'user',
    source,
    content: [{ type: 'text', text }],
  }
}

function assistantMessage(text, replayState) {
  return {
    id: `message-${nextId++}`,
    role: 'assistant',
    source: {
      kind: 'model',
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      ...(replayState === undefined ? {} : { replayState }),
    },
    content: [{ type: 'text', text }],
  }
}

function toolMessage(text, callId = 'call-1') {
  return {
    id: `message-${nextId++}`,
    role: 'tool',
    source: { kind: 'tool', callId },
    toolCallId: callId,
    content: [{ type: 'text', text }],
  }
}

function developerMessage(id, additions) {
  return {
    id,
    role: 'developer',
    source: { kind: 'tool-registry' },
    content: additions.map(toolName => ({ type: 'tool-addition', toolName })),
  }
}

function tool(name, description = `${name} description`) {
  return {
    name,
    description,
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  }
}

function request(messages, extra = {}) {
  return {
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    sessionId: 'session-test',
    messages,
    ...extra,
  }
}

function snapshot(options, context = {}) {
  return createPromptSnapshot(request(options.messages, options), {
    modelInfo: { systemPromptUpdate: 'in-history', toolUpdate: 'addition-only' },
    adapterKind: 'deepseek',
    ...context,
  })
}

function changeBetween(before, after, context = {}) {
  return analyzePrefixChange(snapshot(before, context), snapshot(after, context))
}

test('canonical JSON sorts keys and text helpers stay bounded', () => {
  assert.equal(canonicalJson({ b: 1, a: { z: true, y: undefined, x: ['q', null] } }), '{"a":{"x":["q",null],"z":true},"b":1}')
  assert.equal(extractText([{ type: 'text', text: '  hello  ' }, { type: 'image' }, { type: 'text', text: ' world ' }], ' ', true), 'hello world')
  assert.equal(excerpt('a\n\nb', 3), 'a b')
  assert.equal(excerpt('a b', 2), 'a…')
  assert.equal(excerpt('short', 10), 'short')
  const whitespace = changedSpan('same\nline', 'same\tline')
  assert.equal(whitespace.before, 'same\\nline')
  assert.equal(whitespace.after, 'same\\tline')
  assert.equal(changedSpan('same', 'same'), undefined)
})

test('first, identical, and append-only requests are silent', () => {
  const head = systemMessage([{ name: 'base', text: 'You are a helpful coding agent.', order: 0 }])
  const before = { messages: [head, userMessage('hello')] }
  const appended = {
    messages: [...before.messages, assistantMessage('hi'), userMessage('another question')],
  }
  assert.equal(changeBetween(before, appended), null)
  assert.equal(changeBetween(before, before), null)
})

test('a leading system section change is reported with section attribution', () => {
  const before = {
    messages: [systemMessage([{ name: 'base', text: 'Stable rule', order: 0 }]), userMessage('hello')],
  }
  const after = {
    messages: [systemMessage([{ name: 'base', text: 'Changed rule', order: 0 }]), userMessage('hello')],
  }
  const change = changeBetween(before, after)
  assert.ok(change)
  assert.equal(change.kind, 'system')
  assert.match(change.title, /base/)
  assert.match(change.detail, /Changed: "base"/)
  assert.equal(change.commonBlocks, 0)
  assert.equal(change.previousBlocks, 2)
  assert.equal(change.lostBlocks, 2)
  assert.ok(change.lostTokensApprox > 0)
  assert.equal(change.before, 'Stable rule')
  assert.equal(change.after, 'Changed rule')
})

test('Before/Now excerpts center on a later change instead of repeating a shared opening', () => {
  const shared = 'Shared opening instructions. '.repeat(20)
  const firstSections = [
    { name: 'base', text: shared, order: 0 },
    { name: 'workspace:instructions', text: 'Use the old checklist.', order: 10 },
  ]
  const secondSections = [
    { name: 'base', text: shared, order: 0 },
    { name: 'workspace:instructions', text: 'Use the new checklist with extra steps.', order: 10 },
  ]
  const before = { messages: [systemMessage(firstSections), userMessage('hello')] }
  const after = { messages: [systemMessage(secondSections), userMessage('hello')] }
  const change = changeBetween(before, after)
  assert.match(change.title, /workspace:instructions/)
  assert.notEqual(change.before, change.after)
  assert.match(change.before, /old checklist/)
  assert.match(change.after, /new checklist/)
  assert.ok(change.before.startsWith('…'))
  assert.ok(change.after.startsWith('…'))
})

test('Before/Now reflects an actual tool-schema or late-message change', () => {
  const head = systemMessage('head')
  const messages = [head, userMessage(`${'shared text '.repeat(30)}old ending`)]
  const base = { messages, tools: [{ name: 'alpha', description: 'same description', parameters: { type: 'object', properties: { old: { type: 'string' } } } }] }
  const schemaChanged = {
    messages,
    tools: [{ name: 'alpha', description: 'same description', parameters: { type: 'object', properties: { fresh: { type: 'number' } } } }],
  }
  const toolDiff = changeBetween(base, schemaChanged)
  assert.equal(toolDiff.kind, 'tools')
  assert.notEqual(toolDiff.before, toolDiff.after)
  assert.match(toolDiff.before, /"old"/)
  assert.match(toolDiff.after, /"fresh"/)

  const messageChanged = {
    messages: [head, userMessage(`${'shared text '.repeat(30)}new ending`)],
    tools: base.tools,
  }
  const messageDiff = changeBetween(base, messageChanged)
  assert.match(messageDiff.title, /Earlier user message rewritten/)
  assert.notEqual(messageDiff.before, messageDiff.after)
  assert.match(messageDiff.before, /old ending/)
  assert.match(messageDiff.after, /new ending/)
  assert.ok(messageDiff.before.startsWith('…'))
})

test('adding, removing, changing, and reordering tools are detected', () => {
  const head = systemMessage('You are a helpful coding agent.')
  const firstUser = userMessage('hello')
  const secondUser = userMessage('follow up')
  const before = {
    messages: [head, firstUser, assistantMessage('hi'), secondUser],
    tools: [tool('alpha'), tool('beta')],
  }
  const withAdded = { ...before, tools: [tool('alpha'), tool('beta'), tool('gamma')] }
  const withRemoved = { ...before, tools: [tool('alpha')] }
  const withChanged = { ...before, tools: [tool('alpha'), tool('beta', 'new description')] }
  const withReordered = { ...before, tools: [tool('beta'), tool('alpha')] }

  const added = changeBetween(before, withAdded)
  assert.equal(added.kind, 'tools')
  assert.match(added.title, /gamma/)
  assert.match(added.detail, /Added: "gamma"/)

  const removed = changeBetween(before, withRemoved)
  assert.equal(removed.kind, 'tools')
  assert.match(removed.title, /beta/)
  assert.match(removed.detail, /Removed: "beta"/)

  const changed = changeBetween(before, withChanged)
  assert.equal(changed.kind, 'tools')
  assert.match(changed.title, /Tool schema changed: "beta"/)
  assert.match(changed.detail, /Changed: "beta"/)

  const reordered = changeBetween(before, withReordered)
  assert.equal(reordered.kind, 'tools')
  assert.match(reordered.title, /reordered/i)
  assert.match(reordered.detail, /Order changed/)
})

test('a tool inserted between the old tools and cached messages is a bust', () => {
  const before = { messages: [systemMessage('head'), userMessage('hello')] }
  const after = { messages: before.messages, tools: [tool('newly-visible')] }
  const change = changeBetween(before, after)
  assert.equal(change.kind, 'tools')
  assert.match(change.title, /newly-visible/)
  assert.ok(change.lostBlocks >= 1)
})

test('a rewritten earlier user, assistant, tool, or runtime-context block is detected', () => {
  const head = systemMessage('head')
  const before = {
    messages: [
      head,
      userMessage('original question'),
      assistantMessage('answer'),
      toolMessage('tool output'),
      userMessage('runtime snapshot', { kind: 'runtime-context', form: 'snapshot' }),
      userMessage('latest'),
    ],
  }
  const userChanged = {
    messages: [head, userMessage('rewritten question'), ...before.messages.slice(2)],
  }
  const userChange = changeBetween(before, userChanged)
  assert.equal(userChange.kind, 'history')
  assert.match(userChange.title, /Earlier user message rewritten/)
  assert.equal(userChange.commonBlocks, 1)
  assert.equal(userChange.lostBlocks, 5)

  const assistantWithReplay = {
    messages: [head, before.messages[1], assistantMessage('answer', { response: { id: 'new' } }), ...before.messages.slice(3)],
  }
  assert.match(changeBetween(before, assistantWithReplay).title, /Earlier assistant message rewritten/)

  const toolChanged = {
    messages: [...before.messages.slice(0, 3), toolMessage('different tool output'), ...before.messages.slice(4)],
  }
  assert.match(changeBetween(before, toolChanged).title, /Earlier tool result rewritten/)

  const contextChanged = {
    messages: [
      ...before.messages.slice(0, 4),
      userMessage('different runtime snapshot', { kind: 'runtime-context', form: 'snapshot' }),
      before.messages[5],
    ],
  }
  assert.match(changeBetween(before, contextChanged).title, /Earlier runtime context rewritten/)
})

test('a later appended system update is cache-safe; rewriting it earlier is not', () => {
  const head = systemMessage([{ name: 'base', text: 'base', order: 0 }])
  const update = systemMessage([{ name: 'policy', text: 'policy v1', order: 10 }])
  const before = { messages: [head, userMessage('one')] }
  const withAppendedUpdate = {
    messages: [head, userMessage('one'), assistantMessage('ok'), update, userMessage('two')],
  }
  assert.equal(changeBetween(before, withAppendedUpdate), null)

  const nextUpdate = systemMessage([{ name: 'policy', text: 'policy v2', order: 10 }])
  const rewritten = {
    messages: [head, userMessage('one'), assistantMessage('ok'), nextUpdate, userMessage('two')],
  }
  const change = changeBetween(withAppendedUpdate, rewritten)
  assert.equal(change.kind, 'system')
  assert.match(change.title, /Earlier system update rewritten: "policy"/)
  assert.equal(change.commonBlocks, 3) // system head + user + assistant matched before the update
})

test('a truncated later request reports removed history', () => {
  const head = systemMessage('head')
  const before = {
    messages: [head, userMessage('one'), assistantMessage('ok'), userMessage('two')],
  }
  const after = { messages: [head, userMessage('one')] }
  const change = changeBetween(before, after)
  assert.equal(change.kind, 'history')
  assert.match(change.title, /Earlier prompt history removed/)
  assert.equal(change.lostBlocks, 2)
  assert.equal(change.currentBlocks, 2)
})

test('DeepSeek without in-history reports an appended system update as a folded-system bust', () => {
  const head = systemMessage([{ name: 'base', text: 'base', order: 0 }])
  const update = systemMessage([{ name: 'policy', text: 'policy v1', order: 10 }])
  const before = { messages: [head, userMessage('one')] }
  const after = { messages: [head, userMessage('one'), assistantMessage('ok'), update, userMessage('two')] }
  const context = {
    adapterKind: 'deepseek',
    modelInfo: { systemPromptUpdate: undefined, toolUpdate: undefined },
  }
  const change = changeBetween(before, after, context)
  assert.ok(change)
  assert.equal(change.kind, 'system')
  assert.match(change.title, /policy/)
})

test('DeepSeek in-history and pi-ai reminder routes keep an appended system update prefix-safe', () => {
  const head = systemMessage([{ name: 'base', text: 'base', order: 0 }])
  const update = systemMessage([{ name: 'policy', text: 'policy v1', order: 10 }])
  const before = { messages: [head, userMessage('one')] }
  const after = { messages: [head, userMessage('one'), assistantMessage('ok'), update, userMessage('two')] }
  assert.equal(changeBetween(before, after, {
    adapterKind: 'deepseek',
    modelInfo: { systemPromptUpdate: 'in-history' },
  }), null)
  assert.equal(changeBetween(before, after, {
    adapterKind: 'pi-ai',
    modelInfo: { systemPromptUpdate: undefined, toolUpdate: 'in-history' },
  }), null)
})

test('projectToolUpdates mirrors the provider-neutral tool-history projection', () => {
  const alpha = tool('alpha')
  const beta = tool('beta')
  const messages = [systemMessage('head'), userMessage('hello')]
  const updateId = 'dev-update-1'
  const developer = developerMessage(updateId, ['beta'])
  const history = { tools: [alpha], updates: [{ messageId: updateId, additions: [beta] }] }

  const unsupported = projectToolUpdates([...messages, developer], [alpha, { ...beta, deferLoading: true }], undefined, history)
  assert.equal(unsupported.messages.length, 2)
  assert.equal(unsupported.tools.some(entry => entry.deferLoading === true), false)

  const additionOnly = projectToolUpdates([...messages, developer], [alpha, beta], 'addition-only', history)
  assert.equal(additionOnly.messages.length, 3)
  assert.equal(additionOnly.tools.length, 2)
  assert.equal(additionOnly.tools[1].name, 'beta')
  assert.equal(additionOnly.tools[1].deferLoading, true)

  const inHistory = projectToolUpdates([...messages, developer], [alpha, beta], 'in-history', history)
  assert.equal(inHistory.messages.length, 3)
  assert.equal(inHistory.tools.length, 2)
  assert.equal(inHistory.tools[1].deferLoading, true)

  const incompleteHistory = projectToolUpdates(
    [...messages, developer],
    [alpha, beta],
    'addition-only',
    { tools: [alpha], updates: [{ messageId: 'missing', additions: [beta] }] },
  )
  assert.equal(incompleteHistory.messages.length, 2)
  assert.equal(incompleteHistory.tools.some(entry => entry.deferLoading === true), false)
})

test('createPromptSnapshot ignores ids/sources but includes model-visible replay state', () => {
  const headA = systemMessage('head')
  const userA = userMessage('hello')
  const assistantA = assistantMessage('answer')
  const other = (message, patch) => ({ ...message, ...patch })
  const before = snapshot({ messages: [headA, userA, assistantA] })
  const withDifferentIds = snapshot({
    messages: [
      { ...headA, id: 'different-head-id' },
      userMessage('hello'),
      { ...assistantMessage('answer'), id: 'different-assistant-id' },
    ],
  })
  assert.equal(before.blocks.at(-1).hash, withDifferentIds.blocks.at(-1).hash)

  const replayChanged = snapshot({
    messages: [headA, userA, assistantMessage('answer', { response: { signature: 'other' } })],
  })
  assert.notEqual(before.blocks.at(-1).hash, replayChanged.blocks.at(-1).hash)
  const replayChange = analyzePrefixChange(before, replayChanged)
  assert.equal(replayChange.kind, 'history')
  // The readable text did not change, so a Before/Now comparison is omitted.
  assert.equal(replayChange.before, undefined)
  assert.equal(replayChange.after, undefined)
  assert.ok(other(assistantA, {}))
})
