/**
 * Run against a local JetStream and an in-memory NUI API:
 *
 *   nats-server -a 127.0.0.1 -js
 *   go run ./cmd/server --cddl-schemas-path=./tests/cddlschemas/default
 *   cd frontend && NUI_E2E=1 npx vitest run src/utils/cbor/e2e.test.ts
 */
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'
import type { CddlSchema, CddlSelection } from '@/types/Cbor'
import { MSG_FORMAT, toPayload } from '@/utils/editor'
import { decodeAndValidateCbor, decodeCborPayload } from '.'
import { deriveShape } from './shape'
import { fromNotation, toNotation } from './value'

const stream = `cbor_e2e_${randomUUID()}`
let connectionPath: string
let streamPath: string
let person: CddlSchema

async function api(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown) {
  const res = await fetch(`http://127.0.0.1:31311/api${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text}`)
  if (res.headers.get('content-type')?.includes('application/json')) return JSON.parse(text)
}

/** Use the send card's encoder and read back only this case's subject. */
async function roundTrip(text: string, format = MSG_FORMAT.CBOR, selection?: CddlSelection): Promise<string> {
  const { payload, error } = toPayload(text, format, selection)
  expect(error).toBeUndefined()
  const subject = `${stream}.${randomUUID()}`
  await api('POST', `${connectionPath}/messages/publish`, { subject, payload: btoa(payload), headers: {} })

  // A successful core NATS publish can precede JetStream storage.
  const received = await vi.waitFor(async () => {
    const messages = await api('GET', `${streamPath}/messages?subjects=${subject}`)
    expect(messages).toHaveLength(1)
    return atob(messages[0].payload)
  })
  expect(received).toBe(payload)
  return received
}

describe.runIf(process.env.NUI_E2E === '1')('CBOR over the NUI API', () => {
  beforeAll(async () => {
    const schemas: CddlSchema[] = await api('GET', '/cddl')
    person = schemas.find(schema => schema.id === 'person')
    expect(person?.content).toContain('person = {')

    const connection = await api('POST', '/connection', { name: stream, hosts: ['127.0.0.1:4222'] })
    connectionPath = `/connection/${connection.id}`
    await api('POST', `${connectionPath}/stream`, {
      name: stream, storage: 'memory', subjects: [`${stream}.*`],
    })
    streamPath = `${connectionPath}/stream/${stream}`
  })

  afterAll(async () => {
    try {
      if (streamPath) await api('DELETE', streamPath)
    } finally {
      if (connectionPath) await api('DELETE', connectionPath)
    }
  })

  test('validates UTF-8 text and an optional field against a CDDL file loaded by NUI', async () => {
    const data = { name: 'Zoë', age: 36, email: 'zoe@example.com' }
    const received = await roundTrip(JSON.stringify(data), MSG_FORMAT.CBOR, { schema: person, rule: 'person' })
    expect(decodeAndValidateCbor(received, person, 'person')).toMatchObject({ data, valid: true })
  })

  test('preserves mixed reading types from nested Fields through JetStream', async () => {
    const schema = { name: 'batch', content: 'batch = [+ [* reading]]\nreading = bool / int / float / uint' }
    const { field } = deriveShape(schema, 'batch')
    const draft = fromNotation(field, '[_ [true,-2,1.0_3,1], [false,-0.0,18446744073709551615]]')
    expect(draft.error).toBeUndefined()
    const { text, errors } = toNotation(field, draft.value)
    expect(errors).toEqual([])
    const received = await roundTrip(text, MSG_FORMAT.CBOR, { schema, rule: 'batch' })
    expect(Buffer.from(received, 'latin1').toString('hex')).toBe(
      '9f' + '84f521fb3ff000000000000001' + '83f4f980001bffffffffffffffff' + 'ff',
    )
  })

  test('keeps both tags in the JSON of a received message', async () => {
    const received = await roundTrip('{"url":55799(32("https://example.test/a"))}')
    expect(JSON.parse(decodeCborPayload(received).dataJson)).toEqual({
      url: { tag: 55799, value: { tag: 32, value: 'https://example.test/a' } },
    })
  })

  test('shows the received data and the path of a CDDL mismatch', async () => {
    const received = await roundTrip('{"name":"ada","age":-3}')
    const decoded = decodeAndValidateCbor(received, person, 'person')
    expect(decoded).toMatchObject({ success: true, valid: false, data: { name: 'ada', age: -3 } })
    expect(decoded.validationErrors[0]).toMatch(/^\/age: /)
  })

  test('reports a decode error for a plain text message', async () => {
    const received = await roundTrip('hello world', MSG_FORMAT.TEXT)
    const decoded = decodeAndValidateCbor(received, person, 'person')
    expect(decoded.success).toBe(false)
    expect(decoded.error).toMatch(/^CBOR decode failed: /)
  })
})
