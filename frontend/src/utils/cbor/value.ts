import { CBOR } from '@cbortech/cbor'
import { CborArray, CborFloat, CborItem, CborMap, CborTag, CborUint, type FloatPrecision } from '@cbortech/cbor/ast'
import { CborEntry, CborField, type CborOccur, FORM_LIMIT_MESSAGE, MAX_FORM_ROWS } from './shape'
import {
  bignumTag, bignumValue, binaryStringToBytes, bytesToBinaryString, errorMessage, floatRoundTrips, floatText,
  formatCborItem, hexBytes, needsBignum, parseNotation, toHex, wireCbor,
} from './codec'

export type BytesEncoding = 'hex' | 'utf8' | 'base64'

export interface CborScalarValue {
  kind: 'scalar'
  text: string
  encoding?: BytesEncoding
  /** Retain widths, chunk boundaries and explicit bignums until this leaf changes. */
  source?: CborItem
}

export interface CborBoolValue {
  kind: 'bool'
  on: boolean
}

export interface CborConstValue {
  kind: 'const'
  source?: CborItem
}

export interface CborEnumValue {
  kind: 'enum'
  index: number
  source?: CborItem
}

export interface CborRowsValue {
  kind: 'rows'
  rows: CborRow[]
  indefiniteLength?: boolean
  encodingWidth?: CborArray['encodingWidth']
}

export interface CborChoiceValue {
  kind: 'choice'
  option: number
  value: CborValue
}

export type CborValue = (
  | CborScalarValue
  | CborBoolValue
  | CborConstValue
  | CborEnumValue
  | CborRowsValue
  | CborChoiceValue
) & { tagWidths?: CborTag['encodingWidth'][] }

export interface CborRow {
  id: number
  entry: number
  key?: CborValue
  fixedKey?: CborItem
  value: CborValue
}

export interface CborValueError {
  path: string
  message: string
  target?: CborValue
  kind: 'missing' | 'invalid'
}

export interface CborNotationResult {
  text?: string
  errors: CborValueError[]
}

let nextRowId = 1

/** An absent member still needs an add button. Replacing it with the first row
 * takes no extra slot. Repeated rows and menu options each take one. */
function containerSlots(entries: CborEntry[], rows: { entry: number }[]) {
  return entries.length + rows.length - new Set(rows.map(row => row.entry)).size
}

export function formSize(field: CborField, value?: CborValue): number {
  if (field.kind == 'enum') return field.options.length
  if (field.kind == 'choice') {
    const chosen = value?.kind == 'choice' ? value : undefined
    return field.options.length + formSize(field.options[chosen?.option ?? 0], chosen?.value)
  }
  if (field.kind != 'map' && field.kind != 'array') return 0
  if (value?.kind == 'rows') {
    let size = containerSlots(field.entries, value.rows)
    for (const row of value.rows) size += childSize(field.entries[row.entry], row)
    return size
  }
  return field.entries.reduce((sum, entry) =>
    sum + (entry.occur.min ? entry.occur.min * (1 + childSize(entry)) : 1), 0)
}

export function childSize(entry: CborEntry, row?: CborRow): number {
  const key = entry.key?.kind == 'open' ? formSize(entry.key.field, row?.key) : 0
  return key + formSize(entry.value, row?.value)
}

/** A .default describes an omitted member and must not be written explicitly. */
export function emptyValue(field: CborField): CborValue {
  if (formSize(field) > MAX_FORM_ROWS) throw new Error(FORM_LIMIT_MESSAGE)
  switch (field.kind) {
    case 'bool':
      return { kind: 'bool', on: false }

    case 'const':
      return { kind: 'const' }

    case 'enum':
      return { kind: 'enum', index: 0 }

    case 'map':
    case 'array':
      return { kind: 'rows', rows: field.entries.flatMap(requiredRows) }

    case 'choice':
      return { kind: 'choice', option: 0, value: emptyValue(field.options[0]) }

    case 'bytes':
      return { kind: 'scalar', text: '', encoding: 'hex' }

    default:
      return { kind: 'scalar', text: '' }
  }
}

export function rowOf(entry: CborEntry, index: number): CborRow {
  return {
    id: nextRowId++,
    entry: index,
    key: entry.key?.kind == 'open' ? emptyValue(entry.key.field) : undefined,
    value: emptyValue(entry.value),
  }
}

export function toNotation(field: CborField, value: CborValue): CborNotationResult {
  const errors: CborValueError[] = []
  try {
    const item = readValue(field, value, errors, field.parse ?? parseNotation)
    if (!errors.length) return { text: formatCborItem(item, 2), errors }
  } catch (error) {
    fail(errors, field.path, errorMessage(error))
  }
  return { errors }
}

// All nested choices and groups share one search limit per import.
interface ImportBudget {
  rows: number
  steps: number
  readOnly: boolean
}
const MAX_MATCH_STEPS = 65_536

function importBudget(readOnly = false): ImportBudget {
  return { rows: MAX_FORM_ROWS, steps: MAX_MATCH_STEPS, readOnly }
}

function fromItem(field: CborField, item: CborItem, budget = importBudget()): CborValue {
  if (!budget.readOnly && (field.kind == 'choice' || field.kind == 'enum')) {
    budget.rows -= field.options.length
    if (budget.rows < 0) throw new Error(FORM_LIMIT_MESSAGE)
  }
  if (!field.tags?.length) return fromPlain(field, item, budget)
  const tagWidths: CborTag['encodingWidth'][] = []
  const plain = untag(item, field, tagWidths)
  if (!plain) throw new Error(`expected ${field.type} at ${field.path}`)
  return { ...fromPlain(field, plain, budget), tagWidths }
}

function fromPlain(field: CborField, plain: CborItem, budget: ImportBudget): CborValue {
  const mismatch = () => new Error(`expected ${field.type} at ${field.path}`)

  switch (field.kind) {
    case 'bool':
      if (typeof plain.toJS() != 'boolean') throw mismatch()
      return { kind: 'bool', on: plain.toJS() === true }

    case 'const':
      if (!matchesLiteral(field.value, plain)) throw mismatch()
      return { kind: 'const', source: plain }

    case 'enum': {
      const index = field.options.findIndex(option => matchesLiteral(option.value, plain))
      if (index < 0) throw mismatch()
      return { kind: 'enum', index, source: plain }
    }

    case 'choice': {
      let option = field.options.findIndex(candidate => fits(candidate, plain, budget))
      // A non-negative int and a uint have the same encoding. Prefer the narrower match.
      if (plain instanceof CborUint && field.options[option]?.kind == 'number') {
        const unsigned = field.options.findIndex(f => f.kind == 'number' && f.integer && f.min === 0 && fits(f, plain, budget))
        if (unsigned >= 0) option = unsigned
      }
      if (option < 0) throw mismatch()
      return { kind: 'choice', option, value: fromItem(field.options[option], plain, budget) }
    }

    case 'map':
    case 'array': {
      if (!(plain instanceof CborArray || plain instanceof CborMap)) throw mismatch()
      const size = plain instanceof CborArray ? plain.items.length : plain.entries.length
      if (size > budget.rows) throw new Error(FORM_LIMIT_MESSAGE)
      const members = membersOf(field, plain, budget)
      if (!members) throw new Error(`expected a ${field.kind} at ${field.path}`)
      budget.rows -= budget.readOnly ? members.length : containerSlots(field.entries, members)
      if (budget.rows < 0) throw new Error(FORM_LIMIT_MESSAGE)
      const rows = members.map(({ entry, key, value }) => {
        const member = field.entries[entry]
        return {
          id: nextRowId++,
          entry,
          key: member.key?.kind == 'open' ? fromItem(member.key.field, key, budget) : undefined,
          fixedKey: member.key?.kind == 'fixed' ? key : undefined,
          value: fromItem(member.value, value, budget),
        }
      })
      return { kind: 'rows', rows, indefiniteLength: plain.indefiniteLength, encodingWidth: plain.encodingWidth }
    }

    case 'bytes': {
      const bytes = plain.toJS()
      if (!(bytes instanceof Uint8Array) || plain instanceof CborTag) throw mismatch()
      return { kind: 'scalar', text: toHex(bytes), encoding: 'hex', source: plain }
    }

    case 'text': {
      const text = plain.toJS()
      if (typeof text != 'string') throw mismatch()
      return { kind: 'scalar', text, source: plain }
    }

    case 'number': {
      if (!matchesNumberType(field, plain)) throw mismatch()
      if (plain instanceof CborFloat) {
        return { kind: 'scalar', text: floatText(plain), source: plain }
      }
      const n = numberValue(plain)
      if (typeof n != 'number' && typeof n != 'bigint') throw mismatch()
      return { kind: 'scalar', text: String(n), source: plain }
    }

    default:
      // an `any` field is written the way the notation editor writes it
      return { kind: 'scalar', text: formatCborItem(plain) }
  }
}

/** An unfinished value has no notation. Rebind its rows by key when a refresh reorders a map. */
function refreshDraft(previous: CborField, field: CborField, value: CborValue): CborValue {
  // A draft has no wire representation to re-import if its tags change.
  if (previous.tags?.join() !== field.tags?.join()) {
    throw new Error(`The tags at ${field.path} changed during editing.`)
  }
  const changedNumber = previous.kind == 'number' && field.kind == 'number'
    && (previous.integer !== field.integer || previous.big !== field.big
      || previous.precisions?.join() !== field.precisions?.join())
  // Rebind by encoded value, never by menu position or by reinterpreting digits.
  if (changedNumber || value.kind == 'choice' || value.kind == 'enum' || value.kind == 'const') {
    const errors: CborValueError[] = []
    const item = readValue({ ...previous, check: undefined }, value, errors)
    if (!errors.length) return fromItem(field, item)
    if (changedNumber) throw new Error(`The number type at ${field.path} changed during editing.`)
  }
  if (value.kind == 'choice' && field.kind == 'choice' && previous.kind == 'choice') {
    const old = previous.options[value.option]
    const matches = field.options.filter(candidate => candidate.type == old.type && candidate.kind == old.kind)
    if (matches.length != 1) throw new Error(`The choice ${old.type} changed during editing.`)
    const option = field.options.indexOf(matches[0])
    return { ...value, option, value: refreshDraft(old, field.options[option], value.value) }
  }
  if (field.kind != previous.kind) throw new Error('The field layout changed during editing.')
  if (value.kind != 'rows' || !('entries' in previous) || !('entries' in field)) return value

  const keys = field.kind == 'map' ? indexFixedKeys(field.entries) : undefined
  const rows = value.rows.map(row => {
    const old = previous.entries[row.entry]
    let entry = row.entry
    if (keys && old.key?.kind == 'fixed') {
      const candidates = keys.get(literalKey(old.key.value))
      if (!candidates?.includes(entry)) entry = candidates?.[0] ?? -1
    }
    const next = field.entries[entry]
    if (!next || next.key?.kind != old.key?.kind || next.inlineGroup !== old.inlineGroup) {
      throw new Error(`The field ${old.path} changed during editing.`)
    }
    const key = row.key && old.key?.kind == 'open' && next.key?.kind == 'open'
      ? refreshDraft(old.key.field, next.key.field, row.key) : row.key
    return { ...row, entry, key, value: refreshDraft(old.value, next.value, row.value) }
  })
  return { ...value, rows }
}

export function fromNotation(
  field: CborField, text: string, pending?: { field: CborField, value: CborValue },
): { value?: CborValue, error?: string } {
  try {
    if (text?.trim()) return { value: fromItem(field, (field.parse ?? parseNotation)(text)) }
    if (!pending) return { value: emptyValue(field) }
    const value = refreshDraft(pending.field, field, pending.value)
    if (formSize(field, value) > MAX_FORM_ROWS) throw new Error(FORM_LIMIT_MESSAGE)
    return { value }
  } catch (error) {
    return { error: errorMessage(error) }
  }
}

export function fromPayload(field: CborField, payload: string): { value?: CborValue, error?: string } {
  try {
    if (!payload) return { value: emptyValue(field) }
    return { value: fromItem(field, wireCbor.fromCBOR(binaryStringToBytes(payload)), importBudget(true)) }
  } catch (error) {
    return { error: errorMessage(error) }
  }
}

function matchesNumberType(field: Extract<CborField, { kind: 'number' }>, item: CborItem) {
  if (item instanceof CborTag ? !field.big : field.big == 'required') return false
  if (item instanceof CborFloat) return !field.integer && (!field.precisions || field.precisions.includes(precisionOf(item)))
  return field.integer !== false
}

function fits(field: CborField, item: CborItem, budget: ImportBudget): boolean {
  const plain = untag(item, field)
  if (!plain) return false
  const accepted = field.check?.(item)?.valid
  if (accepted != null) return accepted
  if (field.kind == 'any') return true
  if (field.kind == 'choice') return field.options.some(option => fits(option, plain, budget))
  if (plain instanceof CborArray) {
    return field.kind == 'array' && matchArray(field.entries, plain.items, 'exact', budget).end != null
  }
  if (plain instanceof CborMap) {
    return field.kind == 'map' && !!matchMap(field.entries, plain.entries, 'exact', budget)
  }
  const scalar = field.kind == 'number' ? numberValue(plain) : plain.toJS()
  switch (field.kind) {
    case 'text':
      return typeof scalar == 'string'
    case 'number':
      if (typeof scalar != 'number' && typeof scalar != 'bigint') return false
      return matchesNumberType(field, plain) && !outOfBounds(scalar, field)
    case 'bool':
      return typeof scalar == 'boolean'
    case 'bytes':
      return !(plain instanceof CborTag) && scalar instanceof Uint8Array
    case 'const':
      return matchesLiteral(field.value, plain)
    case 'enum':
      return field.options.some(option => matchesLiteral(option.value, plain))
    default:
      return false
  }
}

function readValue(field: CborField, value: CborValue, errors: CborValueError[], parse = parseNotation): CborItem {
  const start = errors.length
  const plain = readPlain(field, value, errors, parse)
  const item = plain instanceof CborItem ? plain : CBOR.fromJS(plain)
  const tagged = field.tags?.reduceRight<CborItem>((inner, tag, i) =>
    new CborTag(tag, inner, { encodingWidth: value.tagWidths?.[i] }), item) ?? item
  if (errors.length == start && field.check && value.kind != 'rows' && value.kind != 'choice') {
    const error = field.check(tagged)?.errors[0]
    if (error) {
      const empty = value.kind == 'scalar' && !value.text
      if (empty) unfilled(errors, field.path, error)
      else fail(errors, field.path, error)
    }
  }
  for (let i = start; i < errors.length; i++) errors[i].target ??= value
  return tagged
}

function readPlain(field: CborField, value: CborValue, errors: CborValueError[], parse: (text: string) => CborItem): unknown {
  switch (field.kind) {
    case 'const':
      return literalValue(field.value, value)

    case 'bool':
      return value.kind == 'bool' ? value.on : false

    case 'enum': {
      const option = value.kind == 'enum' ? field.options[value.index] : undefined
      if (!option) return unfilled(errors, field.path, 'pick one of the values the schema allows')
      return literalValue(option.value, value)
    }

    case 'choice': {
      if (value.kind != 'choice') return unfilled(errors, field.path, 'pick one of the types the schema allows')
      const option = field.options[value.option]
      if (!option) return unfilled(errors, field.path, 'pick one of the types the schema allows')
      return readValue(option, value.value, errors, parse)
    }

    case 'map':
      return readMap(field.entries, value, errors, parse)

    case 'array':
      return readArray(field.entries, value, errors, parse)

    case 'text':
      return readText(value)

    case 'number':
      return readNumber(field, value, errors)

    case 'bytes':
      return readBytes(field, value, errors)

    default:
      return readAny(field, value, errors, parse)
  }
}

/** An edited container can outgrow its original length prefix. */
function containerEncoding(value: CborRowsValue, length: number) {
  const width = value.encodingWidth
  if (width == null) return value
  const max = width == 'i' ? 23 : [0xff, 0xffff, 0xffffffff, Infinity][width]
  return length <= max ? value : undefined
}

function readMap(entries: CborEntry[], value: CborValue, errors: CborValueError[], parse: (text: string) => CborItem): unknown {
  if (value.kind != 'rows') return fail(errors, entries[0]?.path ?? '$', 'expected the members of a map')

  const pairs: [CborItem, CborItem][] = []
  for (const row of value.rows) {
    const entry = entries[row.entry]
    if (!entry) continue
    const item = readValue(entry.value, row.value, errors, parse)
    if (entry.inlineGroup && item instanceof CborMap) {
      pairs.push(...item.entries)
      continue
    }
    const key = entry.key
    const written = key?.kind == 'open'
      ? readValue(key.field, row.key ?? emptyValue(key.field), errors, parse)
      : row.fixedKey ?? (key?.value instanceof CborItem ? key.value : CBOR.fromJS(key?.value))
    pairs.push([written, item])
  }
  checkOccurrences(entries, value.rows, errors)

  return new CborMap(pairs, containerEncoding(value, pairs.length))
}

function readArray(entries: CborEntry[], value: CborValue, errors: CborValueError[], parse: (text: string) => CborItem): unknown {
  if (value.kind != 'rows') return fail(errors, entries[0]?.path ?? '$', 'expected the items of an array')
  checkOccurrences(entries, value.rows, errors)

  const items = value.rows
    .filter(row => entries[row.entry])
    .flatMap(row => {
      const entry = entries[row.entry]
      const item = readValue(entry.value, row.value, errors, parse)
      return entry.inlineGroup && item instanceof CborArray ? item.items : item
    })
  return new CborArray(items, containerEncoding(value, items.length))
}

function checkOccurrences(entries: CborEntry[], rows: CborRow[], errors: CborValueError[]): void {
  const counts = entries.map(() => 0)
  for (const row of rows) counts[row.entry]++
  entries.forEach((entry, index) => {
    const count = counts[index]
    if (count < entry.occur.min) {
      unfilled(errors, entry.path, `'${entry.label}' is needed ${entry.occur.min} time(s), not ${count}`)
    }
    if (entry.occur.max != null && count > entry.occur.max) {
      fail(errors, entry.path, `'${entry.label}' is allowed ${entry.occur.max} time(s), not ${count}`)
    }
  })
}

function readText(value: CborValue): unknown {
  const text = value.kind == 'scalar' ? value.text : ''
  return value.kind == 'scalar' && value.source?.toJS() === text ? value.source : text
}

/** Tags 2 and 3 can also encode integers small enough for major types 0 and 1. */
function numberValue(item: CborItem): unknown {
  if (item instanceof CborTag) return bignumValue(item.tag, item.content)
  return item.toJS({ integerAs: 'bigint' })
}

function literalValue(literal: unknown, value: CborValue) {
  const source = value.kind == 'enum' || value.kind == 'const' ? value.source : undefined
  return source && matchesLiteral(literal, source) ? source : literal
}

/** Without an explicit width the library uses the shortest exact encoding. */
function precisionOf(item: CborFloat): FloatPrecision {
  if (item.precision) return item.precision
  const size = item.toCBOR().length
  return size == 3 ? 'half' : size == 5 ? 'single' : 'double'
}

function parseInteger(text: string): bigint | undefined {
  const match = /^([+-]?)(\d+|0x[\da-f]+|0o[0-7]+|0b[01]+)$/i.exec(text)
  if (!match) return
  const [, sign, digits] = match
  return sign == '-' ? -BigInt(digits) : BigInt(digits)
}

function readNumber(field: Extract<CborField, { kind: 'number' }>, value: CborValue, errors: CborValueError[]): unknown {
  const scalar = value.kind == 'scalar' ? value : undefined
  const text = scalar?.text.trim()
  if (!text) return unfilled(errors, field.path, 'a number is needed here')
  const source = scalar.source && matchesNumberType(field, scalar.source) ? scalar.source : undefined

  // Parse integer literals before converting to a float. Number() can lose digits
  // even when the input is hexadecimal, octal or binary.
  const integer = parseInteger(text)
  if (field.integer && integer == null) return fail(errors, field.path, 'a whole number is needed here')

  if (integer != null && field.integer !== false) {
    if (outOfBounds(integer, field)) return fail(errors, field.path, boundsMessage(field))
    // Major types 0 and 1 have a 64-bit argument. Larger integers require tags 2 or 3.
    const large = needsBignum(integer)
    if (!field.big && large) {
      return fail(errors, field.path, `outside the CBOR integer range for ${field.type}`)
    }
    if (source && numberValue(source) === integer) return source
    const tag = source instanceof CborTag ? source : undefined
    return field.big == 'required' || tag ? bignumTag(integer, tag) : integer
  }

  const n = integer === 0n && text.startsWith('-') ? -0 : Number(integer ?? text)
  if (Number.isNaN(n) && text != 'NaN') return fail(errors, field.path, 'a number is needed here')
  const exact = integer == null ? floatRoundTrips(text, n) : Number.isFinite(n) && BigInt(n) === integer
  if (!exact) {
    return fail(errors, field.path, `cannot represent this number exactly as ${field.type}`)
  }
  if (outOfBounds(n, field)) return fail(errors, field.path, boundsMessage(field))
  if (source instanceof CborFloat && Object.is(source.value, n)) return source
  const float = new CborFloat(n)
  if (!field.precisions) return float
  const widths: FloatPrecision[] = ['half', 'single', 'double']
  const needed = precisionOf(float)
  if (field.precisions.includes(needed)) return float
  const precision = field.precisions.find(p => widths.indexOf(p) > widths.indexOf(needed))
  if (!precision) return fail(errors, field.path, `cannot represent this number exactly as ${field.type}`)
  return new CborFloat(n, { precision })
}

function readBytes(field: Extract<CborField, { kind: 'bytes' }>, value: CborValue, errors: CborValueError[]): unknown {
  const text = value.kind == 'scalar' ? value.text : ''
  const encoding = (value.kind == 'scalar' ? value.encoding : undefined) ?? 'hex'

  let bytes: Uint8Array
  try {
    bytes = decodeBytes(text, encoding)
  } catch (error) {
    return fail(errors, field.path, errorMessage(error))
  }
  const source = value.kind == 'scalar' ? value.source : undefined
  const original = source?.toJS()
  return original instanceof Uint8Array && original.length == bytes.length && bytes.every((b, i) => b == original[i])
    ? source : bytes
}

function readAny(field: CborField, value: CborValue, errors: CborValueError[], parse: (text: string) => CborItem): unknown {
  const text = (value.kind == 'scalar' ? value.text : '').trim()
  if (!text) return unfilled(errors, field.path, 'a value is needed here, written as CBOR text')
  try {
    return parse(text)
  } catch (error) {
    return fail(errors, field.path, errorMessage(error))
  }
}

function untag(item: CborItem, field: CborField, widths?: CborTag['encodingWidth'][]): CborItem | undefined {
  for (const tag of field.tags ?? []) {
    if (!(item instanceof CborTag) || item.tag !== BigInt(tag)) return undefined
    widths?.push(item.encodingWidth)
    item = item.content
  }
  return item
}

/** Matching alternatives and filling the form use the same assignment of items to entries. */
interface Member { entry: number, key?: CborItem, value: CborItem }

function membersOf(field: Extract<CborField, { kind: 'map' | 'array' }>, item: CborItem, budget: ImportBudget): Member[] | undefined {
  if (field.kind == 'array' && item instanceof CborArray) return matchArray(field.entries, item.items, 'fields', budget).rows
  if (field.kind == 'map' && item instanceof CborMap) {
    const rows = matchMap(field.entries, item.entries, 'fields', budget)
    if (!rows) throw new Error('map contains keys not represented by the schema')
    return rows
  }
}

/** Alternatives can declare the same typed key with different values. */
function indexFixedKeys(entries: CborEntry[]) {
  const fixedKeys = new Map<unknown, number[]>()
  entries.forEach(({ key }, index) => {
    if (key?.kind != 'fixed') return
    const id = literalKey(key.value)
    const candidates = fixedKeys.get(id)
    if (candidates) candidates.push(index)
    else fixedKeys.set(id, [index])
  })
  return fixedKeys
}

function matchMap(
  entries: CborEntry[], pairs: [CborItem, CborItem][], mode: 'exact' | 'fields', budget: ImportBudget,
): Member[] | undefined {
  if (!pairs.length && mode == 'fields') return []
  const fixed = indexFixedKeys(entries)
  const dynamic = entries.flatMap((e, i) => e.key?.kind == 'open' || e.inlineGroup ? [i] : [])
  const slots = entries.map<MapSlot>(({ occur, key }) => ({
    ...occur, preferred: key?.kind == 'fixed', candidates: [], next: 0,
  }))
  const fallback: number[] = []

  for (const [p, pair] of pairs.entries()) {
    const [key, value] = pair
    const bigKey = key instanceof CborTag ? bignumValue(key.tag, key.content) : undefined
    const keys = fixed.size ? fixed.get(literalKey(key)) ?? (needsBignum(bigKey) ? fixed.get(bigKey) : undefined) ?? [] : []
    const cut = keys.find(i => entries[i].cut)
    const options = keys.concat(cut == null ? dynamic : dynamic.filter(i => i < cut))
    if (!options.length) return
    fallback.push(options[0])
    for (const index of options) {
      spendStep(budget)
      const entry = entries[index]
      if (mode == 'exact' || options.length > 1) {
        if (entry.key?.kind == 'open' && !fits(entry.key.field, key, budget)) continue
        if (!fits(entry.value, entry.inlineGroup ? new CborMap([pair]) : value, budget)) continue
      }
      slots[index].candidates.push(p)
    }
  }

  const owner = assignPairs(slots, pairs.length, mode, budget)
  if (!owner) return
  // Keep wire order and leave invalid values editable in Fields.
  return pairs.map((pair, p) => {
    const entry = owner.get(p) ?? fallback[p]
    return { entry, key: pair[0], value: entries[entry].inlineGroup ? new CborMap([pair]) : pair[1] }
  })
}

interface MapSlot extends CborOccur {
  preferred: boolean
  candidates: number[]
  next: number
}

/** Fill required occurrences first. A pair can change owners only if the
 * previous owner can replace it, possibly by moving another pair. */
function assignPairs(slots: MapSlot[], size: number, mode: 'exact' | 'fields', budget: ImportBudget) {
  const owner = new Map<number, number>()
  function claim(index: number, seen = new Set<number>()): boolean {
    if (seen.has(index)) return false
    seen.add(index)
    const slot = slots[index]
    // Once assigned, a pair never becomes free again.
    while (slot.next < slot.candidates.length) {
      const pair = slot.candidates[slot.next++]
      if (!owner.has(pair)) {
        owner.set(pair, index)
        return true
      }
    }
    for (const pair of slot.candidates) {
      spendStep(budget)
      if (claim(owner.get(pair), seen)) {
        owner.set(pair, index)
        return true
      }
    }
    return false
  }

  for (const [index, { min }] of slots.entries()) {
    for (let n = 0; n < min; n++) {
      if (claim(index)) continue
      if (mode == 'exact') return
      break
    }
  }
  // Reserve fixed keys before wildcards, preferring slots with fewer candidates.
  const optional = [...slots.entries()].filter(([, slot]) => slot.min != slot.max)
  optional.sort(([, a], [, b]) => Number(b.preferred) - Number(a.preferred) || a.candidates.length - b.candidates.length)
  for (const [index, { min, max = Infinity }] of optional) {
    if (owner.size == size) break
    for (let n = min; n < max && owner.size < size; n++) {
      if (!claim(index)) break
    }
  }
  if (mode == 'fields' || owner.size == size) return owner
}

function spendStep(budget: ImportBudget) {
  if (--budget.steps < 0) throw new Error('Too many possible group matches. Use Text for this value.')
}

/** A group matches a prefix of the parent array. Its wrapper exists only in the form. */
function groupAt(field: CborField, items: CborItem[], start: number, limit: number, budget: ImportBudget): CborArray | undefined {
  let longest = start
  for (const option of field.kind == 'choice' ? field.options : [field]) {
    if (option.kind != 'array') continue
    const { end } = matchArray(option.entries, items, 'prefix', budget, start, limit)
    if (end != null && end > longest) longest = end
  }
  if (longest > start) return new CborArray(items.slice(start, longest))
}

function matchArray(
  entries: CborEntry[], items: CborItem[], mode: 'exact' | 'prefix' | 'fields',
  budget: ImportBudget, offset = 0, limit = items.length,
) {
  const rows: Member[] = []
  const failed = new Set<string>()
  // Leave at least one item per required row for the rest of the tuple.
  const required = new Array<number>(entries.length + 1)
  required[entries.length] = 0
  for (let i = entries.length - 1; i >= 0; i--) required[i] = required[i + 1] + entries[i].occur.min

  // A repeated choice can also match a later required field. Give items back
  // until the rest of the tuple fits, remembering splits that already failed.
  function assign(index: number, position: number, strict: boolean): number | undefined {
    if (index == entries.length) return mode == 'prefix' || position == limit ? position : undefined
    if (strict && position + required[index] > limit) return
    const key = index + ':' + position
    if (strict && failed.has(key)) return
    const entry = entries[index]
    const start = rows.length
    const { min, max = Infinity } = entry.occur
    const width = (item: CborItem) => entry.inlineGroup && item instanceof CborArray ? item.items.length : 1
    const seen = entry.inlineGroup ? new Set<string>() : undefined
    const last = strict ? limit - required[index + 1] : limit
    let until = last
    while (true) {
      spendStep(budget)
      const count = rows.length - start
      if (position < until && count < max) {
        const value = entry.inlineGroup ? groupAt(entry.value, items, position, until, budget) : items[position]
        if (value && (entry.inlineGroup || !strict || fits(entry.value, value, budget))) {
          const next = position + width(value)
          // Partitions with the same end and repetition count have identical suffixes.
          // After an unbounded group reaches its minimum, the count no longer matters.
          if (seen) {
            const repeats = max == Infinity ? Math.min(count + 1, min) : count + 1
            const state = next + ':' + repeats
            if (seen.has(state)) {
              until = next - 1
              continue
            }
            seen.add(state)
          }
          rows.push({ entry: index, value })
          position = next
          until = last
          continue
        }
      }
      if (!strict || count >= min) {
        const end = assign(index + 1, position, strict)
        if (!strict || end != null) return end
      }
      if (!count) break
      // Retry a shorter group if its optional tail consumed the next row.
      until = position - 1
      position -= width(rows.pop().value)
    }
    failed.add(key)
  }

  // Fixed positions and a single trailing repetition need no search. Keep
  // nonmatching items visible for validation when no valid split exists.
  const grouped = entries.some(e => e.inlineGroup)
  const ambiguous = entries.some((e, i) => i < entries.length - 1 && e.occur.min != e.occur.max)
  const end = mode != 'fields' || grouped || ambiguous ? assign(0, offset, true) : undefined
  if (mode == 'fields' && end == null) {
    if (grouped) throw new Error('array items do not match the groups in the schema')
    if (assign(0, offset, false) == null) throw new Error('array contains more items than the schema allows')
  }
  return { rows, end }
}

function requiredRows(entry: CborEntry, index: number): CborRow[] {
  return Array.from({ length: entry.occur.min }, () => rowOf(entry, index))
}

function fail(errors: CborValueError[], path: string, message: string): undefined {
  errors.push({ path, message, kind: 'invalid' })
  return undefined
}

export function markedFields(errors: CborValueError[]): Map<CborValue, string> {
  const marked = new Map<CborValue, string>()
  for (const { kind, target, message } of errors) {
    if (kind == 'invalid' && target && !marked.has(target)) marked.set(target, message)
  }
  return marked
}

function unfilled(errors: CborValueError[], path: string, message: string): undefined {
  errors.push({ path, message, kind: 'missing' })
  return undefined
}

function outOfBounds(value: number | bigint, field: Extract<CborField, { kind: 'number' }>): boolean {
  return (field.min === 0 && value < 0) || (field.max === -1 && value >= 0)
}

function boundsMessage(field: Extract<CborField, { kind: 'number' }>): string {
  return field.min === 0 ? '0 or more' : '-1 or less'
}

/** Change the display of a byte field without changing the payload. */
export function reformatBytes(value: CborScalarValue, encoding: BytesEncoding): CborScalarValue {
  const bytes = decodeBytes(value.text, value.encoding ?? 'hex')
  let text: string
  switch (encoding) {
    case 'hex':
      text = toHex(bytes)
      break
    case 'base64':
      text = btoa(bytesToBinaryString(bytes))
      break
    case 'utf8':
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
      break
  }
  return { ...value, encoding, text }
}

function decodeBytes(text: string, encoding: BytesEncoding): Uint8Array {
  if (encoding == 'utf8') return new TextEncoder().encode(text)
  if (encoding == 'base64') return binaryStringToBytes(atob(text.trim()))

  const hex = text.replace(/\s+/g, '')
  if (hex.length % 2 != 0) throw new Error('a hex string needs two characters per byte')
  if (hex.length > 0 && !/^[0-9a-fA-F]+$/.test(hex)) throw new Error('only hex characters are allowed here')

  return hexBytes(hex)
}

/** Compare CDDL literals by value and CBOR type while keeping the original item for writing. */
export function literalKey(value: unknown): unknown {
  if (value instanceof CborFloat) return value.value
  if (value instanceof CborTag) {
    const inner = literalKey(value.content)
    return `tag:${value.tag}:${typeof inner}:${String(inner)}`
  }
  if (value instanceof CborItem) value = value.toJS()
  if (typeof value == 'number') return BigInt(value)
  if (typeof value == 'string') return 'text:' + value
  if (value instanceof Uint8Array) return 'bytes:' + toHex(value)
  if (CBOR.Simple.is(value)) return 'simple:' + CBOR.Simple.get(value)
  return value
}

function matchesLiteral(value: unknown, item: CborItem): boolean {
  if (value instanceof CborTag && !(item instanceof CborTag)) return false
  if (typeof value == 'bigint' && needsBignum(value) && item instanceof CborTag) {
    return bignumValue(item.tag, item.content) === value
  }
  return literalKey(value) === literalKey(item)
}
