import { expect, test } from 'vitest'
import { decodeCborPayload, encodeCborPayload } from '.'
import { checkRoundTrip } from './fixtures/roundTrip'
import { deriveShape, CborField, MAX_FORM_ROWS } from './shape'
import { emptyValue, fromNotation, fromPayload, markedFields, toNotation } from './value'

function fieldOf(rule: string): CborField {
  const { field, error } = deriveShape('m = ' + rule, 'm')
  expect(error, rule).toBeUndefined()
  return field
}

function checkFields(rule: string, text: string, hex?: string) {
  checkRoundTrip(text, 'm = ' + rule, 'm', hex)
}

test('typed fields retain tags, hints, paths and occurrences across groups and generic parameters', () => {
  const field = fieldOf(`{ ~header, data: box<uint>, ? (unit: tstr, scale: int), * tstr => any }
    header = { 1: tdate, ; timestamp
      ; identifier
      id: #6.55799(#6.32(tstr)) }
    box<T> = [x: T, 2*5 T]`)
  expect(field).toMatchObject({ kind: 'map', entries: [
    { key: { kind: 'fixed', value: 1 }, hint: 'timestamp', value: { tags: [0] } },
    { label: 'id', hint: 'identifier', value: { tags: [55799, 32] } },
    { path: '$.data', value: { kind: 'array', entries: [
      { label: 'x', value: { kind: 'number', min: 0 } }, { occur: { min: 2, max: 5 } },
    ] } },
    { label: 'unit', occur: { min: 0, max: 1 } },
    { label: 'scale', occur: { min: 0, max: 1 } },
    { key: { kind: 'open', field: { kind: 'text' } }, occur: { min: 0 } },
  ] })
})

test('a named group keeps its occurrence inside a mixed array', () => {
  for (const readings of ['+ reading', '(+ reading)', '+ (bool / int / float / uint)']) {
    checkFields(`[+ [readings]]\nreadings = ${readings}\nreading = bool / int / float / uint`,
      '[[false,-1,1.0,42]]', '8184f420f93c00182a')
  }
  for (const text of ['[1]', '["x",true]']) checkFields('[g]\ng = (uint)\ng //= (tstr, bool)', text)
  checkFields(`{data:[+ reading], ?meta:{reading}}
    reading = (pair, ?unit:tstr)
    pair = (name:tstr, value:bool/int/float/uint, ?rank:uint)`, '{"data":["temp",1.0,"C","flag",true]}')
  checkFields('[~alias, bool]\nalias = pair\npair = [int, int]', '[1,2,true]')
  checkFields('{properties}\nproperties = * tstr => int', '{"a":1,"b":2}')
})

test('recursive and tagged enum members stay editable as notation', () => {
  expect(fieldOf('{ value: uint, ? next: m }')).toMatchObject({
    entries: [{ label: 'value' }, { value: { kind: 'any', reason: 'recursive' } }],
  })
  const colors = '&g\ng = (1, green: 2)'
  expect(fieldOf(colors)).toMatchObject({ kind: 'enum', options: [{ value: 1 }, { value: 2 }] })
  checkFields(colors, '2')
  checkFields('&g\ng = (x: 1, y: &g)', '1')
  checkFields('&g\ng = (x: #6.1(1), y: #6.1(2))', '1(1)')
})

test('a template, an unknown rule and invalid CDDL cannot create fields', () => {
  expect(deriveShape('box<T> = [T]', 'box').error).toContain('generic')
  expect(deriveShape('m = int', 'missing').error).toContain('missing')
  expect(deriveShape('m = [', 'm').error).toContain('line 1')
})

test('controls resolve parentheses, alias chains and generic range bounds like other types', () => {
  checkFields(`{ answer: uint .eq (42), id: int .eq alias, code: sized<1,5>, data: bstr .size (1..(5)) }
    alias = id
    id = 7
    sized<lo,hi> = tstr .size (lo .. hi)`, `{"answer":42,"id":7,"code":"abc","data":h'0102'}`)
})

test('all constraints must match before selecting a narrower alternative', () => {
  for (const [rule, text] of [
    ['uint .ne 0', '0'],
    ['float .lt 5.0', 'NaN'],
    ['uint .size (1 / 2)', '65536'],
    ['(uint .le 10) .eq 12', '12'],
    ['(uint .le 10) .size 2', '12'],
    ['(int .gt 5) .ge 2', '5'],
    ['(tstr .size 2) .size (1..10)', '"abc"'],
    ['(tstr .regexp "a+") .regexp "[ab]+"', '"b"'],
  ]) {
    const field = fieldOf(`small / any\nsmall = ${rule}`)
    expect(fromNotation(field, text).value, rule).toMatchObject({ option: 1 })
    const inline = fieldOf(`(${rule}) / any`)
    expect(fromNotation(inline, text).value, rule).toMatchObject({ option: 1 })
  }
})

test.each([
  ['box<0> / any\nbox<N> = {v: uint .ne N}', '{"v":0}', 1],
  ['box<0>\nbox<N> = wrap<N>\nwrap<T> = uint .ne T / any', '1', 0],
  ['{? (a: uint, b: bool)} / any', '{"a":1}', 1],
  ['#6.42(uint) .within #6.42(uint) / any', '42(1)', 0],
  ['{n: biguint .gt 1} / any', '{"n":18446744073709551616}', 0],
  // Library limitation: map matching is greedy in declared entry order, so tstr => any takes "a" first.
  ['row / any\nrow = {tstr => any, * tstr => uint}', '{"a":1,"b":"x"}', 1],
])('Text and wire bytes select the same alternative for %s', (rule, text, option) => {
  const field = fieldOf(rule)
  const { payload } = encodeCborPayload(text)
  for (const read of [fromNotation(field, text), fromPayload(field, payload)]) {
    expect(read.value, read.error).toMatchObject({ kind: 'choice', option })
    expect(encodeCborPayload(toNotation(field, read.value).text).payload).toBe(payload)
  }
})

test('controls assign overlapping entries to the right row in arrays and maps', () => {
  const tuple = fieldOf('[* #6.42(uint .ne 0), ? #6.42(uint)]')
  expect(fromNotation(tuple, '[42(1),42(0)]').value).toMatchObject({ rows: [{ entry: 0 }, { entry: 1 }] })
  const map = fieldOf('table<uint .ne 0>\ntable<K> = {K => bool, uint => bool}')
  expect(fromNotation(map, '{0:true,1:false}').value).toMatchObject({ rows: [{ entry: 1 }, { entry: 0 }] })
})

test('defaults describe omitted members and cannot be sent as explicit values', () => {
  const rule = '{ kind: "event", mode: "on" / "off", count: uint .default 5, ? extra: tstr .default "" }'
  const field = fieldOf(rule)
  expect(toNotation(field, emptyValue(field)).errors).toMatchObject([{ path: '$.count', kind: 'missing' }])
  const draft = fromNotation(field, '{"kind":"event","mode":"on","count":5}').value
  expect(toNotation(field, draft).text).toBeUndefined()
  checkFields(rule, '{"kind":"event","mode":"on","count":6}')
  expect(toNotation(fieldOf('[2*4 uint]'), { kind: 'rows', rows: [] }).errors).toMatchObject([{ kind: 'missing' }])
})

test('a draft distinguishes missing fields from invalid values and clears its outgoing text', () => {
  const field = fieldOf('{ id: 1...10, code: tstr .size 3, label: tstr .regexp "^[a-z]+$" }')
  const blank = toNotation(field, emptyValue(field))
  expect(blank.text).toBeUndefined()
  expect(blank.errors.map(e => e.kind)).toEqual(['missing', 'missing', 'missing'])
  expect(markedFields(blank.errors).size).toBe(0)
  const draft = fromNotation(field, '{"id":10,"code":"éé","label":"A1"}').value
  expect(toNotation(field, draft).errors).toMatchObject([
    { path: '$.id', message: expect.stringContaining('1...10') },
    { path: '$.code', message: expect.stringContaining('size 4') },
    { path: '$.label', message: expect.stringContaining('^[a-z]+$') },
  ])
})

test('byte encodings agree on UTF-8 and reject incomplete or malformed hex', () => {
  const field = fieldOf('bstr .size (1...4)')
  for (const [encoding, text] of [['hex', 'c3 a9'], ['utf8', 'é'], ['base64', 'w6k=']] as const) {
    const draft = toNotation(field, { kind: 'scalar', text, encoding })
    expect(encodeCborPayload(draft.text).payload).toBe('\x42\xc3\xa9')
  }
  for (const text of ['a', 'gg', '00010203']) {
    expect(toNotation(field, { kind: 'scalar', text }).errors[0].kind).toBe('invalid')
  }
})

test('integer bounds and bignums retain digits beyond Number precision', () => {
  const value = { kind: 'scalar' as const, text: '9007199254740997' }
  expect(toNotation(fieldOf('biguint'), value).text).toBe("2(h'20000000000005')")
  for (const rule of ['uint .le 9007199254740996', 'uint .lt 9007199254740997', '9007199254740995...9007199254740997']) {
    const field = fieldOf(rule)
    expect(toNotation(field, { kind: 'scalar', text: '9007199254740996' }).errors, rule).toEqual([])
    expect(toNotation(field, value).errors, rule).toMatchObject([{ kind: 'invalid' }])
  }
  expect(toNotation(fieldOf('uint .size 8'), { kind: 'scalar', text: '18446744073709551616' }).errors)
    .toMatchObject([{ kind: 'invalid' }])
  checkFields('[-18446744073709551617..0, 0..18446744073709551616]', '[-18446744073709551617, 18446744073709551616]')
  checkFields('[biguint, tstr .ne "bad"]', `[2(h'01'),"ok"]`)
  checkFields('[unsigned, integer, bignint, bigint]', "[2(h'0001'),2(h'01'),3(h'00'),3(h'010000000000000000')]")
  checkFields('#6.2(bstr .size 10)', "2(h'00010000000000000000')")
  checkFields('#6.55799(biguint .gt 1)', "55799(2_2(h'00010000000000000000'_1))", 'd9d9f7da0000000259000a00010000000000000000')
  checkFields('bignint', "3((_ h'01', h'0000000000000000'))", 'c35f4101480000000000000000ff')
  checkFields('[18446744073709551616, -18446744073709551617 / 1, 0.0]',
    "[18446744073709551616, 3_2(h'00010000000000000000'), -0.0]")
  checkFields('biguint .eq 18446744073709551616', "2(h'00010000000000000000')")
  checkFields('{(biguint .eq 18446744073709551616) => uint}', "{2(h'00010000000000000000'):1}")
})

test('tag 24 keeps the original embedded bytes for display, size checks and sending', () => {
  const text = "24(h'c24a00010000000000000000')"
  const payload = checkRoundTrip(text, 'm = #6.24(bstr .size 12)', 'm', 'd8184cc24a00010000000000000000')
  expect(JSON.parse(decodeCborPayload(payload).dataJson)).toEqual({ tag: 24, value: "h'c24a00010000000000000000'" })
  checkFields('[bstr .cbor uint, bstr]', "[h'01',h'ff']")
  checkFields('#6.24(bstr)', "24((_ h'61', h'61'))", 'd8185f41614161ff')
  for (const bad of ["24(h'ff')", "24((_ h'ff'))", "24((_ h'00', h'01'))", "24(1)"]) {
    expect(encodeCborPayload(bad).success, bad).toBe(false)
  }
})

test('epoch tags, NaN payloads and non-preferred widths survive diagnostic round-trips', () => {
  const epoch = '[1(1.0), 1(-0.0), 1(1e-10), 1(18446744073709551615)]'
  const epochHex = '84c1f93c00c1f98000c1fb3ddb7cdfd9d7bdbbc11bffffffffffffffff'
  checkFields('[+ time]', epoch, epochHex)
  checkFields('any', epoch, epochHex)
  checkFields('#6.1(float16)', "1(float'7e01')", 'c1f97e01')
  checkFields('{ readings: [float16, float32, float64], raw: any }',
    `{"readings":[float'7e01', float'ffc00001', float'7ff8000000001234'], "raw":24(<<float'7c01'>>)}`,
    'a26872656164696e677383f97e01faffc00001fb7ff800000000123463726177d81843f97c01')
  checkFields('#6.55799(#6.999({a: [1, 2 / 3]}))',
    '55799_2(999_2({_0 "a"_0: [_0 1_0, 2_0]}))', 'da0000d9f7da000003e7b801780161980218011802')
})

test('an array can grow past its original one-byte length', () => {
  const field = fieldOf('[* uint]')
  const { value } = fromPayload(field, '\x98\x01\x00')
  if (value.kind != 'rows') throw new Error('Expected an array')
  value.rows = Array(256).fill(value.rows[0])
  expect(encodeCborPayload(toNotation(field, value).text).payload).toBe('\x99\x01\x00' + '\x00'.repeat(256))
})

test('fixed and open keys keep their values and CBOR key widths', () => {
  checkFields('{code => bool}\ncode = 5', "{e'code':true}", 'a105f5')
  const anyField = fieldOf('any\ncode = 5')
  for (const ref of ["e'code'", 'e`code`']) {
    expect(toNotation(anyField, { kind: 'scalar', text: ref })).toEqual({ text: '5', errors: [] })
  }
  checkFields('{? 1: tstr, * any => uint}', "{2(h'01'):2}")
  checkFields("{? #6.2(h'010000000000000000') => tstr, * any => uint}", "{2(h'00010000000000000000'):2}")
  checkFields('{#6.42(&g) => uint}\ng = (a: 1)', '{42(1):2}', 'a1d82a0102')
  const field = fieldOf('{ name: tstr, * tstr => uint }')
  const source = { name: 'ada', hits: 3, misses: 1 }
  const { value } = fromNotation(field, JSON.stringify(source))
  expect(value).toMatchObject({ rows: [{ entry: 0 }, { entry: 1, key: { text: 'hits' } }, { entry: 1 }] })
  expect(JSON.parse(toNotation(field, value).text)).toEqual(source)
  checkFields(`{1: uint, 1.0 => tstr, "1": bool, h'01' => tstr, 9007199254740993: bool}`,
    `{1:1, 1.0_3:"a", "1":true, h'01':"x", 9007199254740993:false}`)
  checkFields('[#4, #5]', '[[1.0_3,false],{1:"a",2:undefined}]')
})

test('choices respect regex anchors, named enums and declared numeric types', () => {
  expect(fromNotation(fieldOf('tstr .regexp "a|c" / tstr .regexp "b.r"'), '"bar"').value).toMatchObject({ option: 1 })
  const levels = fieldOf('&levels / uint\nlevels = (low: 1)\nlevels //= (high: 2, urgent: 4)')
  expect(fromNotation(levels, '2').value).toMatchObject({ option: 0, value: { kind: 'enum', index: 1 } })
  expect(fromNotation(levels, '3').value).toMatchObject({ option: 1, value: { kind: 'scalar', text: '3' } })
  for (const types of [['bool', 'int', 'float', 'uint'], ['float', 'uint', 'int', 'bool']]) {
    const field = fieldOf(types.join(' / '))
    for (const [type, text] of Object.entries({ bool: 'true', int: '-1', float: '2.0', uint: '2' })) {
      expect(fromNotation(field, text).value).toMatchObject({ kind: 'choice', option: types.indexOf(type) })
    }
  }
  checkFields('[float16-32, float32-64, 1.0 / 2.0]', '[1.0_2,1.0_3,2.0_3]')
})

test('a wide schema counts populated rows independently of type references', () => {
  const size = MAX_FORM_ROWS
  const explicit = fieldOf('[' + Array(size).fill('uint').join(',') + ']')
  const optional = fieldOf('{' + Array.from({ length: size }, (_, i) => `? k${i}: uint`).join(',') + '}')
  expect(fromNotation(explicit, JSON.stringify(Array(size).fill(1))).error).toBeUndefined()
  expect(fromNotation(optional, '{}').value).toMatchObject({ rows: [] })
  const full = Object.fromEntries(Array.from({ length: size }, (_, i) => [`k${i}`, i]))
  expect(fromNotation(optional, JSON.stringify(full)).error).toBeUndefined()
})

test('Fields preserves wire order when mapping fixed keys and open alternatives', () => {
  const schema = '{? (a: uint // b: tstr), * tstr => uint}'
  for (const text of ['{"a":1,"b":"hi"}', '{"b":"hi","a":1}']) {
    checkFields(schema, text)
    checkFields('{? lookup, ? a: uint}\nlookup = tstr => any', text)
  }
  checkFields('{? (a: uint // b: tstr), + tstr => uint}', '{"a":1}')

  const cut = fieldOf('{? x: int, * tstr => any} / {x: tstr}')
  expect(fromNotation(cut, '{"x":"abc"}').value).toMatchObject({ option: 1 })
})

test('repeated map alternatives keep the outer occurrence for every member', () => {
  const group = '(tstr => int, uint => tstr // bstr => bool)'
  checkFields(`{* ${group}}`, '{"a":1,0:"xy","b":2,1:"ab"}')
  checkFields(`{1*2 ${group}}`, "{h'01':true,h'02':false}")
  checkFields('{? (2*3 tstr => uint // bstr => bool)}', '{"a":1,"b":2}')
})

test('inline group expansion is bounded even when every field is optional', () => {
  const groups = ['g0 = (? uint, ? tstr)']
  for (let i = 0; i < 14; i++) groups.push(`g${i + 1} = (g${i}, g${i})`)
  expect(deriveShape('m = [g14]\n' + groups.join('\n'), 'm').error).toContain('Use Text')
})

test('repeated optional controls and menus count even in a form without populated members', () => {
  const keys = Array.from({ length: 64 }, (_, i) => `? k${i}: uint`)
  const field = fieldOf(`[64*64 {${keys.join(',')}}]`)
  expect(fromNotation(field, '').error).toContain('Use Text')
  const text = JSON.stringify(Array(64).fill({}))
  expect(fromNotation(field, text).error).toContain('Use Text')
  expect(fromPayload(field, encodeCborPayload(text).payload).error).toBeUndefined()
  expect(fromNotation(fieldOf('[512*512 (bool / int / float / uint)]'), '').error).toContain('Use Text')
})

test('empty repetitions and unused alternatives do not expand their children', () => {
  const large = `[${MAX_FORM_ROWS}*${MAX_FORM_ROWS} bool]`
  checkFields(`[* ${large}]`, '[]')
  checkFields(`[${large}] / bool`, 'true')
})

test('caps imported rows across nested arrays without replacing rejected data with defaults', () => {
  const field = fieldOf('[* [* (bool / int / float / uint)]]')
  const values = '\x00'.repeat(MAX_FORM_ROWS / 2 - 1)
  const start = `\x82\x9f${values}\xff\x9f${values}`
  expect(fromPayload(field, start + '\xff').error).toBeUndefined()
  expect(fromPayload(field, start + '\xf4\xff')).toEqual({ error: expect.stringContaining('Use Text') })
  expect(fromPayload(field, start)).toEqual({ error: expect.any(String) })

  // A pair contributes three rows, including its group.
  const pairs = fieldOf('[+ (uint, bool)]')
  const batch = Array(Math.floor(MAX_FORM_ROWS / 3)).fill([1, true]).flat()
  expect(fromNotation(pairs, JSON.stringify(batch)).error).toBeUndefined()
  expect(fromNotation(pairs, JSON.stringify([...batch, 1, true])).error).toContain('Use Text')
})

test.each([
  ['float', '-0', 'f98000'], ['float', '-0.0e-500', 'f98000'],
  ['float', '3', 'f94200'], ['float32', '1.5', 'fa3fc00000'], ['float64', '1', 'fb3ff0000000000000'],
  ['uint', '18446744073709551615', '1bffffffffffffffff'],
  ['int', '-18446744073709551616', '3bffffffffffffffff'],
  ['integer', '18446744073709551616', 'c249010000000000000000'],
  ['biguint', '1', 'c24101'], ['bignint', '-257', 'c3420100'],
])('encodes typed %s input %s without an imported type hint', (rule, text, hex) => {
  const field = fieldOf(rule)
  const value = { kind: 'scalar' as const, text }
  const payload = Buffer.from(hex, 'hex').toString('latin1')
  expect(encodeCborPayload(toNotation(field, value).text).payload).toBe(payload)
})

test('number fields preserve exact integer/decimal literals and reject lossy floats', () => {
  const numberField = fieldOf('number')
  for (const text of ['0x20000000000001', '-0x2a', '0b101', '0o77']) {
    const written = toNotation(numberField, { kind: 'scalar', text })
    expect(written.errors, text).toEqual([])
    expect(encodeCborPayload(written.text).payload, text).toBe(encodeCborPayload(text).payload)
  }
  checkFields('float16', '5.9604644775390625e-8', 'f90001')
  checkFields('float32', '0.100000001490116119384765625_2', 'fa3dcccccd')
  checkFields('float64', '1000000000000000128.0', 'fb43abc16d674ec801')
  const float64 = fieldOf('float64')
  for (const text of [
    '9007199254740993', '0x20000000000001', '9007199254740993.0', '9.007199254740993e15',
    '1000000000000000100.0', '100000000000000000000000.0', '-1e500', '-0.01e-400',
  ]) {
    const result = toNotation(float64, { kind: 'scalar', text })
    expect(result.text, text).toBeUndefined()
    expect(result.errors, text).toMatchObject([{ kind: 'invalid' }])
  }
})

test('an overflowing int or uint cannot silently become a tagged bignum', () => {
  const field = fieldOf('{ first: int, last: uint }')
  const draft = emptyValue(field)
  if (draft.kind != 'rows') throw new Error('Expected a map')
  draft.rows[0].value = { kind: 'scalar', text: '-18446744073709551617' }
  draft.rows[1].value = { kind: 'scalar', text: '18446744073709551616' }
  const { text, errors } = toNotation(field, draft)
  expect(text).toBeUndefined()
  expect(errors).toMatchObject([
    { path: '$.first', kind: 'invalid', message: expect.stringContaining('int') },
    { path: '$.last', kind: 'invalid', message: expect.stringContaining('uint') },
  ])
})

test.each([
  ['[* bool] / [* int] / [* float] / [* uint]', '[[true,false],[-2],[1.0,2.5],[0,1]]'],
  ['[0, bool] / [1, int] / [2, float] / [3, uint]', '[[0,true],[1,-2],[2,1.0],[3,3]]'],
  ['bstr .size 1 / bstr .size 2 / #6.999(bstr)', "[h'00',h'dead',999(h'ff')]"],
  ['{k: "a", v: [* bool]} / {k: "b", v: [* int / float]}', '[{"k":"b","v":[1.0,-2]}]'],
  ['#6.998(int) / #6.996(uint)', '[998(-1),996(3)]'],
  ['#6.1(1) / #6.1(2)', '[1(2),1(1)]'],
  ['{a: uint, ? (b: bool, c: [+ float] // d: uint)}', '[{"b":false,"a":1,"c":[2.0,3.0]},{"a":2,"d":0}]'],
  ['{id: uint, ? (v: float, name: tstr // v: bool, data: bstr)}', `[{"id":0,"v":false,"data":h'ff'}]`],
])('matches alternatives by their contents in %s', (choice, text) => {
  checkFields(`[* row]\nrow = ${choice}`, text)
})

// Adapted from the NATS accountz, jsz and ORDERS stream JSON examples.
// https://github.com/nats-io/nats.docs/tree/master/running-a-nats-service/nats_admin
const sample = '\nv = bool / int / float / uint'
test('keeps nested consumer replicas alongside text and numeric fields', () => {
  checkFields(
    `{ account_details: [* { name: tstr, ? stream_detail: [* { consumer_detail: [* consumer] }] }] }
     consumer = { * tstr => tstr, * tstr => v, * tstr => { name: tstr, replicas: [* replica] } }
     replica = { name: tstr, current: v, active: v }` + sample,
    `{"account_details":[{"name":"empty"},{"name":"ACC","stream_detail":[{"consumer_detail":[{
      "name":"my-consumer-replicated","num_pending":1,"cluster":{"name":"cluster_name",
      "replicas":[{"name":"server_5500","current":false,"active":2933232000}]},"num_waiting":0
    }]}]}]}`,
  )
})

test('preserves inner and outer occurrences when expanding groups', () => {
  checkFields('[? (2*3 uint), bool]', '[1,2,true]')
  checkFields('[+ (2*3 uint)]', '[1,2,3,4]')
  checkFields('{? (* tstr => uint)}', '{"a":1,"b":2}')
  checkFields('[+ (reading)]\nreading = (uint, bool)', '[1,true,2,false]')
  checkFields(
    '[+ [+ (id: uint, value: v, ? history: [* v])]]' + sample,
    '[[0,true,[-1,0.8333333333333334,42],1,false,2,-1,[0.5,2933232000]]]',
  )
})

test('array group matching handles bounded suffixes, optional units and variable prefixes', () => {
  const field = fieldOf('[1*32 (uint, ? uint), 15*15 uint, bool]')
  const complete = [...Array(16).fill(1), true]
  const draft = fromNotation(field, JSON.stringify(complete))
  expect(draft.error).toBeUndefined()
  expect(JSON.parse(toNotation(field, draft.value).text)).toEqual(complete)
  checkFields('[* (name: tstr, value: v, ? unit: tstr)]' + sample, '["subs",-1,"max_age",31536000000000000,"ns","wildcards",true]')
  checkFields('[+ [* v, float, ? uint]]' + sample, '[[true,-1,0.8333333333333334,42],[false,-1,0.5]]')
})

test('reports invalid array groups and extra container entries instead of truncating', () => {
  const field = fieldOf('[* (name: tstr, value: v)]' + sample)
  expect(fromNotation(field, '["subs",-1,"wildcards"]').error).toMatch(/group/)
  const ambiguous = fieldOf('[1*512 (uint, ? uint), bool]')
  const missingBool = (length: number) => fromNotation(ambiguous, JSON.stringify(Array(length).fill(1))).error
  expect(missingBool(32)).toContain('do not match')
  expect(missingBool(512)).toContain('Use Text')
  expect(fromNotation(fieldOf('[uint]'), '[1,2]').error).toMatch(/more items/)
  expect(fromNotation(fieldOf('{a: uint}'), '{"a":1,"b":true}').error).toMatch(/keys/)
})
