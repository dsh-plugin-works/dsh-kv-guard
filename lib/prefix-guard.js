/**
 * Pure prompt-prefix accounting for dsh-kv-guard.
 *
 * This module has no DSH imports by design so it can be loaded from a local
 * profile bundle and tested with Node's built-in test runner. The tool-update
 * projection is adapted from @deepseek-ai/dsh-llm 0.3.0-rc.4 (MIT), content.ts:
 * it mirrors the provider-neutral transformation Dsh performs immediately
 * before handing a request to the selected adapter.
 */

import { createHash } from 'node:crypto'

/** Deterministic JSON for snapshots and fingerprints. Object keys are sorted. */
export function canonicalJson(value) {
  if (value === null) return 'null'
  const type = typeof value
  if (type === 'string') return JSON.stringify(value)
  if (type === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null'
  if (type === 'boolean') return value ? 'true' : 'false'
  if (type === 'undefined') return 'null'
  if (Array.isArray(value)) {
    return `[${value.map(item => canonicalJson(item)).join(',')}]`
  }
  if (type === 'object') {
    const keys = Object.keys(value).filter(key => value[key] !== undefined).sort()
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
  }
  return JSON.stringify(String(value))
}

/** Short, deterministic digest used only to compare blocks. */
export function digest(value) {
  return createHash('sha256').update(value).digest('hex')
}

/** Join the text blocks of a message or assembly. Mirrors extractTextContent's useful subset. */
export function extractText(content, separator = '\n\n', trim = true) {
  const blocks = Array.isArray(content) ? content : []
  const pieces = []
  for (const block of blocks) {
    if (!block || block.type !== 'text' || typeof block.text !== 'string') continue
    const text = trim ? block.text.trim() : block.text
    if (text.length > 0) pieces.push(text)
  }
  return pieces.join(separator)
}

/** One-line, bounded human-readable excerpt. Never used as the comparison key. */
export function excerpt(value, max = 160) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  if (text.length <= max) return text
  return `${text.slice(0, Math.max(0, max - 1))}…`
}

function withoutDeveloperMessages(messages) {
  const retained = messages.filter(message => message.role !== 'developer')
  return retained.length === messages.length ? messages : retained
}

function toolDeclarations(history) {
  const declarations = new Map((history.tools ?? []).map(tool => [tool.name, tool]))
  for (const update of history.updates ?? []) {
    for (const tool of update.additions ?? []) {
      if (!declarations.has(tool.name)) {
        // Later additions activate the declaration at their recorded position.
        declarations.set(tool.name, { ...tool, deferLoading: true })
      }
    }
  }
  return declarations
}

function rebaseAdditionOnlyHistory(history, messages) {
  const available = new Map((history.tools ?? []).map(tool => [tool.name, tool]))
  let baseline = history.tools ?? []
  let retainedFrom = 0
  const updates = history.updates ?? []
  for (const [index, update] of updates.entries()) {
    const additions = new Map((update.additions ?? []).map(tool => [tool.name, tool]))
    let reset = available.size === 0 && additions.size > 0
    for (const block of messages.get(update.messageId) ?? []) {
      if (block.type === 'tool-addition') {
        const declared = additions.get(block.toolName)
        if (declared === undefined) continue
        const { deferLoading: _deferLoading, ...tool } = declared
        available.set(tool.name, tool)
      } else if (block.type === 'tool-removal') {
        reset = true
        available.delete(block.toolName)
      }
    }
    if (reset) {
      baseline = [...available.values()]
      retainedFrom = index + 1
    }
  }
  return retainedFrom === 0
    ? history
    : { tools: baseline, updates: updates.slice(retainedFrom) }
}

/**
 * Provider-neutral tool-declaration projection before an adapter sees the request.
 * Return shapes intentionally match the corresponding DSH helper.
 */
export function projectToolUpdates(messagesInput, tools, toolUpdate, history) {
  const messages = Array.isArray(messagesInput) ? messagesInput : []
  if (toolUpdate === undefined) {
    let immediateTools = tools
    if (Array.isArray(tools) && tools.some(tool => tool?.deferLoading === true)) {
      immediateTools = tools.map(({ deferLoading: _deferLoading, ...tool }) => tool)
    }
    return { messages: withoutDeveloperMessages(messages), tools: immediateTools }
  }

  if (history === undefined || history === null) {
    return { messages: withoutDeveloperMessages(messages), tools }
  }

  const updates = new Map(messages.flatMap(message => (
    message.role === 'developer' ? [[message.id, message.content]] : []
  )))
  if ((history.updates ?? []).some(update => !updates.has(update.messageId))) {
    return { messages: withoutDeveloperMessages(messages), tools }
  }

  const projectedHistory = toolUpdate === 'addition-only'
    ? rebaseAdditionOnlyHistory(history, updates)
    : history
  const declarations = toolDeclarations(projectedHistory)
  const updateIds = new Set((history.updates ?? []).map(update => update.messageId))
  const retainedUpdateIds = new Set((projectedHistory.updates ?? []).map(update => update.messageId))
  const offered = new Set((projectedHistory.tools ?? []).filter(tool => !tool.deferLoading).map(tool => tool.name))
  const projectedMessages = []

  for (const message of messages) {
    if (message.role !== 'developer') {
      projectedMessages.push(message)
      continue
    }
    if (!updateIds.has(message.id)) continue

    const content = message.content.filter((block) => {
      switch (block.type) {
        case 'tool-addition':
          if (!retainedUpdateIds.has(message.id)) return false
          if (!declarations.has(block.toolName) || offered.has(block.toolName)) return false
          offered.add(block.toolName)
          return true
        case 'tool-removal':
          if (toolUpdate !== 'in-history') return false
          return offered.delete(block.toolName)
        default:
          return true
      }
    })
    if (content.length === 0) continue
    if (content.length === message.content.length) projectedMessages.push(message)
    else projectedMessages.push({ ...message, content })
  }

  const unchanged = projectedMessages.length === messages.length
    && projectedMessages.every((message, index) => message === messages[index])
  return {
    messages: unchanged ? messages : projectedMessages,
    tools: [...declarations.values()],
  }
}

function blocksOf(message) {
  return Array.isArray(message?.content) ? message.content : []
}

/** Model-facing text used only for labels, previews, and the section index. */
function readableContent(message) {
  const text = extractText(blocksOf(message), ' ', true)
  if (text.length > 0) return text
  const parts = []
  for (const block of blocksOf(message)) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'tool-call') parts.push(`[tool call ${block.name ?? '?'}]`)
    else if (block.type === 'image') parts.push('[image]')
    else if (block.type === 'file') parts.push(`[file ${block.attachment?.name ?? ''}]`)
    else if (block.type === 'reasoning') parts.push(`[reasoning ${block.text?.length ?? 0} chars]`)
    else if (block.type === 'tool-addition') parts.push(`[tool added: ${block.toolName ?? '?'}]`)
    else if (block.type === 'tool-removal') parts.push(`[tool removed: ${block.toolName ?? '?'}]`)
    else parts.push(`[${String(block.type ?? 'block')}]`)
  }
  return parts.join(' ') || '(empty)'
}

function sectionsOfSystemMessage(message) {
  const sections = Array.isArray(message?.source?.sections) ? message.source.sections : []
  const result = []
  for (const section of sections) {
    if (!section || section.state !== 'active' || !Number.isInteger(section.contentIndex)) continue
    const block = blocksOf(message)[section.contentIndex]
    const text = block?.type === 'text' && typeof block.text === 'string' ? block.text : ''
    if (text.trim().length === 0) continue
    result.push({
      name: String(section.name ?? '(unnamed)'),
      order: Number.isFinite(section.order) ? section.order : 0,
      hash: digest(text),
      chars: text.length,
      preview: excerpt(text, 100),
    })
  }
  return result
}

function messageLabel(message) {
  const role = message?.role ?? 'unknown'
  if (role === 'system') return 'system update'
  if (role === 'assistant') return 'assistant message'
  if (role === 'tool') return 'tool result'
  if (role === 'developer') return 'developer message'
  if (role === 'user') {
    const kind = message.source?.kind
    if (kind === 'user') return 'user message'
    if (kind === 'runtime-context') return 'runtime context'
    if (typeof kind === 'string' && kind.length > 0) return `${kind} message`
    return 'user message'
  }
  return `${String(role)} message`
}

/**
 * Strip fields that never reach a provider and retain model-visible message
 * material (content, role, tool-result identity, and assistant replay state).
 */
function modelVisibleMessage(message) {
  const { id: _id, source, ...rest } = message
  const normalized = { ...rest }
  if (message.role === 'assistant' && source?.replayState !== undefined) {
    normalized.replayState = source.replayState
  }
  if (message.role === 'tool' && normalized.toolCallId === undefined && source?.callId !== undefined) {
    normalized.toolCallId = source.callId
  }
  return normalized
}

function fingerprint(prefix, text) {
  return `${prefix}:${digest(text)}`
}

/**
 * Turn one GenerateOptions request into an ordered list of prompt blocks.
 *
 * @param {object} request - provider-neutral request observed at llm/stream.
 * @param {{modelInfo?: object, adapterKind?: 'deepseek'|'pi-ai'|'unknown'|string}} [context]
 * @returns {{provider: string, model: string, blocks: object[], tools: object[], systemSections: object[]}}
 */
export function createPromptSnapshot(request, context = {}) {
  const modelInfo = context.modelInfo ?? {}
  const adapterKind = context.adapterKind ?? 'unknown'
  const projected = projectToolUpdates(
    request.messages,
    request.tools,
    modelInfo.toolUpdate,
    request.toolHistory,
  )

  const messages = Array.isArray(projected.messages) ? projected.messages : []
  const deepseekFoldedSystem = adapterKind === 'deepseek' && modelInfo.systemPromptUpdate !== 'in-history'

  let systemMessages
  let restMessages
  if (deepseekFoldedSystem) {
    // DeepSeek's Messages serializer folds every system message into its single
    // top-level system field when the model lacks in-history prompt updates.
    systemMessages = messages.filter(message => message.role === 'system')
    restMessages = messages.filter(message => message.role !== 'system')
  } else {
    let firstNonSystem = 0
    while (firstNonSystem < messages.length && messages[firstNonSystem].role === 'system') firstNonSystem += 1
    systemMessages = messages.slice(0, firstNonSystem)
    restMessages = messages.slice(firstNonSystem)
  }

  const systemParts = []
  const systemSections = []
  if (typeof request.system === 'string' && request.system.length > 0) systemParts.push(request.system)
  for (const message of systemMessages) {
    const text = extractText(blocksOf(message), '\n\n', true)
    if (text.length > 0) systemParts.push(text)
    systemSections.push(...sectionsOfSystemMessage(message))
  }
  const systemText = systemParts.join('\n\n')
  const blocks = [{
    kind: 'system',
    label: 'system prompt',
    hash: fingerprint('system', canonicalJson(systemParts)),
    chars: systemText.length,
    preview: excerpt(systemText, 160),
    text: systemText,
    sections: systemSections,
  }]

  const toolInfos = []
  const tools = Array.isArray(projected.tools) ? projected.tools : []
  for (const tool of tools) {
    const name = String(tool?.name ?? '(unnamed)')
    const text = canonicalJson(tool)
    const hash = fingerprint('tool', text)
    toolInfos.push({ name, hash })
    blocks.push({
      kind: 'tool',
      name,
      label: `tool "${name}"`,
      hash,
      chars: text.length,
      preview: excerpt(tool?.description ?? '', 160),
      text,
    })
  }

  for (const message of restMessages) {
    const normalized = modelVisibleMessage(message)
    const text = canonicalJson(normalized)
    const readable = readableContent(message)
    const role = String(message.role ?? 'unknown')
    const block = {
      kind: 'message',
      role,
      sourceKind: typeof message.source?.kind === 'string' ? message.source.kind : undefined,
      label: messageLabel(message),
      hash: fingerprint('message', text),
      chars: text.length,
      preview: excerpt(readable, 160),
      text: readable,
    }
    if (role === 'system') {
      const sections = sectionsOfSystemMessage(message)
      if (sections.length > 0) block.sections = sections
    }
    blocks.push(block)
  }

  return {
    provider: String(request.provider ?? ''),
    model: String(request.model ?? ''),
    blocks,
    tools: toolInfos,
    systemSections,
  }
}

function listNames(names) {
  if (names.length === 0) return ''
  const shown = names.slice(0, 3).map(name => `"${name}"`).join(', ')
  return names.length > 3 ? `${shown} +${names.length - 3} more` : shown
}

function sectionChanges(beforeSections, afterSections) {
  const before = new Map((beforeSections ?? []).map(section => [section.name, section]))
  const after = new Map((afterSections ?? []).map(section => [section.name, section]))
  const changed = []
  const added = []
  const removed = []
  for (const [name, section] of after) {
    const old = before.get(name)
    if (old === undefined) added.push(name)
    else if (old.hash !== section.hash) changed.push(name)
  }
  for (const name of before.keys()) {
    if (!after.has(name)) removed.push(name)
  }
  return { changed, added, removed }
}

function sectionDetail(beforeSections, afterSections) {
  const diff = sectionChanges(beforeSections, afterSections)
  const parts = []
  if (diff.changed.length > 0) parts.push(`Changed: ${listNames(diff.changed)}`)
  if (diff.added.length > 0) parts.push(`Added: ${listNames(diff.added)}`)
  if (diff.removed.length > 0) parts.push(`Removed: ${listNames(diff.removed)}`)
  return { diff, text: parts.join('. ') }
}

function toolChangeSummary(previous, current) {
  const before = previous.tools ?? []
  const after = current.tools ?? []
  const beforeNames = new Set(before.map(tool => tool.name))
  const afterNames = new Set(after.map(tool => tool.name))
  const beforeByName = new Map(before.map(tool => [tool.name, tool.hash]))
  const afterByName = new Map(after.map(tool => [tool.name, tool.hash]))
  const added = after.filter(tool => !beforeNames.has(tool.name)).map(tool => tool.name)
  const removed = before.filter(tool => !afterNames.has(tool.name)).map(tool => tool.name)
  const changed = after
    .filter(tool => beforeNames.has(tool.name) && beforeByName.get(tool.name) !== tool.hash)
    .map(tool => tool.name)
  const sharedBefore = before.filter(tool => afterNames.has(tool.name)).map(tool => tool.name)
  const sharedAfter = after.filter(tool => beforeNames.has(tool.name)).map(tool => tool.name)
  const reordered = changed.length === 0 && added.length === 0 && removed.length === 0
    && sharedBefore.some((name, index) => name !== sharedAfter[index])
  return { added, removed, changed, reordered }
}

function nonEmptySnippet(value, fallback = '(empty)') {
  return value === undefined || value === null || value === '' ? fallback : String(value)
}

function visibleWhitespace(text) {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t')
}

/**
 * Return bounded snippets centered on the first textual difference. The
 * returned pair is null when the display texts are identical (for example an
 * assistant replay-state change above an unchanged message); callers then
 * omit the Before/Now comparison rather than showing two identical excerpts.
 */
export function changedSpan(beforeText, afterText, maxLength = 180) {
  const before = String(beforeText ?? '')
  const after = String(afterText ?? '')
  if (before === after) return undefined
  const limit = Math.min(before.length, after.length)
  let difference = 0
  while (difference < limit && before.charCodeAt(difference) === after.charCodeAt(difference)) {
    difference += 1
  }
  const context = Math.floor(maxLength * 0.28)
  const start = Math.max(0, difference - context)
  const beforeEnd = Math.min(before.length, start + maxLength)
  const afterEnd = Math.min(after.length, start + maxLength)
  const beforeTextShown = `${start > 0 ? '…' : ''}${visibleWhitespace(before.slice(start, beforeEnd))}${beforeEnd < before.length ? '…' : ''}`
  const afterTextShown = `${start > 0 ? '…' : ''}${visibleWhitespace(after.slice(start, afterEnd))}${afterEnd < after.length ? '…' : ''}`
  return { before: beforeTextShown, after: afterTextShown }
}

function comparisonFor(previousBlock, currentBlock) {
  if (previousBlock?.text !== undefined && currentBlock?.text !== undefined) {
    const span = changedSpan(previousBlock.text, currentBlock.text)
    if (span !== undefined) return span
  }
  const before = nonEmptySnippet(previousBlock?.preview, '')
  const after = nonEmptySnippet(currentBlock?.preview, '')
  // Never label two identical previews as a meaningful Before/Now diff.
  if (before.length > 0 && after.length > 0 && before !== after) return { before, after }
  if (before.length > 0 && currentBlock === undefined) return { before, after: '' }
  return {}
}

function messageChange(previousBlock, currentBlock, common, previous, current) {
  const previousBlocks = previous.blocks.length
  const currentBlocks = current.blocks.length
  let title
  let summary
  let detail = ''
  let kind = 'history'

  if (currentBlock === undefined) {
    title = 'Earlier prompt history removed'
    summary = 'The new request stops before the previous prompt ends, so its trailing blocks no longer share the cached prefix.'
    detail = `The request now has ${currentBlocks} prompt block${currentBlocks === 1 ? '' : 's'} instead of ${previousBlocks}.`
  } else if (currentBlock.role !== previousBlock.role) {
    if (currentBlock.role === 'system') {
      kind = 'system'
      title = 'System update inserted before cached history'
      summary = 'A system update now sits before previously cached prompt material.'
    } else if (previousBlock.role === 'system') {
      kind = 'system'
      title = 'Earlier system update removed from the prompt prefix'
      summary = 'Removing this system update shifts every later message, so the old prefix can no longer be reused.'
    } else {
      title = 'Prompt role changed inside the cached prefix'
      summary = 'The same prompt position now has a different role, so matching stops there.'
    }
    detail = `${previousBlock.label ?? previousBlock.role} became ${currentBlock.label ?? currentBlock.role}.`
  } else if (currentBlock.role === 'system') {
    kind = 'system'
    const sections = sectionDetail(previousBlock.sections, currentBlock.sections)
    if (sections.text.length > 0) {
      const firstWord = sections.diff.changed.length > 0
        ? 'changed'
        : sections.diff.added.length > 0 ? 'added' : 'removed'
      const names = sections.diff.changed.length > 0
        ? sections.diff.changed
        : sections.diff.added.length > 0 ? sections.diff.added : sections.diff.removed
      title = `Earlier system update rewritten: ${listNames(names)}`
      summary = `The ${firstWord} system section${names.length === 1 ? '' : 's'} now alters a system block that was already part of the cached prefix.`
      detail = sections.text
    } else {
      title = 'Earlier system update rewritten in the prompt prefix'
      summary = 'A system block that was already part of history changed, so the prefix stops matching at that block.'
    }
  } else if (currentBlock.role === 'user') {
    const dynamicBefore = previousBlock.sourceKind === 'runtime-context'
      || previousBlock.label === 'runtime context'
    const dynamicAfter = currentBlock.sourceKind === 'runtime-context'
      || currentBlock.label === 'runtime context'
    if (dynamicBefore || dynamicAfter) {
      title = 'Earlier runtime context rewritten in the prompt prefix'
      summary = 'The dynamic runtime-context snapshot now differs at a position that was already cached.'
    } else {
      title = 'Earlier user message rewritten in the prompt prefix'
      summary = 'A user message that was already part of the cached prefix now has different content.'
    }
  } else if (currentBlock.role === 'assistant') {
    title = 'Earlier assistant message rewritten in the prompt prefix'
    summary = 'An assistant turn that was already part of the cached prefix now has different content or replay state.'
  } else if (currentBlock.role === 'tool') {
    title = 'Earlier tool result rewritten in the prompt prefix'
    summary = 'A tool result that was already part of the cached prefix now has different content.'
  } else if (currentBlock.role === 'developer') {
    title = 'Earlier developer message rewritten in the prompt prefix'
    summary = 'A developer/tool-update message that was already part of the cached prefix now differs.'
  } else {
    title = `Earlier ${String(currentBlock.role)} message rewritten in the prompt prefix`
    summary = 'A message that was already part of the cached prefix now differs.'
  }

  return {
    kind,
    title,
    summary,
    detail,
    ...comparisonFor(previousBlock, currentBlock),
    changedBlock: {
      kind: currentBlock?.kind ?? previousBlock.kind,
      role: currentBlock?.role ?? previousBlock.role,
    },
    commonBlocks: common,
  }
}

function systemChange(previous, current, previousBlock, currentBlock) {
  const beforeSections = previousBlock?.sections ?? previous.systemSections ?? []
  const afterSections = currentBlock?.sections ?? current.systemSections ?? []
  const sections = sectionDetail(beforeSections, afterSections)
  let title = 'System prompt prefix changed'
  let summary = 'The effective system field changed ahead of tool declarations and conversation history.'

  if (sections.text.length > 0) {
    if (sections.diff.changed.length > 0) {
      title = `System prompt section changed: ${listNames(sections.diff.changed)}`
    } else if (sections.diff.added.length > 0) {
      title = `System prompt section added before cached history: ${listNames(sections.diff.added)}`
    } else {
      title = `System prompt section removed from cached prefix: ${listNames(sections.diff.removed)}`
    }
  } else if (!previousBlock || previousBlock.preview === '') {
    title = 'System prompt added ahead of cached history'
    summary = 'A system prompt is now sent before prompt material that was previously cached without one.'
  } else if (!currentBlock || currentBlock.preview === '') {
    title = 'System prompt removed from the cached prefix'
    summary = 'The leading system field is now empty or missing, shifting every cached block that followed it.'
  }

  return {
    kind: 'system',
    title,
    summary,
    detail: sections.text || 'The change is outside named system-prompt sections, so no section attribution is available.',
    ...comparisonFor(previousBlock, currentBlock),
    changedBlock: { kind: 'system' },
  }
}

function toolsChange(previous, current, previousBlock, currentBlock) {
  const diff = toolChangeSummary(previous, current)
  let title = 'Tool declarations changed before cached history'
  let summary = 'Tool declarations are sent ahead of message history, so this change invalidates cached material that follows the changed tool.'
  const previousName = previousBlock?.kind === 'tool' ? previousBlock.name : undefined
  const currentName = currentBlock?.kind === 'tool' ? currentBlock.name : undefined

  if (diff.changed.length > 0) {
    title = `Tool schema changed: ${listNames(diff.changed)}`
  } else if (diff.added.length > 0) {
    title = `Tool added before cached history: ${listNames(diff.added)}`
  } else if (diff.removed.length > 0) {
    title = `Tool removed from the prompt prefix: ${listNames(diff.removed)}`
  } else if (diff.reordered) {
    title = 'Tool declarations reordered before cached history'
    summary = 'The same tool schemas are now declared in a different order, so the cached tool prefix diverges.'
  } else if (previousName && currentName && previousName !== currentName) {
    title = `Tool declaration boundary moved: ${previousName} → ${currentName}`
  }

  const details = []
  if (diff.changed.length > 0) details.push(`Changed: ${listNames(diff.changed)}`)
  if (diff.added.length > 0) details.push(`Added: ${listNames(diff.added)}`)
  if (diff.removed.length > 0) details.push(`Removed: ${listNames(diff.removed)}`)
  if (diff.reordered) details.push('Order changed')
  if (details.length === 0) details.push('The tool prefix now diverges at the first changed declaration.')
  if (previousName && !currentName) details.push(`First differing tool: ${previousName} (absent now)`)
  if (currentName && !previousName) details.push(`First differing tool: ${currentName} (not in the earlier prefix)`)

  return {
    kind: 'tools',
    title,
    summary,
    detail: details.join('. '),
    ...comparisonFor(previousBlock, currentBlock),
    changedBlock: {
      kind: 'tool',
      ...(currentBlock?.name !== undefined ? { name: currentBlock.name } : {}),
    },
  }
}

/**
 * Compare two snapshots for the same session/route. Null means the old prompt
 * is still a prefix of the new one (including identical retries).
 */
export function analyzePrefixChange(previous, current) {
  if (!previous || !current) return null
  const previousBlocks = previous.blocks ?? []
  const currentBlocks = current.blocks ?? []
  if (previousBlocks.length === 0) return null

  let common = 0
  while (common < previousBlocks.length
    && common < currentBlocks.length
    && previousBlocks[common].hash === currentBlocks[common].hash) {
    common += 1
  }
  if (common === previousBlocks.length) return null

  const previousBlock = previousBlocks[common]
  const currentBlock = currentBlocks[common]
  const lostBlocks = previousBlocks.slice(common)
  const lostChars = lostBlocks.reduce((total, block) => total + (Number.isFinite(block.chars) ? block.chars : 0), 0)
  const lostTokensApprox = lostChars > 0 ? Math.max(1, Math.ceil(lostChars / 4)) : 1

  let change
  if (previousBlock.kind === 'system' || currentBlock?.kind === 'system') {
    change = systemChange(previous, current, previousBlock, currentBlock)
  } else if (previousBlock.kind === 'tool' || currentBlock?.kind === 'tool') {
    change = toolsChange(previous, current, previousBlock, currentBlock)
  } else {
    change = messageChange(previousBlock, currentBlock, common, previous, current)
  }

  const firstDifferenceBlock = common + 1
  const baseDetail = change.detail ? `${change.detail.replace(/[. ]+$/, '')}. ` : ''
  return {
    ...change,
    detail: `${baseDetail}First difference: prompt block ${firstDifferenceBlock} of ${previousBlocks.length}; the earlier request had ${lostBlocks.length} block${lostBlocks.length === 1 ? '' : 's'} beyond the shared prefix.`,
    lostBlocks: lostBlocks.length,
    lostChars,
    lostTokensApprox,
    commonBlocks: common,
    previousBlocks: previousBlocks.length,
    currentBlocks: currentBlocks.length,
  }
}
