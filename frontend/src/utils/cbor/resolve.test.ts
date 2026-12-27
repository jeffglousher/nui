import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { CBOR } from '@cbortech/cbor'
import { CDDL } from '@cbortech/cbor/cddl'
import { compileCddl, encodeCborPayload, prepareCddlSchema } from '.'
import { deriveShape } from './shape'
import { CddlTopicCache } from './CddlTopicCache'
import { forgetResolutions, getTopicCache, probeSchemas, rememberedFor, resolveCbor } from './resolve'

const stored = new Map<string, string>()
const storage = {
  getItem: (key: string) => stored.get(key) ?? null,
  setItem: (key: string, value: string) => stored.set(key, value),
  removeItem: (key: string) => stored.delete(key),
}

const logged: { type?: string, body: string }[] = []
vi.mock('@/stores/log', () => ({
  default: { add: (entry: { type?: string, body: string }) => { logged.push(entry) } },
}))

/** The log is written after the render that decided on it, so let that happen */
const said = () => new Promise<typeof logged>(resolve => queueMicrotask(() => resolve(logged)))

const PERSON = { id: 'person', name: 'person.cddl', content: 'person = { name: tstr, age: uint }' }
const PRODUCT = { id: 'product', name: 'product.cddl', content: 'product = { sku: tstr, price: int }' }

const person = encodeCborPayload('{"name":"ada","age":36}').payload
const product = encodeCborPayload('{"sku":"x1","price":9}').payload

beforeEach(() => {
  vi.stubGlobal('localStorage', storage)
  stored.clear()
  getTopicCache().clear()
  forgetResolutions()
  logged.length = 0
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

test('a learned subject pattern survives reload and leaves unrelated storage intact', () => {
  stored.set('protobuf', 'untouched')
  const cache = getTopicCache()
  for (let i = 0; i < 5; i++) cache.onSuccessfulDecode(`people.${i}.new`, 'person', 'person')
  expect(cache.getStats().patterns).toBeGreaterThan(0)
  const restored = new CddlTopicCache()
  expect(restored.lookup('people.9.new')).toMatchObject({ schema: 'person', messageType: 'person' })
  restored.onDecodeFailed('people.1.new')
  expect(restored.lookup('people.1.new').confidence).toBeLessThan(1)
  restored.onSuccessfulDecode('people.1.new', 'person', 'person')
  expect(restored.lookup('people.1.new').confidence).toBe(1)
  restored.clear()
  restored.dispose()
  expect([...stored]).toEqual([['protobuf', 'untouched']])
})

test('a corrupt persisted mapping is discarded and the next message can be learned', () => {
  stored.set('nats-cddl-patterns', '{')
  const cache = new CddlTopicCache()
  expect(stored.has('nats-cddl-patterns')).toBe(false)
  expect(cache.lookup('people.new')).toBeNull()
  cache.onSuccessfulDecode('people.new', 'person', 'person')
  expect(cache.lookup('people.new').confidence).toBe(1)
  cache.dispose()
})

test('a list reuses resolutions across refreshes but rechecks changed rules without learning', () => {
  const answer = resolveCbor(person, [PERSON], 'people.new')
  expect(answer.rule).toBe('person')
  expect(resolveCbor(person, [{ ...PERSON }], 'people.new')).toBe(answer)
  expect(resolveCbor(person, [{ ...PERSON, error: 'read failed' }], 'people.new').unmatched).toBe(true)
  const changed = { ...PERSON, content: 'person = { name: tstr, age: uint .gt 40 }' }
  expect(resolveCbor(person, [changed], 'people.new').unmatched).toBe(true)
  expect(getTopicCache().lookup('people.new')).toBeNull()
})

test('reopening the same bytes follows the latest choice among matching rules', () => {
  const schemas = [{ name: 'values.cddl', content: 'count = uint\nreading = int' }]
  const open = () => resolveCbor('\x01', schemas, 'sensor')
  expect(open().rule).toBe('count')
  getTopicCache().onSuccessfulDecode('sensor', 'values.cddl', 'count')
  expect(open()).toMatchObject({ rule: 'count', fromCache: true })
  getTopicCache().onSuccessfulDecode('sensor', 'values.cddl', 'reading')
  expect(open()).toMatchObject({ rule: 'reading', fromCache: true })
  getTopicCache().clear()
  expect(open()).toMatchObject({ rule: 'count', fromCache: false })
})

test('distinct messages reuse the rules compiled when the directory was loaded', () => {
  const files = Array.from({ length: 100 }, (_, i) => prepareCddlSchema({
    name: `event${i}.cddl`, content: `event${i} = [${i}, uint]`,
  }))
  const compile = vi.spyOn(CDDL, 'compile')
  for (const [text, expected] of [['[99, 1]', 'event99'], ['[99, 2]', 'event99'], ['[0, 3]', 'event0']]) {
    const { payload } = encodeCborPayload(text)
    const { schema, rule } = resolveCbor(payload, files)
    expect(rule).toBe(expected)
    expect(deriveShape(schema, rule).field.kind).toBe('array')
  }
  expect(compile).not.toHaveBeenCalled()
})

test('a cached rule can be reused, superseded by a different payload or removed on disk', () => {
  const schemas = [PRODUCT, PERSON]
  getTopicCache().onSuccessfulDecode('mixed', 'person', 'person')
  expect(resolveCbor(person, schemas, 'mixed')).toMatchObject({ rule: 'person', fromCache: true })
  expect(resolveCbor(product, schemas, 'mixed')).toMatchObject({ rule: 'product', fromCache: false, cacheStale: true })
  expect(rememberedFor('mixed', [{ ...PERSON, content: 'renamed = bool' }])).toBeUndefined()
  expect(rememberedFor('mixed', [PRODUCT])).toBeUndefined()
})

test('unmatched data stays readable and logs one miss per subject', async () => {
  expect(resolveCbor('\x01', [PERSON], 'odd').decoded.dataJson).toBe('1')
  expect(probeSchemas('\x02', [PERSON], 'odd')).toBeUndefined()
  expect((await said()).map(entry => entry.body)).toEqual(['no schema matches odd'])
})

test.each(['\x9f\x01', '\x61\xff', '\xd9\x01', '\x01\x02'])(
  'a broken item or sequence cannot invalidate the last good mapping (%j)', async bytes => {
    getTopicCache().onSuccessfulDecode('people.new', 'person', 'person')
    const answer = resolveCbor(bytes, [PERSON], 'people.new')
    expect(answer.cacheStale).toBe(false)
    expect(answer.decoded.success).toBe(bytes == '\x01\x02')
    expect(await said()).toEqual([])
    expect(resolveCbor(person, [PERSON], 'people.new').fromCache).toBe(true)
  },
)

test('a cyclic rule does not prove a mismatch or prevent trying the next file', async () => {
  const cycle = { name: 'cycle.cddl', content: 'cycle = cycle' }
  const answer = resolveCbor(person, [cycle])
  expect(answer.decoded.validationWarnings[0]).toContain('recursion depth')
  expect(answer.decoded.valid).toBeUndefined()
  expect((await said()).map(entry => entry.body)).toEqual(['CDDL validation incomplete'])
  expect(resolveCbor(person, [cycle, PERSON]).rule).toBe('person')
})

test('a validator stack limit leaves JSON available and the mapping intact', () => {
  getTopicCache().onSuccessfulDecode('people.new', 'person', 'person')
  const validate = vi.spyOn(compileCddl(PERSON.content).compiled, 'validate').mockImplementation(() => {
    throw new RangeError('Maximum call stack size exceeded')
  })
  const { decoded, cacheStale } = resolveCbor(person, [{ ...PERSON }], 'people.new')
  expect(cacheStale).toBe(false)
  expect(decoded.valid).toBeUndefined()
  expect(decoded.validationWarnings[0]).toContain('Processing limit')
  expect(validate).toHaveBeenCalledTimes(1)
  expect(JSON.parse(decoded.dataJson)).toEqual({ name: 'ada', age: 36 })
})

test('probing many rules with embedded CBOR caches byte-string checks per item', () => {
  const files = Array.from({ length: 100 }, (_, i) => prepareCddlSchema({
    name: `e${i}.cddl`, content: `e${i} = [${i}, bstr .cbor uint, * bstr]`,
  }))
  const { payload } = encodeCborPayload("[99, h'01', h'ff']")
  const decodeSpy = vi.spyOn(CBOR, 'fromCBOR')
  const seqSpy = vi.spyOn(CBOR, 'fromCBORSeq')
  const answer = resolveCbor(payload, files)
  expect(answer).toMatchObject({ rule: 'e99', decoded: { valid: true } })
  expect(decodeSpy).not.toHaveBeenCalled()
  // One decode of the outer payload plus one cached check for each byte string across all 100 rules.
  expect(seqSpy).toHaveBeenCalledTimes(3)
})
