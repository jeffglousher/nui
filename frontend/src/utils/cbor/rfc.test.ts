// Offline sources and adaptations are documented in fixtures/README.md.
import { describe, expect, test } from 'vitest'
import { MSG_FORMAT, toPayload } from '../editor'
import { compileCddl, decodeAndValidateCbor, decodeCborPayload, encodeCborPayload, toCborNotation, validateCborPayload } from '.'
import { deriveShape } from './shape'
import { fromNotation } from './value'
import { checkRoundTrip as check } from './fixtures/roundTrip'
import appendix from './fixtures/appendix-a.json'
import examples from './fixtures/cddl-examples.json'
import ruby from './fixtures/ruby-cddl.json'
import ietf from './fixtures/ietf.json'

describe('CBOR Appendix A', () => {
  // Use each published encoding, including non-preferred widths, as the oracle.
  const types = [...new Set(appendix.map(v => v.type))]
  test.each(types)('%s encodings', type => {
    for (const { hex, cbor, text, json, roundtrip } of appendix.filter(v => v.type == type)) {
      const bytes = Buffer.from(cbor, 'base64')
      expect(bytes.toString('hex'), text).toBe(hex)
      const payload = bytes.toString('latin1')
      const decoded = decodeCborPayload(payload)
      // RFC 8949 §3.3 reserves this legacy RFC 7049 simple value.
      if (hex == 'f818') {
        expect(decoded.success).toBe(false)
        expect(toPayload(text, MSG_FORMAT.CBOR).error).toContain('simple value 24')
        continue
      }
      expect(JSON.parse(decoded.dataJson), hex).toEqual(json)
      // The wire notation preserves widths and chunks. Check the published
      // spelling separately only when it exercises a different input.
      const notation = toCborNotation(payload)
      check(notation, 'item = ' + type, 'item', hex)
      if (text == notation) continue

      const sent = toPayload(text, MSG_FORMAT.CBOR)
      expect(sent.error, hex).toBeUndefined()
      if (roundtrip) expect(sent.payload, hex).toBe(payload)
      else expect(JSON.parse(decodeCborPayload(sent.payload).dataJson), hex).toEqual(json)
    }
  })
})

describe('cbor-wg/cddl examples', () => {
  test('both reputation schemas require half precision', () => {
    const { schemas, text } = examples.reputon
    for (const content of schemas) {
      const result = encodeCborPayload(text, { name: 'reputon', content }, 'reputation-object')
      expect(result.validationErrors[0]).toContain('rating')
      check(text, content.replace(/float16/g, 'float64'), 'reputation-object')
      const sample = JSON.parse(text)
      for (const record of sample.reputons) {
        for (const key of ['rating', 'confidence', 'normal-rating']) if (key in record) record[key] = 0.5
      }
      check(JSON.stringify(sample), content, 'reputation-object')
    }
  })

  test('JCR figure 2, two coordinate records', () => {
    check(examples.locations.text, examples.locations.schema, 'root')
  })

  test('JCR figures 4 and 5 use ~uri but the diagnostic example includes tag 32', () => {
    const { schemas, text } = examples.image
    for (const content of schemas) {
      const result = encodeCborPayload(text, { name: 'image', content }, 'root')
      expect(result.validationErrors[0]).toContain('Url')
      expect(fromNotation(deriveShape(content, 'root').field, text).error).toContain('Url')
      check(text.replace('32("scrog")', '"scrog"'), content, 'root')
      check(text, content.replace('~uri', 'uri'), 'root')
    }
  })
})

// Compare the original Ruby assertions with the validator on actual CBOR bytes.
// Keep disagreement visible in both directions when either implementation changes.
const unrelated = '{"one":1,"two":2,"uno":1,"due":2}'
const tagged = 'expected a tagged item'
const differences: Record<string, Record<string, string | true>> = {
  // Ruby accepts ordinary integers as bignums. The CBOR rules require tags 2/3.
  bignum: { 1: tagged, 0: tagged, '-11': tagged },
  invalidate_bignum: { '-11': tagged }, bignum0: { 0: tagged }, bignum1: { 1: tagged },
  // These two upstream assertions accept a map missing every required key.
  murray: { [unrelated]: "missing required entry 'y'" },
  murray_workaround: { [unrelated]: "missing required entry 'z'" },
  occur12plus1: { '[1,2,1,2]': true }, // Ruby commits to a greedy match.
  number_ne: { '2.0': true },
  number_eq: { '2.0': 'value does not equal 2' },
  number_default: { 2: expect.stringContaining('value equals the default 2') },
  string_eq: { "'foo'": 'value does not equal "foo"' },
}

test('the Ruby reference corpus has only the documented validation differences', () => {
  const mismatches: typeof differences = {}
  for (const { name, schema: content, valid, invalid } of ruby) {
    expect(compileCddl(content).error, name).toBeUndefined()
    const rule = content.split(' ')[0]
    for (const input of valid.concat(invalid)) {
      const text = input.replace(/^(-?)2\*\*(\d+)$/, (_, sign, n) => sign + (1n << BigInt(n)))
      const { payload, error } = toPayload(text, MSG_FORMAT.CBOR)
      const label = name + ' ' + input
      expect(error, label).toBeUndefined()
      const verdict = validateCborPayload(payload, { name, content }, rule)
      expect(verdict.valid, label).toBeDefined()
      if (verdict.valid !== valid.includes(input)) {
        mismatches[name] ??= {}
        mismatches[name][input] = verdict.valid || verdict.errors[0]
      }
    }
  }
  expect(mismatches).toStrictEqual(differences)
})

test('the pinned reference corpora are complete', () => {
  expect(appendix).toHaveLength(82)
  expect(ruby).toHaveLength(63)
  expect(ruby.reduce((n, group) => n + group.valid.length + group.invalid.length, 0)).toBe(266)
})

test('CDDL distinguishes float literals and ranges, and counts UTF-8 bytes', () => {
  check('1.0', 'm = 1 / 1.0', 'm', 'f93c00')
  check('2.0_3', 'm = number .eq two\ntwo = 2.0', 'm', 'fb4000000000000000')
  check('2.5', 'm = low .. high\nlow = 1.0\nhigh = 5.0', 'm', 'f94100')
  check('1.5', 'm = 0.0...2.0', 'm', 'f93e00')
  expect(encodeCborPayload('2.0', { name: 'm', content: 'm = 0.0...2.0' }, 'm').success).toBe(false)
  check('"é"', 'm = tstr .size 2', 'm', '62c3a9')
  check('"a" / gap / "b"', 'm = tstr', 'm', '626162')
  check('{"a":"x / y", "b":h\'00\' h\'ff\'}', 'm = {a:tstr,b:bstr}', 'm', 'a261616578202f207961624200ff')
})

const { senml, problem } = ietf
const pack = senml.schema + '\n' + senml.cborLabels

// JSON and CBOR use different labels. Only the data value becomes a byte string.
const labels = ['bs', 'bv', 'bu', 'bt', 'bn', 'bver', 'n', 'u', 'v', 'vs', 'vb', 's', 't', 'ut', 'vd']
function asSenml(text: string) {
  return text.replace(/"(\w+)"\s*:\s*/g, (key, name) =>
    labels.includes(name) ? labels.indexOf(name) - 6 + ': ' : key)
    .replace(/8: "([\w-]*)"/g, "8: b64'$1'")
}

test('RFC 8428 section 6 matches the published bytes with both integer and floating timestamps', () => {
  check(senml.text, pack, 'SenML-Pack', senml.hex)
})

test('SenML, FETCH and content-format packs survive the JSON to streaming CBOR conversion', () => {
  for (const [source, records] of Object.entries(senml.packs)) {
    // The FETCH example asks for a null reading. RFC 8790 allows this sentinel.
    const schema = records.some(record => 'v' in record && record.v === null)
      ? senml.schema.replace(/\bv => numeric/, 'v => null') : senml.schema
    const json = JSON.stringify(records)
    const sent = encodeCborPayload(json, { name: source, content: schema + '\n' + senml.jsonLabels }, 'SenML-Pack')
    expect(sent, source).toMatchObject({ success: true })
    check('[_ ' + asSenml(json).slice(1), schema + '\n' + senml.cborLabels, 'SenML-Pack')
  }
  for (const ct of senml.contentFormats) {
    check(`[{"bct":"${ct}",8:h'00'},{"ct":"${ct}",8:h'01'}]`, pack, 'SenML-Pack')
  }
})

test('RFC 9290 rejects empty problems and preserves nested custom extensions and localized text', () => {
  const schema = { name: 'problem', content: problem.schema }
  expect(encodeCborPayload('{}', schema, 'problem-details').success).toBe(false)
  for (const text of problem.extensions) check(text, problem.schema, 'problem-details')
  for (const { text, hex } of problem.localized) check(text, problem.schema, 'tag38', hex)
})

test('RFC 7807 and 9457 problem details keep their extension fields inside the RFC 9290 tunnel', () => {
  for (const example of Object.values(problem.examples)) {
    const { title, detail, instance, type, status, ...extra }: Record<string, unknown> = example
    const outer = [title, detail, instance].flatMap((v, i) => v == null ? [] : [-(i + 1) + ': ' + JSON.stringify(v)])
    const inner = JSON.stringify({ 0: type, 1: status, ...extra }).replace(/"([01])":/g, '$1:')
    check(inner, problem.tunnel, 'tunnel-7807')
    check('{' + outer.concat('7807:' + inner).join(',') + '}', problem.schema, 'problem-details')
  }
})

test.each(ietf.wire)('$name matches the published bytes', ({ text, hex, schema, rule }) => {
  check(text ?? toCborNotation(Buffer.from(hex, 'hex').toString('latin1')), schema, rule, hex)
})

test.each(ietf.cddl)('RFC $rfc rule $rule reads its example data through Fields and Text', ({ schema, rule, inputs }) => {
  for (const text of inputs) check(text, schema, rule)
})

test('RFC 8610 appendix G equivalent diagnostic forms produce identical bytes', () => {
  for (const [first, ...others] of ietf.equivalents) {
    const reference = toPayload(first, MSG_FORMAT.CBOR)
    expect(reference.error, first).toBeUndefined()
    for (const text of others) expect(toPayload(text, MSG_FORMAT.CBOR), text).toEqual(reference)
  }
})

test('RFC 8610 a cut prevents an invalid value from falling through to an open map key', () => {
  const text = '{"optional-key":"nonsense"}'
  const schema = (key: string) => ({ name: 'm', content: `m = { ? ${key} int, * tstr => any }` })
  check(text, schema('"optional-key" =>').content, 'm')
  for (const key of ['"optional-key" ^ =>', '"optional-key":', 'optional-key:']) {
    expect(encodeCborPayload(text, schema(key), 'm').success, key).toBe(false)
  }
})

test('RFC 9165 feature selection keeps JSON and CBOR labels distinct', () => {
  const content = 'record = { ? v => number }\nv = JC<"v", 2>\nJC<J,C> = J .feature "json" / C .feature "cbor"'
  check('{2:1.5}', content, 'record')
  const { compiled } = compileCddl(content)
  expect(compiled.validate('{"v":1.5}', { features: ['json'] }).valid).toBe(true)
  expect(compiled.validate('{"v":1.5}', { features: ['cbor'] }).valid).toBe(false)
})

test.each(ietf.skipped)('RFC $rfc $control blocks unchecked writes and leaves received data readable', ({ schema: content, rule, text, control }) => {
  const schema = { name: rule, content }
  const sent = encodeCborPayload(text, schema, rule)
  expect(sent.success).toBe(false)
  expect(sent.payload).toBeUndefined()
  expect(sent.error).toContain(control)
  const received = decodeAndValidateCbor(encodeCborPayload(text).payload, schema, rule)
  expect(received.dataJson).toBeDefined()
  expect(received.valid).toBeUndefined()
  expect(received.validationWarnings).toEqual([sent.error])
})
