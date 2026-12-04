import assert from 'node:assert/strict'
import test from 'node:test'
import { PromptInput } from '../src/main/services/claudePromptInput.ts'

const userMessage = (text, uuid) => ({
  type: 'user',
  session_id: '',
  parent_tool_use_id: null,
  message: { role: 'user', content: text },
  uuid
})
const state = (state) => ({ type: 'system', subtype: 'session_state_changed', state })
const tasks = (...tasks) => ({ type: 'system', subtype: 'background_tasks_changed', tasks })
const notification = { type: 'system', subtype: 'task_notification', task_id: 'job', status: 'completed' }
const result = { type: 'result', subtype: 'success', num_turns: 2, queued_turn_count: 0 }
const firstId = '00000000-0000-4000-8000-000000000001'
const secondId = '00000000-0000-4000-8000-000000000002'

function runningInput() {
  const input = new PromptInput(userMessage('first message', firstId))
  input.observe(state('running'))
  input.observe({ type: 'system', subtype: 'init', user_message_uuids: [firstId] })
  return input
}

test('a background job keeps input open through the first idle and its completion notice', () => {
  const input = runningInput()
  input.observe(tasks({ task_id: 'job', task_type: 'local_bash' }))
  input.observe(result)
  input.observe(state('idle'))
  assert.equal(input.isOpen, true)

  input.observe(notification)
  input.observe(tasks())
  assert.equal(input.isOpen, true)
  input.observe(state('running'))
  input.observe({ ...result, origin: { kind: 'task-notification' } })
  assert.equal(input.isOpen, true)
  input.observe(state('idle'))
  assert.equal(input.isOpen, false)
})

test('a zero-turn notification result on resume cannot consume the new user prompt', () => {
  const input = new PromptInput(userMessage('new prompt on resume', firstId))
  input.observe(notification)
  input.observe(state('running'))
  input.observe({ ...result, num_turns: 0, origin: { kind: 'task-notification' } })
  assert.equal(input.isOpen, true)
  input.observe({ type: 'system', subtype: 'init', user_message_uuids: [firstId] })
  input.observe(result)
  input.observe(state('idle'))
  assert.equal(input.isOpen, false)
})

test('an idle event and an older acknowledgement cannot close over a newly pushed prompt', async () => {
  const input = runningInput()
  const stream = input.stream()
  assert.equal((await stream.next()).value.uuid, firstId)
  input.observe(result)
  assert.equal(input.push(userMessage('follow-up', secondId)), true)
  assert.equal((await stream.next()).value.uuid, secondId)

  input.observe({ ...result, user_message_uuid: firstId })
  input.observe(state('idle'))
  assert.equal(input.isOpen, true)
  input.observe(state('running'))
  input.observe({ ...result, user_message_uuid: secondId })
  input.observe(state('idle'))
  assert.equal(input.isOpen, false)
  assert.equal((await stream.next()).done, true)
})

test('a notification folded into the current reply needs only one result and idle', () => {
  const input = runningInput()
  input.observe(tasks({ task_id: 'job', task_type: 'local_bash' }))
  input.observe(notification)
  input.observe(tasks())
  assert.equal(input.isOpen, true)
  input.observe({ ...result, num_turns: 3 })
  assert.equal(input.isOpen, true)
  input.observe(state('idle'))
  assert.equal(input.isOpen, false)
})

test('ordinary approval and a queued follow-up both keep the channel open', () => {
  const input = runningInput()
  input.observe(state('requires_action'))
  assert.equal(input.isOpen, true)
  input.observe(state('running'))
  input.observe({ ...result, queued_turn_count: 1 })
  input.observe(state('idle'))
  assert.equal(input.isOpen, true)
  input.observe(state('running'))
  input.observe(result)
  input.observe(state('idle'))
  assert.equal(input.isOpen, false)
})

test('ambient watchers and off-host jobs can outlive the local CLI', () => {
  const input = runningInput()
  input.observe(tasks({ task_id: 'watch', ambient: true }, { task_id: 'remote', off_host: true }))
  input.observe(result)
  input.observe(state('idle'))
  assert.equal(input.isOpen, false)
})

test('an older CLI finishes at the result and releases a waiting input reader', async () => {
  const input = new PromptInput(userMessage('legacy CLI'))
  const stream = input.stream()
  const first = await stream.next()
  assert.ok(first.value.uuid)
  const waiting = stream.next()
  input.observe({ type: 'result', subtype: 'success' })
  assert.equal(input.isOpen, false)
  assert.equal((await waiting).done, true)
  assert.equal(input.push(userMessage('too late')), false)
})

test('without input acknowledgements a follow-up is delivered after the first result', async () => {
  const input = new PromptInput(userMessage('legacy first', firstId))
  const stream = input.stream()
  assert.equal((await stream.next()).value.uuid, firstId)
  assert.equal(input.push(userMessage('legacy follow-up', secondId)), true)
  let delivered = false
  const followUp = stream.next().then((entry) => {
    delivered = true
    return entry
  })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(delivered, false)

  input.observe({ type: 'result', subtype: 'success' })
  assert.equal((await followUp).value.uuid, secondId)
  assert.equal(input.isOpen, true)
  input.observe({ type: 'result', subtype: 'success' })
  assert.equal((await stream.next()).done, true)
})

test('a notification-only result keeps the unprocessed user input even without state events', () => {
  const input = new PromptInput(userMessage('independent prompt', firstId))
  input.observe({ ...result, num_turns: 0, origin: { kind: 'task-notification' } })
  assert.equal(input.isOpen, true)
  input.observe({ ...result, user_message_uuids: [firstId] })
  assert.equal(input.isOpen, false)
})

test('with idle events but no IDs, a send between result and idle starts the next turn', async () => {
  const input = new PromptInput(userMessage('first', firstId))
  const stream = input.stream()
  await stream.next()
  input.observe(state('running'))
  input.observe(result)
  input.push(userMessage('follow-up', secondId))
  input.observe(state('idle'))
  assert.equal(input.isOpen, true)
  assert.equal((await stream.next()).value.uuid, secondId)
  input.observe(state('running'))
  input.observe(result)
  input.observe(state('idle'))
  assert.equal((await stream.next()).done, true)
})
