import { expect, test, vi } from 'vitest'
import { CborMap } from '@cbortech/cbor/ast'
import {
  binaryStringToBytes, bytesToBinaryString, checkCborPayload, decodeAndValidateCbor, decodeCborPayload,
  encodeCborPayload, getRulesFromSchema, parseNotation, prepareCddlSchema, toCborNotation, validateCborPayload,
} from '.'

const schema = {
  id: 'telemetry/packet', name: 'telemetry/packet.cddl',
  content: 'point = uint\npacket = [* pair]\npair = (id: point, data: box<tstr>)\nbox<T> = [T]',
}

test('the binary string transport preserves every byte, including invalid UTF-8', () => {
  const bytes = Uint8Array.from({ length: 256 }, (_, i) => i)
  const payload = bytesToBinaryString(bytes)
  expect(payload).toHaveLength(bytes.length)
  expect(binaryStringToBytes(payload)).toEqual(bytes)
})

test('JSON retains each tag around text, arrays and bytes, including 64-bit tag numbers', () => {
  const text = `[_ 55799(32("https://example.test/a")), {(_ "a","b"):999(1000([1]))},
    18446744073709551615(999(h'00ff')), 55799(2(h'010000000000000000')), 3(h'00010000000000000000')]`
  const { payload } = encodeCborPayload(text)
  expect(JSON.parse(decodeCborPayload(payload).dataJson)).toEqual([
    { tag: 55799, value: { tag: 32, value: 'https://example.test/a' } },
    { ab: { tag: 999, value: { tag: 1000, value: [1] } } },
    { tag: '18446744073709551615', value: { tag: 999, value: "h'00ff'" } },
    { tag: 55799, value: { tag: 2, value: "h'010000000000000000'" } },
    { tag: 3, value: "h'00010000000000000000'" },
  ])
})

test('numeric tags stay literal even when they have a special diagnostic meaning', () => {
  const schema = { name: 'm', content: 'm = [uint, uint]' }
  expect(encodeCborPayload('[1,888(null)]', schema, 'm').success).toBe(false)
  expect(validateCborPayload(parseNotation('[1,...]'), schema, 'm').valid).toBe(false)
  const big = parseNotation("2(h'010000000000000000')")
  expect(validateCborPayload(big, { ...schema, content: 'm = biguint .gt 1' }, 'm').valid).toBe(true)
  expect(encodeCborPayload('[1,888(null)]', { ...schema, content: 'm = [uint, #6.888(null)]' }, 'm').success).toBe(true)
  expect(encodeCborPayload("badprefix'abc'").error).toContain('unknown app-string')
  expect(encodeCborPayload("999(h'616263')").success).toBe(true)
})

test('JSON shows the exact decimal spelling of large integer floats', () => {
  const { payload } = encodeCborPayload('[1000000000000000128.0, -1000000000000000128.0]')
  expect(JSON.parse(decodeCborPayload(payload).dataJson)).toEqual(['1000000000000000128.0', '-1000000000000000128.0'])
})

test('map keys with the same JSON spelling stay distinct and retain their order', () => {
  const { payload } = encodeCborPayload('{1: true, "1": undefined, 1.0: false, 999(1): "tagged"}')
  expect(JSON.parse(decodeCborPayload(payload).dataJson)).toEqual([
    [1, true], ['1', null], [1, false], [{ tag: 999, value: 1 }, 'tagged'],
  ])
})

test('probing scalar rules never re-encodes keys for an unrelated open map', () => {
  const file = { name: 'm', content: 'n = uint\nm = {id: uint, * tstr => any}' }
  const map = parseNotation('{"id":1,"key":2}') as CborMap
  const encode = vi.spyOn(map.entries[0][0], 'toCBOR')
  expect(validateCborPayload(map, file, 'n').valid).toBe(false)
  expect(validateCborPayload(map, file, 'm').valid).toBe(true)
  expect(encode).not.toHaveBeenCalled()
})

test('unwrapping a map into a tuple preserves the declared order', () => {
  const table = { name: 'm', content: 'm = [~table]\ntable = {tstr => uint, x: tstr}' }
  expect(encodeCborPayload('[1,"abc"]', table, 'm').success).toBe(true)
  expect(encodeCborPayload('["abc",1]', table, 'm').success).toBe(false)

  const repeated = { name: 'm', content: 'm = [~table]\ntable = {* tstr => any, x: tstr}' }
  expect(encodeCborPayload('{"x":1}', repeated, 'table').success).toBe(false)
  expect(encodeCborPayload('[1,2,"abc"]', repeated, 'm').success).toBe(true)
  expect(encodeCborPayload('["abc",1,2]', repeated, 'm').success).toBe(false)
})

test('map validation uses the declared key order, including greedy wildcards', () => {
  const schema = { name: 'm', content: 'm = {id: tstr, * tstr => any}' }
  const data = Object.fromEntries(Array.from({ length: 2048 }, (_, i) => [i, i]))
  const text = JSON.stringify({ ...data, id: 'ok' })
  expect(encodeCborPayload(text, schema, 'm').success).toBe(true)
  expect(encodeCborPayload('{"id":1}', schema, 'm').success).toBe(false)

  // A wildcard consumes the key before the library reaches the required member.
  const greedy = { ...schema, content: 'm = {* tstr => any, id: tstr}' }
  expect(encodeCborPayload(text, greedy, 'm').validationErrors[0]).toContain("missing required entry 'id'")
})

test('unreliable library matches cannot authorize a write or a match badge', () => {
  for (const [content, text] of [
    ['m = {inner: row}\nrow = {? (a: tstr // c: uint), ? tstr => uint}', '{"inner":{"a":"v","b":2,"c":3}}'],
    ['m = {? (a: tstr), ? tstr => uint}', '{"a":"v","b":2,"c":3}'],
    ['m = {? g, ? tstr => uint}\ng = (a: tstr // c: uint)', '{"a":"v","b":2,"c":3}'],
    ['m = {? (a: tstr // c: uint), 0*1 tstr => uint}', '{"a":"v","b":2,"c":3}'],
    ['m = {? (a: tstr), b: uint}', '{"a":"v","b":1}'],
    ['m = {? (a: tstr), ? 0.0: uint}', '{"a":"x",0.0:1,-0.0:2}'],
    ['m = {? (a: tstr), ? 18446744073709551616: uint}', "{\"a\":\"x\",2(h'010000000000000000'):1,2(h'00010000000000000000'):2}"],
    ['m = bstr .cbor [any, uint]', "h'82d81800d90378f6'"],
    ['m = bstr .cbor (bstr .cbor uint)', "h'44d90378f6'"],
    ['m = bstr .cborseq [bstr .cborseq [uint]]', "h'44d90378f6'"],
    ['m = [bstr .cbor uint, [* bstr .cbor uint]]', "[h'01',[h'd90378f6']]"],
    ["m = bstr .cbor #6.24(h'c1f97e00')", "h'd81844c1f9fe01'"],
    ['m = bstr .cbor #6.24(bstr .size 11)', "h'd8184cc24a00010000000000000000'"],
    ['m = bstr .cbor #6.24(bstr .size 12)', "h'd8184cc24a00010000000000000000'"],
    ['m = bstr .cbor encoded-cbor', "h'd8185fff'"],
    ['m = bstr .cbor encoded-cbor', "h'd8185f41ffff'"],
    ['m = bstr .cborseq [encoded-cbor]', "h'd8185f41ffff'"],
    ['m = biguint .ne 18446744073709551616', "2((_ h'01', h'0000000000000000'))"],
    ['m = biguint .ne 1', "2(h'01')"],
    ['m = biguint .default 1', "2(h'01')"],
    ['m = biguint .gt 1', "2(h'02')"],
    ['m = g<biguint>\ng<uint> = uint .ne 1', "2(h'01')"],
    ['m = int .ne 1\nuint = biguint', "2(h'01')"],
    ['m = uint .le 9007199254740992.0', '9007199254740993'],
    ['m = biguint .le 18446744073709551616.0', '18446744073709551617'],
    ['m = bstr .cbor (biguint .ne 1)', "h'c24101'"],
  ]) {
    const schema = { name: 'm', content }
    const { payload } = encodeCborPayload(text)
    const sent = encodeCborPayload(text, schema, 'm')
    expect(sent.error, content).toContain('Cannot validate')
    expect(sent.payload).toBeUndefined()
    expect(checkCborPayload(payload, schema, 'm')).toEqual(sent)
    expect(decodeAndValidateCbor(payload, schema, 'm')).toMatchObject({
      success: true, valid: undefined, validationWarnings: [sent.error],
    })
  }
})

test('supported opaque bytes, numeric siblings, definite bignums and e-refs stay accepted', () => {
  for (const [content, text] of [
    ['m = uint / {? (a: tstr // c: uint), ? tstr => uint}', '1'],
    ['m = {g}\ng = (a: uint, ? g)', '{"a":1}'],
    ['m = bstr / (bstr .cbor uint)', "h'ff'"],
    ['m = [bstr .cbor uint, * bstr]', "[h'01',h'ff']"],
    ['m = [bstr .cbor uint, biguint .gt 1]', "[h'01',18446744073709551616]"],
    ['m = ' + 'bstr .cbor ('.repeat(10) + 'uint' + ')'.repeat(10), "h'49484746454443424101'"],
    ['m = [biguint, tstr .ne "bad"]', `[2(h'01'),"ok"]`],
    ['m = [#6.2(bstr .size 10), biguint .gt 1]', "[2(h'00010000000000000000'),2(h'00010000000000000000')]"],
    ['m = {code => biguint .gt 1}\ncode = 5', "{e'code':2(h'010000000000000000')}"],
    ['m = {code => #6.2(bstr .size 10)}\ncode = 5', "{e'code':2(h'00010000000000000000')}"],
    ['m = {code => bool}\ncode = 5', "{e`code`:true}"],
  ]) {
    const schema = { name: 'm', content }
    const sent = encodeCborPayload(text, schema, 'm')
    expect(sent.error, content).toBeUndefined()
    expect(sent.success, content).toBe(true)
    expect(checkCborPayload(sent.payload, schema, 'm')).toEqual(sent)
    expect(decodeAndValidateCbor(sent.payload, schema, 'm')).toMatchObject({ success: true, valid: true })
  }
  const dag = ['m = {g16}', 'g0 = (a: uint,)', ...Array.from({ length: 16 }, (_, i) => `g${i + 1} = (g${i}, g${i})`)].join('\n')
  expect(validateCborPayload('\x00', { name: 'dag', content: dag }, 'm').valid).toBe(false)
  const definite = { name: 'm', content: 'm = biguint .ne 18446744073709551616' }
  expect(encodeCborPayload("2(h'010000000000000000')", definite, 'm').validationErrors).toHaveLength(1)
  const badRef = { name: 'm', content: 'm = {code => uint}\ncode = 5' }
  expect(encodeCborPayload("{e'code':true}", badRef, 'm').validationErrors[0]).toContain('unsigned integer')
})

test('a CBOR sequence is readable but cannot be validated or sent as a single array', () => {
  const result = decodeAndValidateCbor('\x01\xd8\x20\x61a', schema, 'packet')
  expect(JSON.parse(result.dataJson)).toEqual([1, { tag: 32, value: 'a' }])
  expect(result.valid).toBeUndefined()
  expect(result.validationWarnings[0]).toContain('single CBOR item')
  for (const sequence of ['\x01\xd8\x20\x61a', '\x61a\x61b', '\x41\x00\x41\x01']) {
    const text = toCborNotation(sequence)
    expect(encodeCborPayload(text).error, text).toContain('single CBOR item')
  }
})

test('an empty document, truncated input and unreadable diagnostic notation have separate outcomes', () => {
  expect(decodeCborPayload('')).toEqual({ success: true, dataJson: '' })
  const broken = decodeAndValidateCbor('\x9f\x01', schema, 'packet')
  expect(broken.error).toContain('CBOR decode failed')
  expect(broken.valid).toBeUndefined()
  expect(validateCborPayload('\x9f\x01', schema, 'packet').valid).toBe(false)
  for (const text of ['/comment only/', '1,', '[simple(31)]', '{"bad":simple(25)}']) {
    expect(encodeCborPayload(text), text).toMatchObject({ success: false, error: expect.stringContaining('CBOR encode failed') })
  }
})

test('the picker prefers the filename and excludes generic templates and named groups', () => {
  expect(getRulesFromSchema(schema)).toEqual(['packet', 'point'])
  const wrapped = prepareCddlSchema({ name: 'item.cddl', content: 'item = (uint / tstr)\nitems = + item\ng = (uint)\ng //= (tstr)' })
  expect(getRulesFromSchema(wrapped)).toEqual(['item'])
  expect(encodeCborPayload('"ok"', wrapped, 'item').success).toBe(true)
  const { payload } = encodeCborPayload('[1, ["ok"]]', schema, 'packet')
  expect(decodeAndValidateCbor(payload, schema, 'packet')).toMatchObject({
    success: true, valid: true, schemaUsed: schema.id, rule: 'packet', data: [1, ['ok']],
  })
  expect(validateCborPayload(payload, schema, 'missing').errors[0]).toContain("'missing' is not defined")
})

test('a file error prevents selection and validation even when old content is available', () => {
  const stale = { ...schema, error: 'read failed' }
  expect(getRulesFromSchema(stale)).toEqual([])
  expect(validateCborPayload('\x01', stale, 'point')).toEqual({ valid: false, errors: ['read failed'] })
})

test('a CDDL syntax error survives file preparation, rule discovery and validation', () => {
  const broken = prepareCddlSchema({ name: 'bad.cddl', content: 'bad = {\n  id: ]' })
  expect(broken.error).toMatch(/line 2, column/)
  expect(getRulesFromSchema(broken)).toEqual([])
  expect(validateCborPayload('\x01', broken, 'bad').errors[0]).toContain('line 2')
})
