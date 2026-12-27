import { expect } from 'vitest'
import { MSG_FORMAT, toPayload } from '../../editor'
import { toCborNotation } from '..'
import { deriveShape } from '../shape'
import { fromNotation, fromPayload, toNotation } from '../value'

/** Compare the bytes a card sends after opening the same example in Text and Fields. */
export function checkRoundTrip(text: string, content: string, rule: string, hex?: string) {
  const selection = { schema: { name: rule, content }, rule }
  const send = (value: string) => toPayload(value, MSG_FORMAT.CBOR, selection)
  const { payload, error } = send(text)
  expect(error, text).toBeUndefined()
  if (hex) expect(Buffer.from(payload, 'latin1').toString('hex'), text).toBe(hex)
  const notation = toCborNotation(payload)
  if (notation != text) expect(send(notation), text).toEqual({ payload })

  const shape = deriveShape(selection.schema, rule)
  expect(shape.error, rule).toBeUndefined()
  const imports = { notation: fromNotation(shape.field, text), bytes: fromPayload(shape.field, payload) }
  for (const [source, draft] of Object.entries(imports)) {
    const label = `${rule} from ${source}: ${text}`
    expect(draft.error, label).toBeUndefined()
    const written = toNotation(shape.field, draft.value)
    expect(written.errors, label).toEqual([])
    expect(send(written.text), label).toEqual({ payload })
  }
  return payload
}
