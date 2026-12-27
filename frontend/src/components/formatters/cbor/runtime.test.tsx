import { readFileSync } from 'node:fs'
import { useState } from 'react'
import { act, create, type ReactTestInstance } from 'react-test-renderer'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { CddlSelection } from '@/types/Cbor'
import cddlApi from '@/api/cddl'
import store from '@/stores/cddl'
import { decodeAndValidateCbor, encodeCborPayload, toCborNotation } from '@/utils/cbor'
import { getTopicCache, MAX_SCHEMAS_TO_PROBE, resolveCbor } from '@/utils/cbor/resolve'
import { FORM_LIMIT_MESSAGE, MAX_FORM_ROWS } from '@/utils/cbor/shape'
import { checkRoundTrip } from '@/utils/cbor/fixtures/roundTrip'
import { MSG_FORMAT, toPayload } from '@/utils/editor'
import { stringToBinaryString } from '@/utils/string'
import JsonRow from '../json/JsonRow'
import CborCmp from './CborCmp'
import CborForm from './CborForm'
import CborRow from './CborRow'

vi.mock('@/api/cddl', () => ({ default: { index: vi.fn() } }))
vi.mock('@/stores/log', () => ({ default: { add: vi.fn() } }))
vi.mock('@monaco-editor/react', () => ({ Editor: ({ value, onChange }) => <pre onChange={onChange}>{value}</pre> }))

const schemaFile = (id: string) => ({
  id, name: id + '.cddl', content: readFileSync('../tests/cddlschemas/' + id + '.cddl', 'utf8'),
})
const packet = schemaFile('runtime/telemetry/packet')
const examples = [
  ['packet', `55799({0:[[1,[true],[1.0,"ok"],[-7]],[2,[0],[18446744073709551615]]],1:[0,[1],[2,[3]]],2:h'f5',"x":32("test")})`],
  ['channels', `[_ [{"id":4,"code":"ABCD"},"pressure",[true,1.0_3,-10,42,h'bbaa',999(h'0102')],100,"temp",[-1,0.0],70],[{"id":3,"code":"é"},"x",[false]]]`],
  ['frames', `[{"id":1,"data":[[1.0,2,true],[-1]],"state":false},{"state":false,"id":2}]`],
]

const index = vi.mocked(cddlApi.index)
let tree: ReturnType<typeof create>
let selection: CddlSelection | undefined
const controls = (type: string) => tree.root.findAllByType(type)
const click = (name: string) => act(() => controls('button').find(b => b.children.includes(name)).props.onClick())
const change = (control: ReactTestInstance, value: string) => act(() => control.props.onChange({ target: { value } }))
const labelled = (name: string) => tree.root.findByProps({ 'aria-label': name })
const chooseSchema = (name: string) => change(labelled('Schema'), name)
const editor = () => tree.root.findByType('pre')
const editText = (text: string) => act(() => editor().props.onChange(text))
const status = () => textOf(tree.root.findByProps({ role: 'status' }))

beforeEach(() => {
  selection = undefined
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() })
  store.setSchemas([])
  store.setError(null)
})
afterEach(() => {
  act(() => tree?.unmount())
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function textOf(node: ReactTestInstance | string): string {
  return typeof node == 'string' ? node : node.children.map(textOf).join('')
}

test('message rows decode raw JSON once and preserve CBOR scalars and nested tags', () => {
  const inputs = ['false', '0', 'null', '"温度"', '55799(32("温度"))']
  act(() => { tree = create(<>
    <JsonRow binary text={stringToBinaryString('{"温度":"café"}')} />
    {inputs.map(text => <CborRow key={text} text={encodeCborPayload(text).payload} />)}
  </>) })
  expect(tree.root.findAllByType(JsonRow).map(textOf)).toEqual([
    '{温度:"café"}', 'false', '0', 'null', '"温度"', '{tag:55799, value:{tag:32, value:"温度"}}',
  ])
})

test.each(examples)('selects the %s rule from a multi-rule file and round-trips the original bytes', async (rule, text) => {
  index.mockResolvedValueOnce([{ name: 'bad.cddl', content: 'bad = {' }, packet])
  await store.load()
  const schemas = store.state.schemas
  expect(schemas[0].error).toContain('line 1')
  const payload = checkRoundTrip(text, packet.content, rule)
  const answer = resolveCbor(payload, schemas)
  expect(answer).toMatchObject({ schema: { id: packet.id }, rule, decoded: { valid: true } })
})

test.each([
  ['packet', "55799({0:[[1,[true]]],2:h'9f01'})", '/2'],
  ['channels', '[[{"id":2,"code":"ABC"},"temp",[1]]]', '/0/0/code'],
  ['frames', '[{"id":1,"state":1}]', '/0/state'],
])('keeps invalid %s data readable and identifies the failing member', (rule, text, path) => {
  const { payload } = encodeCborPayload(text)
  const result = decodeAndValidateCbor(payload, packet, rule)
  expect(result).toMatchObject({ success: true, valid: false })
  expect(result.validationErrors[0]).toContain(path)
  expect(result.dataJson).toEqual(decodeAndValidateCbor(payload).dataJson)
  expect(encodeCborPayload(text, packet, rule).validationErrors).toEqual(result.validationErrors)
})

test('a generic without a concrete type explains the empty picker', async () => {
  index.mockResolvedValueOnce([{ name: 'box.cddl', content: 'box<T> = [T]' }])
  await store.load()
  act(() => { tree = create(<CborForm text="[true]" />) })
  chooseSchema('box.cddl')
  expect(tree.root.findByProps({ role: 'alert' }).children.join('')).toContain('concrete rule')
  expect(editor().children).toEqual(['[true]'])
})

test('the card and mounted row follow the same file ID, including spaces and extension collisions', () => {
  const subject = 'readings.shared'
  store.setSchemas([
    { id: 'events', name: 'events.cddl', content: 'event = bool' },
    { id: 'events.cddl', name: 'events.cddl.cddl', content: 'event = uint' },
    { id: 'my events', name: 'my events.cddl', content: 'event = int' },
  ])
  const row = () => textOf(labelled('message row'))
  act(() => { tree = create(<>
    <section aria-label="message row"><CborRow subject={subject} text={'\x01'} /></section>
    <CborCmp subject={subject} text={'\x01'} />
    <section aria-label="sender"><Card subject={subject} initial="1" /></section>
  </>) })
  expect(row()).toContain('events.cddl.cddl')
  const card = tree.root.findByType(CborCmp)
  expect(textOf(card)).toContain('events.cddl.cddl')
  act(() => card.findAllByType('button').find(b => b.props.title?.includes('another schema')).props.onClick())
  const cache = getTopicCache()
  chooseSchema('events') // This trial fails. The remembered match is still valid.
  expect(cache.lookup(subject).confidence).toBe(1)
  chooseSchema('my events')
  expect(row()).toContain('events.cddl.cddl')
  click('Done')
  expect(row()).toContain('my events.cddl')
  expect(textOf(labelled('sender'))).toContain('my events.cddl')
  expect(resolveCbor('\x01', store.state.schemas, subject).schema.id).toBe('my events')
})

test('unmatched messages cannot penalize a preference confirmed later', () => {
  const subject = 'readings.unmatched'
  const cache = getTopicCache()
  store.setSchemas([{ name: 'b', content: 'flag = bool' }])
  act(() => { tree = create(<CborCmp subject={subject} text={'\x01'} />) })
  act(() => cache.onSuccessfulDecode(subject, 'b', 'flag'))
  expect(cache.lookup(subject).confidence).toBe(1)
})

test('refreshing schemas never teaches the subject from the same open message twice', () => {
  const subject = 'readings.reload'
  const cache = getTopicCache()
  const files = [{ name: 'n', content: 'count = uint' }, { name: 'b', content: 'flag = bool' }]
  const refresh = () => act(() => store.setSchemas(files.map(file => ({ ...file }))))
  act(() => { tree = create(<CborCmp subject={subject} text={'\x01'} />) })
  refresh()
  expect(cache.lookup(subject).schema).toBe('n')
  act(() => cache.onSuccessfulDecode(subject, 'b', 'flag'))
  refresh()
  expect(cache.lookup(subject).schema).toBe('b')

  act(() => tree.update(<CborCmp subject={subject} text={'\x61x'} />))
  const confidence = cache.lookup(subject).confidence
  expect(confidence).toBeLessThan(1)
  refresh()
  expect(cache.lookup(subject).confidence).toBe(confidence)
})

test('files outside auto-detection stay selectable even if the server lists them first', async () => {
  const noise = Array.from({ length: MAX_SCHEMAS_TO_PROBE }, (_, n) => ({ name: `a${n}.cddl`, content: 'a = int' }))
  index.mockResolvedValueOnce([{ name: 'z.cddl', content: 'z = bool' }, ...noise])
  await store.load()
  const subject = 'readings.beyond.limit'
  act(() => { tree = create(<CborCmp subject={subject} text={'\xf5'} />) })
  expect(tree.root.findByProps({ role: 'status' }).children.join('')).toContain('Select a schema manually')
  chooseSchema('z.cddl')
  click('Done')
  expect(getTopicCache().preferred(subject)?.schema).toBe('z.cddl')
  expect(controls('span').flatMap(s => s.children)).toEqual(expect.arrayContaining(['true', 'matches']))
})

test('recovers from a failed directory read, invalid UTF-8 and a corrected file', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  // AjaxService throws the server's error string for a non-2xx response.
  index.mockRejectedValueOnce('directory unavailable')
  await store.load()
  act(() => { tree = create(<CborForm text="true" />) })
  expect(tree.root.findByProps({ role: 'alert' }).children).toContain('directory unavailable')
  index.mockResolvedValueOnce([{ name: 'flag.cddl', content: '', error: 'invalid UTF-8' }])
  await act(async () => { await controls('button').find(b => b.props.title?.includes('again')).props.onClick() })
  chooseSchema('flag.cddl')
  expect(tree.root.findByProps({ role: 'alert' }).children).toContain('invalid UTF-8')
  expect(editor().children).toEqual(['true'])
  index.mockResolvedValueOnce([{ name: 'flag.cddl', content: 'flag = bool' }])
  await act(async () => { await store.refresh() })
  change(labelled('Message type'), 'flag')
  expect(tree.root.findByType('input').props.checked).toBe(true)
})

test('invalid notation gets a diagnostic even with no files loaded', () => {
  act(() => { tree = create(<CborForm text="[1, " />) })
  expect(status()).toContain('CBOR encode failed')
  expect(editor().children).toEqual(['[1, '])
})

test('a validated oversized array stays available as JSON and diagnostic notation', async () => {
  index.mockResolvedValueOnce([{ name: 'samples.cddl', content: 'samples = [* uint]' }])
  await store.load()
  const payload = '\x9f' + '\x01'.repeat(MAX_FORM_ROWS + 1) + '\xff'
  act(() => { tree = create(<CborCmp text={payload} />) })
  expect(controls('div').flatMap(d => d.children)).toContain(FORM_LIMIT_MESSAGE)
  click('JSON')
  expect(JSON.parse(textOf(editor()))).toHaveLength(MAX_FORM_ROWS + 1)
  click('Text')
  expect(encodeCborPayload(textOf(editor())).payload).toBe(payload)
})

function Card({ initial, subject }: { initial: string, subject?: string }) {
  const [text, setText] = useState(initial)
  return <CborForm subject={subject} text={text} onChange={setText} onCddlChange={next => { selection = next }} />
}

function mount(content: string, initial = '', name = 'batch.cddl') {
  store.setSchemas([{ name, content }])
  act(() => { tree = create(<Card initial={initial} />) })
  chooseSchema(name)
}

const draft = () => tree.root.findByType(CborForm).props.text
const sendDraft = () => toPayload(draft(), MSG_FORMAT.CBOR, selection)

test('an unfinished draft survives a switch between subjects with different remembered schemas', () => {
  const cache = getTopicCache()
  store.setSchemas([
    { name: 'a.cddl', content: 'a = {n: int, note: tstr}' },
    { name: 'b.cddl', content: 'b = bool' },
  ])
  cache.onSuccessfulDecode('draft.a', 'a.cddl', 'a')
  cache.onSuccessfulDecode('draft.b', 'b.cddl', 'b')
  const card = (subject: string) => <Card subject={subject} initial='{"n":2,"note":"keep me"}' />
  act(() => { tree = create(card('draft.a')) })
  change(tree.root.findByProps({ value: '2' }), '-')
  act(() => tree.update(card('draft.b')))
  act(() => tree.update(card('draft.a')))
  expect(controls('input').map(input => input.props.value)).toEqual(['-', 'keep me'])
})

test('compatible schema refreshes preserve unfinished drafts, bounds, enums and key order', async () => {
  const refresh = (content: string) => act(() => store.setSchemas([{ name: 'batch.cddl', content }]))

  mount('batch = uint .le 10', '5')
  change(tree.root.findByType('input'), '11')
  expect(draft()).toBe('')
  refresh('batch = uint')
  expect(draft()).toBe('11')
  change(tree.root.findByType('input'), '12')
  expect(draft()).toBe('12')
  expect(status()).toContain('matches batch')

  act(() => tree.unmount())
  mount('batch = {mode: "safe" / "live", n: int / float, count: int}', '{"mode":"safe","n":1,"count":2}')
  change(tree.root.findByProps({ value: '2' }), '-')
  refresh('batch = {mode: "live" / "safe", n: float / int, count: int}')
  change(tree.root.findByProps({ value: '-' }), '-2')
  expect(sendDraft().payload).toBe(encodeCborPayload('{"mode":"safe","n":1,"count":-2}').payload)

  act(() => tree.unmount())
  mount('batch = {s: ("a" / "b") .default "a"}', '{"s":"b"}')
  const sel = () => labelled('s').findByType('select')
  change(sel(), '0')
  expect(draft()).toBe('')
  refresh('batch = {s: ("b" / "a") .default "a"}')
  expect(draft()).toBe('')
  expect(sel().props.value).toBe(1)
  change(sel(), '0')
  expect(JSON.parse(draft())).toEqual({ s: 'b' })

  act(() => tree.unmount())
  mount('batch = {1: uint, "1": [+ int]}', '{1:123,"1":[1,2,3]}')
  change(tree.root.findByProps({ value: '2' }), '-')
  index.mockResolvedValueOnce([{ name: 'batch.cddl', content: 'batch = {' }])
  await act(async () => { await store.refresh() })
  expect(textOf(tree.root.findByProps({ role: 'alert' }))).toContain('line 1')
  index.mockResolvedValueOnce([{ name: 'batch.cddl', content: 'batch = {"1": [+ int], 1: uint}' }])
  await act(async () => { await store.refresh() })
  expect(draft()).toBe('')
  change(tree.root.findByProps({ value: '-' }), '-2')
  expect(sendDraft().payload).toBe(encodeCborPayload('{1:123,"1":[1,-2,3]}').payload)
  expect(status()).toContain('matches batch')

  act(() => tree.unmount())
  mount('batch = {a: uint, b: uint}', '{"a":1,"b":2}')
  change(tree.root.findByProps({ value: '1' }), '3')
  index.mockResolvedValueOnce([{ name: 'batch.cddl', content: 'batch = {b: uint, a: uint}' }])
  await act(async () => { await store.refresh() })
  change(tree.root.findByProps({ value: '3' }), '5')
  expect(JSON.parse(draft())).toEqual({ a: 5, b: 2 })
})

test('incompatible schema refreshes block unfinished drafts until the schema is restored', () => {
  const refresh = (content: string) => act(() => store.setSchemas([{ name: 'batch.cddl', content }]))

  mount('batch = [+ (x: uint, y: uint), tail: int]', '[1,2,3]')
  change(tree.root.findByProps({ value: '3' }), '-')
  refresh('batch = [+ [x: uint, y: uint], tail: int]')
  expect(textOf(tree.root.findByProps({ role: 'alert' }))).toContain('draft')
  expect(draft()).toBe('')

  act(() => tree.unmount())
  const original = 'batch = {at: #6.1(int), n: int, count: int}'
  mount(original, '{"at":1(9),"n":3,"count":2}')
  change(tree.root.findByProps({ value: '2' }), '-')
  for (const content of [original.replace('#6.1(int)', 'int'), original.replace('n: int', 'n: float')]) {
    refresh(content)
    expect(textOf(tree.root.findByProps({ role: 'alert' }))).toContain('draft')
    expect(draft()).toBe('')
  }
  refresh(original)
  change(tree.root.findByProps({ value: '-' }), '-2')
  expect(sendDraft().payload).toBe(encodeCborPayload('{"at":1(9),"n":3,"count":-2}').payload)
})

test('a bad message leaves the next message readable and unmatched data still has Text', async () => {
  index.mockResolvedValueOnce([packet])
  await store.load()
  act(() => { tree = create(<CborCmp text={'\x9f\x01'} />) })
  expect(tree.root.findByType('summary').children).toContain('Debug Info')
  act(() => tree.update(<CborCmp text={encodeCborPayload('32("url")').payload} />))
  click('Text')
  expect(textOf(editor())).toContain('32(')
  act(() => tree.update(<CborCmp text={encodeCborPayload(examples[0][1]).payload} />))
  click('Fields')
  expect(controls('span').some(s => s.children.includes('matches'))).toBe(true)
  expect(controls('input')).toHaveLength(0)
  act(() => controls('button').find(b => b.props.title?.includes('another schema')).props.onClick())
  click('Done')
  expect(controls('select')).toHaveLength(0)
})

test.each([['nil', 'null'], ['{type: "ping"}', '{"type":"ping"}']])(
  'the user can apply a complete %s form without editing Text', (rule, expected) => {
    mount('batch = ' + rule)
    expect(draft()).toBe('')
    click('Use these values')
    expect(sendDraft().payload).toBe(encodeCborPayload(expected).payload)
    expect(status()).toContain('matches batch')
  },
)

test('a blank draft cannot be sent as the default boolean', () => {
  mount('batch = bool', '')
  expect(status()).not.toContain('ready')
  act(() => tree.root.findByType('input').props.onChange({ target: { checked: true } }))
  expect(draft()).toBe('true')
  expect(status()).toContain('matches batch')
})

test.each([['float', '2'], ['float32', '1.5'], ['[float, bool]', '[2,false]']])(
  'keeps incompatible %s input in Text without changing its wire type', (rule, text) => {
    mount('batch = ' + rule, text)
    click('Fields')
    expect(textOf(editor())).toBe(text)
    expect(status()).not.toContain('ready')
  },
)

test('adding a nested row updates the space left for siblings and replacement choices', () => {
  // Three map members, a boolean, two menu options and the selected mode's boolean.
  const block = MAX_FORM_ROWS - 7
  const mode = MAX_FORM_ROWS - 6
  mount(`batch = {items: [* bool], ? block: [${block}*${block} bool], mode: [bool] / [${mode}*${mode} bool]}`,
    '{"items":[false],"mode":[true]}')
  const addBlock = () => controls('button').find(b => b.children.includes('+ block'))
  const otherMode = () => labelled('mode').findAllByType('option')[1]
  expect(addBlock().props.disabled).toBeFalsy()
  expect(otherMode().props.disabled).toBeFalsy()
  click('+ bool')
  expect(addBlock().props).toMatchObject({ disabled: true, title: FORM_LIMIT_MESSAGE })
  expect(otherMode().props.disabled).toBe(true)
  expect(JSON.parse(draft())).toEqual({ items: [false, false], mode: [true] })
})

test.each(['*2 (? a: uint, ? b: uint)', '* (a: uint // b: uint)'])(
  'repeated map members offer each fixed key once in %s', group => {
    mount(`batch = {${group}}`, '{"a":1}')
    const buttons = () => controls('button').flatMap(button => button.children)
    expect(buttons()).not.toContain('+ a')
    expect(buttons()).toContain('+ b')
    click('+ b')
    change(tree.root.findByProps({ value: '' }), '2')
    expect(buttons()).not.toContain('+ b')
    expect(JSON.parse(draft())).toEqual({ a: 1, b: 2 })
    expect(status()).toContain('matches batch')
  },
)

test('the matching choice determines which optional fields the editor offers', () => {
  mount(`batch = nonzero / zero
    nonzero = {kind: uint .ne 0, ? a: uint}
    zero = {kind: 0, ? b: bool}`, '{"kind":0}')
  const buttons = controls('button').map(textOf)
  expect(buttons).toContain('+ b')
  expect(buttons).not.toContain('+ a')
})

test('a tagged singleton key is offered only while absent', () => {
  mount('batch = {* #6.42(1) => uint}', '{42(1):1}')
  expect(controls('button').map(textOf).filter(label => label.startsWith('+ '))).toEqual([])
  change(tree.root.findByProps({ value: '1' }), '2')
  expect(sendDraft()).toEqual(toPayload('{42(1):2}', MSG_FORMAT.CBOR))
})

test('a million required fields fall back to Text before constructing defaults', () => {
  mount('batch = [1000*1000 [1000*1000 uint]]', '')
  expect(tree.root.findByProps({ role: 'alert' }).children.join('')).toContain('Use Text')
  expect(controls('pre')).toHaveLength(1)
})

test('editing a sibling respects every allowed byte length and Unicode code point', () => {
  mount('batch = {id: tstr .size (width), icon: tstr .regexp "^.$", n: uint}\nwidth = 1..3 / 10..12',
    '{"id":"0123456789","icon":"😀","n":1}')
  change(tree.root.findByProps({ value: '1' }), '2')
  expect(JSON.parse(draft())).toEqual({ id: '0123456789', icon: '😀', n: 2 })
  change(tree.root.findByProps({ value: '0123456789' }), '1234')
  expect(draft()).toBe('')
  expect(status()).toContain('.size')
})

test('a bad reading marks only its own row whether entered in Text or Fields', () => {
  mount('batch = [+ uint]', '[1, 2, 3]')
  click('Text')
  editText('[1, -1, 3]')
  click('Fields')
  const invalid = () => controls('input').filter(input => input.props['aria-invalid']).map(input => input.props.value)
  expect(invalid()).toEqual(['-1'])
  expect(status()).toContain('0 or more')
  change(tree.root.findByProps({ value: '-1' }), '-2')
  expect(draft()).toBe('')
  expect(status()).toContain('0 or more')
  click('Text')
  click('Fields')
  expect(controls('input').map(input => input.props.value)).toEqual(['1', '-2', '3'])
  expect(invalid()).toEqual(['-2'])
  change(tree.root.findByProps({ value: '-2' }), '4')
  expect(JSON.parse(draft())).toEqual([1, 4, 3])
  expect(status()).toContain('matches batch')
})

test('editing a nested reading as a float keeps the other values and streaming array intact', () => {
  mount('batch = [+ [* reading]]\nreading = bool / int / float / uint',
    '[_ [false,-2,3.0_3,0],[_ true,0.0,18446744073709551615]]')
  const choices = () => controls('select').map(s => textOf(s.findAllByType('option')[s.props.value]))
  expect(choices()).toEqual(['bool', 'int', 'float', 'uint', 'bool', 'float', 'uint'])
  click('+ reading')
  const reading = () => labelled('reading 5')
  const types = reading().findByType('select')
  const float = types.findAllByType('option').find(option => textOf(option) == 'float')
  change(types, float.props.value)
  expect(draft()).toBe('')
  change(reading().findByType('input'), '42')
  click('Text')
  const sent = sendDraft()
  expect(Buffer.from(sent.payload, 'latin1').toString('hex')).toBe('9f85f421fb400800000000000000f951409ff5f900001bffffffffffffffffffff')
  editText(draft().replace('42.0', '43.0'))
  click('Fields')
  expect(choices()).toEqual(['bool', 'int', 'float', 'uint', 'float', 'bool', 'float', 'uint'])
  expect(reading().findByType('input').props.value).toBe('43.0')
})

test('Text keeps lossy float literals visible and blocks sending or importing them into Fields', () => {
  mount('batch = [float64]', '[0.0_3]')
  click('Text')
  for (const number of ['1e-500', '1e500', '1000000000000000100.0', '9.007199254740993e15', '0x1.00000000000001p0']) {
    const text = `[${number}_3]`
    editText(text)
    expect(status()).toContain('cannot represent')
    expect(sendDraft().error).toContain('cannot represent')
    click('Fields')
    expect(textOf(editor())).toBe(text)
  }
  editText('[/1e500/ 0.10_3]')
  click('Fields')
  expect(tree.root.findByType('input').props.value).toBe('0.1')
})

test('both editors report skipped constraints and Text rechecks edited data', () => {
  mount('batch = tstr .join [uint, ".", uint]', '"1.2"')
  expect(status()).toContain('.join')
  click('Text')
  expect(sendDraft().error).toContain('.join')
  editText('1')
  expect(sendDraft().error).toContain('expected a text string')
})

test('a tagged URL in an unwrapped field stays editable in Text', () => {
  const text = '{"Thumbnail":{"Url":32("scrog")}}'
  mount('batch = {Thumbnail: {Url: ~uri}}', text)
  expect(textOf(editor())).toBe(text)
  click('Fields')
  expect(textOf(editor())).toBe(text)
  editText('{"Thumbnail":{"Url":"scrog"}}')
  click('Fields')
  expect(tree.root.findByType('input').props.value).toBe('scrog')
})

test('the guide person shows hints on focus and adds optional fields on demand', () => {
  const { name, content } = schemaFile('default/person')
  mount(content, '', name)
  expect(controls('input')).toHaveLength(2)
  const hint = controls('div').find(d => d.props.onFocus)
  act(() => hint.props.onFocus())
  expect(textOf(tree.root)).toContain('who it is')
  act(() => hint.props.onBlur())
  expect(textOf(tree.root)).not.toContain('who it is')
  click('+ email')
  expect(controls('input')).toHaveLength(3)
})

test('an invalid notation cell clears the draft until repaired, retaining its edited map key', () => {
  mount('batch = {* uint => any}', '{1: true}')
  change(tree.root.findByType('input'), '3')
  const edit = (value: string) => change(tree.root.findByType('textarea'), value)
  edit('[')
  expect(draft()).toBe('')
  edit('32("url")')
  expect(sendDraft().payload).toBe(encodeCborPayload('{3:32("url")}').payload)
})

test('the guide order supports enum edits and removing an optional field without changing tagged data', () => {
  const { name, content } = schemaFile('default/order')
  const text = `{"id":37(h'000102030405060708090a0b0c0d0e0f'),"placed":0("2026-07-27T00:00:00Z"),
    "status":"new","lines":[{"sku":"ABC-1234","qty":2,"price":{"currency":"USD","cents":420}}]}`
  mount(content, text, name)
  expect(status()).toContain('matches order')
  change(labelled('status').findByType('select'), '1')
  click('+ note')
  act(() => controls('button').find(b => b.props.title == 'remove').props.onClick())
  expect(sendDraft()).toEqual(toPayload(text.replace('"new"', '"paid"'), MSG_FORMAT.CBOR))
})

test('editing tagged controls and bignums retains implicit and explicit tag widths', () => {
  mount('batch = [#6.55799(biguint), integer, #6.999(bool), #6.999(1 / 2), #6.999(any), #6.999((uint / tstr))]',
    "[55799_2(2_2(h'01')), 3_1(h'02'), 999_2(true), 999_2(1), 999_2(1), 999_2(1)]")
  change(controls('input')[0], '2')
  change(controls('input')[1], '-4')
  act(() => controls('input')[2].props.onChange({ target: { checked: false } }))
  change(controls('select')[0], '1')
  change(tree.root.findByType('textarea'), '3')
  change(controls('select')[1], '1')
  const expected = "[55799_2(2_2(h'02')), 3_1(h'03'), 999_2(false), 999_2(2), 999_2(3), 999_2(\"\")]"
  expect(sendDraft()).toEqual(toPayload(expected, MSG_FORMAT.CBOR))
})

test.each([
  ['batch = bstr', ''],
  ['batch = {id: uint, key: bstr}', `{/original/ "id":-1, "key":h'4142'}`],
])(
  'byte display alone never writes to the card for %s', (schema, text) => {
    mount(schema, text)
    act(() => controls('button').filter(b => b.props.title?.includes('what the schema')).at(-1).props.onClick())
    change(labelled('Byte encoding'), 'base64')
    expect(labelled('Byte encoding').props.value).toBe('base64')
    expect(draft()).toBe(text)
    expect(status()).not.toContain('ready')
  },
)

test('byte display preserves chunks, leading UTF-8 BOM and invalid UTF-8 across encoding switches', () => {
  const openBytesOptions = () =>
    act(() => controls('button').find(b => b.props.title?.includes('what the schema')).props.onClick())

  mount('batch = #6.999(bstr .size 2)', "999((_ h'c3', h'a9'))")
  openBytesOptions()
  expect(textOf(tree.root)).toContain('tag 999')
  for (const [encoding, text] of [['utf8', 'é'], ['hex', 'c3a9'], ['base64', 'w6k=']]) {
    change(labelled('Byte encoding'), encoding)
    expect(tree.root.findByType('input').props.value, encoding).toBe(text)
    expect(sendDraft().payload).toBe('\xd9\x03\xe7\x5f\x41\xc3\x41\xa9\xff')
  }
  expect(draft()).toBe("999((_ h'c3', h'a9'))")
  change(tree.root.findByType('input'), 'AQI=')
  expect(draft()).toBe("999(h'0102')")
  expect(status()).toContain('matches batch')

  act(() => tree.unmount())
  mount('batch = bstr', "h'efbbbf4142'")
  openBytesOptions()
  change(labelled('Byte encoding'), 'base64')
  expect(tree.root.findByType('input').props.value).toBe('77u/QUI=')
  expect(sendDraft().payload).toBe('\x45\xef\xbb\xbfAB')

  act(() => tree.unmount())
  mount('batch = bstr', "h'ff'")
  openBytesOptions()
  change(labelled('Byte encoding'), 'utf8')
  expect(draft()).toBe("h'ff'")
  expect(labelled('Byte encoding').props.value).toBe('hex')
  expect(textOf(tree.root.findByProps({ role: 'alert' }))).toContain('UTF-8')
  act(() => tree.root.findByType(CborForm).props.onChange("h'41'"))
  expect(controls('input')[0].props.value).toBe('41')
  expect(tree.root.findAllByProps({ role: 'alert' })).toHaveLength(0)
})

test('an active remembered rule stays enforced across a broken schema refresh and remount until cleared or restored', () => {
  const subject = 'review.remembered'
  const file = { id: 'm', name: 'm.cddl', content: 'm = uint' }
  store.setSchemas([file])
  getTopicCache().onSuccessfulDecode(subject, 'm', 'm')
  act(() => { tree = create(<Card subject={subject} initial="true" />) })
  expect(sendDraft().error).toContain("does not match 'm'")

  act(() => store.setSchemas([{ ...file, content: '', error: 'read failed' }]))
  expect(status()).toContain('Waiting for a usable schema')
  expect(sendDraft().error).toContain('read failed')

  // Remounting while the remembered schema is still broken must remain blocked.
  act(() => tree.unmount())
  act(() => { tree = create(<Card subject={subject} initial="true" />) })
  expect(status()).toContain('Waiting for a usable schema')
  expect(sendDraft().error).toContain('read failed')

  // Clearing the topic cache releases the remembered preference.
  act(() => getTopicCache().clear())
  expect(sendDraft().error).toBeUndefined()

  // Re-establish and verify restoration + explicit Clear schema button.
  act(() => store.setSchemas([file]))
  act(() => getTopicCache().onSuccessfulDecode(subject, 'm', 'm'))
  expect(sendDraft().error).toContain("does not match 'm'")

  act(() => store.setSchemas([{ ...file, content: '', error: 'read failed' }]))
  click('Clear schema')
  expect(sendDraft().error).toBeUndefined()
})

test('untouched invalid KV bytes never show ready until the user edits replacement notation', () => {
  const bad = Buffer.from('74727565', 'hex').toString('latin1') // ASCII "true", truncated CBOR
  store.setSchemas([{ id: 'm', name: 'm.cddl', content: 'm = bool' }])
  function KvCard() {
    const [edited, setEdited] = useState<string | null>(null)
    return (
      <CborForm
        text={edited ?? toCborNotation(bad)}
        storedPayload={edited == null ? bad : undefined}
        onChange={setEdited}
        onCddlChange={next => { selection = next }}
      />
    )
  }
  act(() => { tree = create(<KvCard />) })
  chooseSchema('m')
  expect(status()).toContain('CBOR decode failed')
  expect(status()).not.toContain('ready')
  expect(controls('input')).toHaveLength(0)

  editText('true')
  expect(status()).toContain('ready · 1 bytes · matches m')
})
