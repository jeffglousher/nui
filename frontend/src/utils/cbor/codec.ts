import { CBOR, createERefExtension, type CborExtension } from '@cbortech/cbor'
import {
  CborArray, CborBigNint, CborBigUint, CborByteString, CborEmbeddedCBOR, CborFloat,
  CborIndefiniteByteString, CborIndefiniteTextString, type CborItem, CborMap, CborNint, CborTag, CborTextString, CborUint,
} from '@cbortech/cbor/ast'
import {
  CDDL, type CddlSchema as CompiledCddl, type CddlGroup, type CddlGroupEntry,
  type CddlOccur, type CddlRule, type CddlType, type CddlType1, type CddlRef,
} from '@cbortech/cbor/cddl'
import { tokenize } from '@cbortech/cbor/cdn'
import type { CborDecodedData, CddlSchema, CddlValidation } from '@/types/Cbor'

const BIGNUM_LIMIT = 1n << 64n

export function needsBignum(n: unknown): boolean {
  return typeof n == 'bigint' && (n < -BIGNUM_LIMIT || n >= BIGNUM_LIMIT)
}

export function bignumValue(tag: bigint, content: CborItem): bigint | undefined {
  if ((tag != 2n && tag != 3n) || content instanceof CborTag) return
  const bytes = content.toJS()
  if (!(bytes instanceof Uint8Array)) return
  const n = BigInt('0x' + (toHex(bytes) || '0'))
  return tag == 2n ? n : -1n - n
}

export function bignumTag(n: bigint, source?: CborTag): CborTag {
  const magnitude = (n < 0n ? -1n - n : n).toString(16)
  const hex = magnitude.length % 2 ? '0' + magnitude : magnitude
  return new CborTag(n < 0n ? 3n : 2n, new CborByteString(hexBytes(hex)), source)
}

export function hexBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2)
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return bytes
}

// The library reads bigValue for arithmetic and content for #6.N(bstr).
// Its default constructors strip leading zeros from content.
class PaddedUint extends CborBigUint {
  constructor(value: bigint, override readonly content: CborByteString) { super(value) }
}

class PaddedNint extends CborBigNint {
  constructor(value: bigint, override readonly content: CborByteString) { super(value) }
}

function tagPreserver(numeric: boolean): CborExtension {
  // Interpret numeric tags literally. Date conversion drops raw NaN bits,
  // and the diagnostic ellipsis extension makes tag 888 match any schema.
  const tagNumbers = [1n, 2n, 3n, 24n, 888n]
  return {
    tagNumbers,
    parseTag(tag, content) {
      if (!tagNumbers.includes(tag)) return
      if (numeric && (tag == 2n || tag == 3n)) {
        // Converting a padded magnitude to a bigint would change its byte-string constraints.
        if (content instanceof CborByteString && content.value.length > 8 && content.value[0] == 0) {
          const n = bignumValue(tag, content)
          if (n >= BIGNUM_LIMIT) return new PaddedUint(n, content)
          if (n < -BIGNUM_LIMIT) return new PaddedNint(n, content)
        }
        return
      }
      // Check embedded data without replacing its bytes with a re-encoded inner item.
      if (tag == 24n) {
        const bytes = content.toJS()
        if (!(bytes instanceof Uint8Array) || content instanceof CborTag) {
          throw new Error('Tag 24 requires a byte string containing one CBOR item')
        }
        wireCbor.fromCBOR(bytes)
      }
      return new CborTag(tag, content)
    },
  }
}

const wireTags = tagPreserver(false)
// CDDL compares bignums numerically. Editors also need the original tag and padding.
const numericCbor = new CBOR({ silent: true, unresolvedExtension: 'error', extensions: [tagPreserver(true)] })
export const wireCbor = new CBOR({ silent: true, unresolvedExtension: 'error', extensions: [wireTags] })

export interface CompileResult {
  compiled?: CompiledCddl
  error?: string
}

const COMPILED_CACHE_SIZE = 32
const compiledCache = new Map<string, CompileResult>()

export function compileCddl(content: string): CompileResult {
  const cached = compiledCache.get(content)
  if (cached) return cached

  let result: CompileResult
  try {
    result = { compiled: CDDL.compile(content) }
  } catch (error) {
    result = { error: errorMessage(error) }
  }

  if (compiledCache.size >= COMPILED_CACHE_SIZE) {
    const oldest = compiledCache.keys().next().value
    if (oldest != null) compiledCache.delete(oldest)
  }
  compiledCache.set(content, result)
  return result
}

// The editor preserves tag bytes. CDDL uses the library's numeric bignum
// representation and interprets a diagnostic ellipsis as its literal wire tag.
const validationItems = new WeakMap<CborItem, CborItem>()
function validationItem(item: CborItem): CborItem {
  const cached = validationItems.get(item)
  if (cached) return cached
  const tagged = someItem(item, node => node instanceof CborTag && (node.tag == 2n || node.tag == 3n || node.tag == 888n))
  const input = tagged ? numericCbor.fromCBOR(item.toCBOR()) : item
  validationItems.set(item, input)
  return input
}

// Prelude types that cannot match tag 2 or 3 (bignums).
const NON_BIGNUM_PRELUDE = new Set([
  'uint', 'nint', 'int', 'bstr', 'bytes', 'tstr', 'text',
  'float', 'float16', 'float32', 'float64', 'float16-32', 'float32-64',
  'number', 'bool', 'true', 'false', 'nil', 'null', 'undefined',
  'tdate', 'time', 'uri', 'b64url', 'b64legacy', 'regexp', 'mime-message', 'encoded-cbor',
])

interface RuleFlags {
  mapRollback: boolean
  embedded: boolean
  numericBignum: boolean
  mixedFloatBound: boolean
}

const ruleFlagsCache = new WeakMap<CompiledCddl, Map<string, RuleFlags>>()

function hasVarOccur(occur?: CddlOccur): boolean {
  if (!occur) return false
  if (occur.marker == '?' || occur.marker == '+') return true
  return (occur.min ?? 0) !== (occur.max ?? Infinity)
}

function hasFiniteMax(occur?: CddlOccur): boolean {
  return !occur || occur.marker == '?' || (occur.marker == '*' && occur.max != null)
}

function isStrictUniqueFixedKey(entry: CddlGroupEntry): boolean {
  if (entry.kind != 'entry' || !entry.memberKey) return false
  const key = entry.memberKey
  if (key.kind == 'bareword') return true
  if (key.kind != 'value') return false
  if (key.key.type == 'text' || key.key.type == 'bytes') return true
  if (key.key.type != 'int') return false
  return !needsBignum(BigInt(key.key.value))
}

interface SubGroup {
  key: unknown
  choices: readonly (readonly CddlGroupEntry[])[]
}

function ruleChoices(defs: readonly CddlRule[]): readonly (readonly CddlGroupEntry[])[] {
  return defs.flatMap(d => d.body.kind == 'entry-group' && !d.body.occur ? d.body.group.choices : [[d.body]])
}

function resolveSubGroup(entry: CddlGroupEntry, schema: CompiledCddl): SubGroup | undefined {
  if (entry.kind == 'entry-group') return { key: entry.group, choices: entry.group.choices }
  if (entry.memberKey || entry.value.alternatives.length != 1 || entry.value.alternatives[0].op) return
  const target = entry.value.alternatives[0].target
  if (target.kind == 'unwrap') {
    const visited = new Set<string>()
    let ref = target.ref
    for (let depth = 0; ref && depth < 32; depth++) {
      if (visited.has(ref.name)) return { key: ref, choices: [] }
      visited.add(ref.name)
      const defs = schema.rules.get(ref.name)
      if (!defs?.length) return { key: ref, choices: [] }
      if (!isTypeRule(defs)) return { key: defs, choices: ruleChoices(defs) }
      const alt = ruleType(defs[0].body)?.alternatives
      if (alt?.length != 1 || alt[0].op) return { key: ref, choices: [] }
      const inner = alt[0].target
      if (inner.kind == 'map' || inner.kind == 'array') return { key: inner.group, choices: inner.group.choices }
      ref = inner.kind == 'ref' ? inner : undefined
    }
    return { key: target, choices: [] }
  }
  if (target.kind == 'ref') {
    const defs = schema.rules.get(target.name)
    if (!defs) return target.name.startsWith('$$') ? { key: target.name, choices: [] } : undefined
    if (isTypeRule(defs)) return
    return { key: defs, choices: ruleChoices(defs) }
  }
}

function mapHasRollbackHazard(
  rootKey: unknown,
  rootChoices: readonly (readonly CddlGroupEntry[])[],
  schema: CompiledCddl,
): boolean {
  const memo = [new Map<unknown, boolean>(), new Map<unknown, boolean>()]
  const active = [new Set<unknown>(), new Set<unknown>()]

  function walk(key: unknown, choices: readonly (readonly CddlGroupEntry[])[], finiteTypeAfter: boolean): boolean {
    const slot = finiteTypeAfter ? 1 : 0
    const cached = memo[slot].get(key)
    if (cached !== undefined) return cached
    if (active[slot].has(key)) return false
    active[slot].add(key)
    let hazard = false
    try {
      for (const entries of choices) {
        let finiteAfter = finiteTypeAfter
        for (let i = entries.length - 1; i >= 0; i--) {
          const entry = entries[i]
          const nested = resolveSubGroup(entry, schema)
          if (nested) {
            if (hasVarOccur(entry.occur) && finiteAfter) { hazard = true; break }
            if (walk(nested.key, nested.choices, finiteAfter)) { hazard = true; break }
          } else if (hasFiniteMax(entry.occur)) {
            // Strict CBOR rejects duplicate text/bytes/64-bit int keys, not float (-0.0/0.0) or padded bignums.
            const optionalFixed = isStrictUniqueFixedKey(entry)
              && (entry.occur?.marker == '?' || (entry.occur?.marker == '*' && (entry.occur.min ?? 0) == 0))
            if (!optionalFixed) finiteAfter = true
          }
        }
        if (hazard) break
      }
    } finally {
      active[slot].delete(key)
    }
    memo[slot].set(key, hazard)
    return hazard
  }
  return walk(rootKey, rootChoices, false)
}

function isNumericBignumConstraint(
  part: CddlType1,
  schema: CompiledCddl,
  generics: ReadonlySet<string>,
  shadowedPrelude: boolean,
): boolean {
  if (!part.op) return false
  if (part.op.kind == 'range') {
    return !(part.target.kind == 'value' && part.target.type == 'float')
  }
  const op = part.op.name
  if (op != 'lt' && op != 'le' && op != 'gt' && op != 'ge' && op != 'eq' && op != 'ne' && op != 'default' && op != 'plus') {
    return false
  }
  if (!shadowedPrelude && part.target.kind == 'ref'
    && !generics.has(part.target.name)
    && !schema.rules.has(part.target.name)
    && NON_BIGNUM_PRELUDE.has(part.target.name)) {
    return false
  }
  if ((op == 'eq' || op == 'ne' || op == 'default') && part.controller?.kind == 'value'
    && (part.controller.type == 'text' || part.controller.type == 'bytes')) {
    return false
  }
  return true
}

function isFloatBoundController(node: unknown, schema: CompiledCddl, seen = new Set<string>()): boolean {
  if (!node || typeof node != 'object') return false
  const part = node as { kind?: string, type?: unknown, name?: string, alternatives?: CddlType1[] }
  if (part.kind == 'value') return part.type == 'float'
  if (part.kind == 'paren' && part.type && typeof part.type == 'object') {
    const alts = (part.type as CddlType).alternatives
    return alts.some(a => !a.op && isFloatBoundController(a.target, schema, seen))
  }
  if (part.kind == 'ref' && part.name) {
    if (seen.has(part.name)) return false
    seen.add(part.name)
    const defs = schema.rules.get(part.name)
    // A generic parameter or unresolved ref could bind to a float literal.
    if (!defs) return true
    return defs.some(d => {
      const t = ruleType(d.body)
      return !t || t.alternatives.some(a => a.op != null || isFloatBoundController(a.target, schema, seen))
    })
  }
  return false
}

function ruleFlags(schema: CompiledCddl, rule: string): RuleFlags {
  let byRule = ruleFlagsCache.get(schema)
  if (!byRule) {
    byRule = new Map()
    ruleFlagsCache.set(schema, byRule)
  }
  const cached = byRule.get(rule)
  if (cached) return cached

  const flags: RuleFlags = { mapRollback: false, embedded: false, numericBignum: false, mixedFloatBound: false }
  const shadowedPrelude = [...schema.rules.keys()].some(name => NON_BIGNUM_PRELUDE.has(name))
  const seen = new Set([rule])
  function visit(node: unknown, generics: ReadonlySet<string>): void {
    if (!node || typeof node != 'object' || node instanceof Uint8Array) return
    const part = node as CddlType1 | CddlGroup | CddlRef | CddlRule | { kind?: string, type?: string, value?: unknown, group?: CddlGroup }
    if ('assign' in part && 'body' in part) {
      const next = part.generics?.length ? new Set([...generics, ...part.generics]) : generics
      visit(part.body, next)
      return
    }
    if (part.kind == 'ref' && 'name' in part && !generics.has(part.name) && !seen.has(part.name)) {
      seen.add(part.name)
      visit(schema.rules.get(part.name), new Set())
    }
    if (part.kind == 'map' && 'group' in part && part.group && !flags.mapRollback) {
      if (mapHasRollbackHazard(part.group, part.group.choices, schema)) flags.mapRollback = true
    }
    if (part.kind == 'type1') {
      const t1 = part as CddlType1
      if (t1.op?.kind == 'ctl' && (t1.op.name == 'cbor' || t1.op.name == 'cborseq')) flags.embedded = true
      if (!flags.numericBignum && isNumericBignumConstraint(t1, schema, generics, shadowedPrelude)) flags.numericBignum = true
      if (!flags.mixedFloatBound && t1.op?.kind == 'ctl'
        && (t1.op.name == 'lt' || t1.op.name == 'le' || t1.op.name == 'gt' || t1.op.name == 'ge')
        && isFloatBoundController(t1.controller, schema)) {
        flags.mixedFloatBound = true
      }
    }
    if (part.kind == 'value' && 'type' in part && part.type == 'int' && !flags.numericBignum) {
      if (needsBignum(BigInt(part.value as number | bigint))) flags.numericBignum = true
    }
    for (const child of Object.values(node)) visit(child, generics)
  }
  visit(schema.rules.get(rule), new Set())
  byRule.set(rule, flags)
  return flags
}

function isByteString(item: CborItem) {
  return item instanceof CborByteString || item instanceof CborIndefiniteByteString || item instanceof CborEmbeddedCBOR
}

function isNonNumericBignum(node: CborItem): boolean {
  return node instanceof CborTag
    && !(node instanceof CborBigUint) && !(node instanceof CborBigNint)
    && (node.tag == 2n || node.tag == 3n)
    && bignumValue(node.tag, node.content) != null
}

function isImpreciseFloatInt(node: CborItem): boolean {
  let n: bigint | undefined
  if (node instanceof CborUint || node instanceof CborNint) n = node.value
  else if (node instanceof CborBigUint || node instanceof CborBigNint) n = node.bigValue
  else if (node instanceof CborTag && (node.tag == 2n || node.tag == 3n)) n = bignumValue(node.tag, node.content)
  if (n == null) return false
  const f = Number(n)
  return !Number.isFinite(f) || BigInt(f) !== n
}

function isInvalidTag24(node: CborItem): boolean {
  if (!(node instanceof CborTag) || node.tag != 24n) return false
  const bytes = node.content.toJS()
  if (!(bytes instanceof Uint8Array) || node.content instanceof CborTag) return true
  try {
    wireCbor.fromCBOR(bytes)
    return false
  } catch {
    return true
  }
}

// Embedded .cbor/.cborseq in @cbortech/cbor 0.27.3 decodes with default CBOR options,
// turning tag 888 into a wildcard, normalizing tag 1/2/3/24 bytes, and skipping chunked tag 24 checks.
const embeddedLossCache = new WeakMap<CborItem, number>()

function hasLossyEmbeddedBytes(bytes: Uint8Array, checkBignum: boolean, checkFloatInt: boolean, depth = 0): boolean {
  if (depth > 64) return true
  let items: CborItem[]
  try {
    items = [...CBOR.fromCBORSeq(bytes, { silent: true })]
  } catch {
    // Invalid CBOR bytes cannot be matched by .cbor/.cborseq.
    return false
  }
  let offset = 0
  for (const item of items) {
    const encoded = item.toCBOR()
    if (offset + encoded.length > bytes.length || encoded.some((b, i) => b !== bytes[offset + i])) return true
    offset += encoded.length
    if (someItem(item, node =>
      (node instanceof CborTag && node.tag == 888n)
      || isInvalidTag24(node)
      || (checkBignum && isNonNumericBignum(node))
      || (checkFloatInt && isImpreciseFloatInt(node))
      || (isByteString(node) && hasLossyEmbeddedBytes(node.toJS() as Uint8Array, checkBignum, checkFloatInt, depth + 1))
    )) return true
  }
  return offset !== bytes.length
}

function itemHasLossyEmbedded(item: CborItem, checkBignum: boolean, checkFloatInt: boolean): boolean {
  const seenBit = 1 << (((checkBignum ? 1 : 0) | (checkFloatInt ? 2 : 0)) * 2)
  const valBit = seenBit << 1
  const mask = embeddedLossCache.get(item) ?? 0
  if (mask & seenBit) return (mask & valBit) != 0
  const lossy = someItem(item, node =>
    isByteString(node) && hasLossyEmbeddedBytes(node.toJS() as Uint8Array, checkBignum, checkFloatInt))
  embeddedLossCache.set(item, mask | seenBit | (lossy ? valBit : 0))
  return lossy
}

// @cbortech/cbor 0.27.3 can misclassify these constructs in either direction.
// Report the limitation explicitly instead of rebuilding a validation engine in NUI.
function unsupportedReason(schema: CompiledCddl, rule: string, item: CborItem, input: CborItem): string | undefined {
  const flags = ruleFlags(schema, rule)
  if (flags.mapRollback && (someItem(item, node => node instanceof CborMap)
    || (flags.embedded && someItem(item, isByteString)))) {
    return 'the library cannot reliably check a map with an optional or repeated group before other entries'
  }
  if (flags.numericBignum && someItem(input, isNonNumericBignum)) {
    return 'the library cannot compare small or chunked bignums numerically'
  }
  if (flags.mixedFloatBound && someItem(input, isImpreciseFloatInt)) {
    return 'the library cannot compare large integers against floating-point bounds without rounding'
  }
  if (flags.embedded && itemHasLossyEmbedded(item, flags.numericBignum, flags.mixedFloatBound)) {
    return 'the library cannot verify embedded CBOR without changing the data'
  }
}

function unchecked(rule: string, reason: string): CddlValidation {
  return { valid: undefined, errors: [], warnings: [`Cannot validate '${rule}': ${reason}`] }
}

function validationOptions(rule: string) {
  return { rule, features: ['cbor'] }
}

export function checkRule(schema: CompileResult, rule: string, item: CborItem): CddlValidation {
  const { compiled, error } = schema
  if (!compiled) return { valid: false, errors: [error ?? 'CDDL compile failed'] }
  try {
    const input = validationItem(item)
    const result = compiled.validate(input, validationOptions(rule))
    const limit = result.errors.find(error => error.message.startsWith('validation aborted:'))
    if (limit) return unchecked(rule, formatValidationError(limit))
    // A disabled alternative is normal for .feature switches (RFC 9165 figure 9).
    const skipped = result.warnings?.filter(w => !w.message.startsWith('feature "'))
    const reason = unsupportedReason(compiled, rule, item, input)
    if (reason) return unchecked(rule, reason)
    if (!result.valid) return { valid: false, errors: result.errors.map(formatValidationError) }
    if (skipped?.length) {
      // A target-only match is insufficient for detection or a "matches" badge.
      const reasons = skipped.map(w => w.message.replace('; matching the target only', ''))
      return unchecked(rule, [...new Set(reasons)].join('. '))
    }
    return { valid: true, errors: [] }
  } catch (error) {
    return unchecked(rule, errorMessage(error))
  }
}

function formatValidationError(error: { message: string; path?: string }): string {
  const path = error.path && error.path !== '/' ? error.path : null
  return path ? `${path}: ${error.message}` : error.message
}

export function binaryStringToBytes(binaryString: string): Uint8Array {
  const bytes = new Uint8Array(binaryString.length)
  for (let i = 0; i < binaryString.length; i++) {
    bytes[i] = binaryString.charCodeAt(i) & 0xff
  }
  return bytes
}

export function bytesToBinaryString(bytes: Uint8Array): string {
  let binaryString = ''
  for (let i = 0; i < bytes.length; i++) {
    binaryString += String.fromCharCode(bytes[i])
  }
  return binaryString
}

function toJsonSafe(item: CborItem): unknown {
  // A JS value holds only one tag, so read each layer from the parsed tree.
  if (item instanceof CborTag) {
    const tag = item.tag > Number.MAX_SAFE_INTEGER ? String(item.tag) : Number(item.tag)
    return { tag, value: toJsonSafe(item.content) }
  }
  if (item instanceof CborArray) return item.items.map(toJsonSafe)
  if (item instanceof CborMap) {
    const entries = item.entries.map(([key, entry]) => [toJsonSafe(key), toJsonSafe(entry)])
    return item.entries.every(([key]) => key instanceof CborTextString || key instanceof CborIndefiniteTextString)
      ? Object.fromEntries(entries)
      : entries
  }

  if (item instanceof CborFloat && needsExactInteger(item.value)) return floatText(item)
  const value = item.toJS()
  if (value === undefined) return null
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'number' && !Number.isFinite(value)) return String(value)
  if (value instanceof Uint8Array) return `h'${toHex(value)}'`
  if (CBOR.Simple.is(value)) return `simple(${CBOR.Simple.get(value)})`
  return value
}

export function decodeCborPayload(binaryData: string): CborDecodedData {
  return readCborPayload(binaryData).decoded
}

export function readCborPayload(binaryData: string): { decoded: CborDecodedData, item?: CborItem } {
  if (!binaryData) return { decoded: { success: true, dataJson: '' } }

  const bytes = binaryStringToBytes(binaryData)
  let items: CborItem[]
  try {
    items = [...wireCbor.fromCBORSeq(bytes)]
  } catch (error) {
    return { decoded: { success: false, error: `CBOR decode failed: ${errorMessage(error)}` } }
  }

  let data: unknown
  try {
    const item = items.length == 1 ? items[0] : undefined
    const shown = item ?? new CborArray(items)
    data = shown.toJS()
    // Keep decimal display for standalone large bignums; nested tags keep their raw bytes.
    if (item instanceof CborTag && item.content instanceof CborByteString) {
      const n = bignumValue(item.tag, item.content)
      if (needsBignum(n)) data = n
    }
    const json = typeof data == 'bigint' ? data.toString() : toJsonSafe(shown)
    return { item, decoded: { success: true, data, dataJson: JSON.stringify(json, null, 2) } }
  } catch (error) {
    return { decoded: { success: false, data, error: `CBOR render failed: ${errorMessage(error)}` } }
  }
}

/** RFC 8610 G.4 joins adjacent string literals. The parser expects an explicit +.
 * Use token offsets so quotes inside strings and comments never become operators. */
function normalizeNotation(text: string): string {
  if (!/["'](?:\s+(?:h|b64)?["']|\s*\/)/.test(text)) return text
  const { tokens } = tokenize(text)
  const literal = /^(TSTR|SQSTR|BYTES_HEX|BYTES_B64)$/
  const parts: string[] = []
  let start = 0
  for (let i = 1; i < tokens.length; i++) {
    const left = tokens[i - 1], right = tokens[i]
    if (right.offset > left.endOffset && literal.test(left.type) && literal.test(right.type)) {
      parts.push(text.slice(start, right.offset))
      start = right.offset
    }
  }
  return parts.concat(text.slice(start)).join('+')
}

// Normalize equivalent spellings (0.10, 1e-1) without parsing the input as a JS number.
function decimalMagnitude(text: string): string {
  const [mantissa, exponent = '0'] = text.replace(/^[+-]/, '').split(/[eE]/)
  const [whole, fraction = ''] = mantissa.split('.')
  const digits = (whole + fraction).replace(/^0+/, '')
  if (!digits) return '0'
  const power = Number(exponent) - fraction.length + digits.length
  return `0.${digits.replace(/([1-9])0+$/, '$1')}e${power}`
}

// The shortest JS spelling can round a large integer's last digits. Keep scientific notation compact.
function needsExactInteger(value: number): boolean {
  return Number.isInteger(value) && !Number.isSafeInteger(value) && !String(value).includes('e')
}

export function floatText(float: CborFloat): string {
  if (needsExactInteger(float.value)) return `${BigInt(float.value)}.0`
  return float.toCDN({ encodingIndicators: 'never', appStrings: false })
}

export function floatRoundTrips(text: string, value: number): boolean {
  if (!Number.isFinite(value)) return text.replace(/^\+/, '') == String(value)
  if (/^[+-]?0x/i.test(text)) {
    const hex = text.split(/[pP]/, 1)[0].replace(/^[+-]/, '').replace('.', '')
    const bits = (s: string) => s.replace('.', '').replace(/^0+/, '').replace(/10+$/, '1')
    return bits(BigInt(hex).toString(2)) == bits(Math.abs(value).toString(2))
  }

  const input = decimalMagnitude(text)
  const shortest = String(value)
  if (Number.isInteger(value)) {
    // Accept the codec's scientific notation, but check written-out integers digit for digit.
    if (shortest.includes('e') && /[eE]/.test(text) && input == decimalMagnitude(shortest)) return true
    return input == decimalMagnitude(String(BigInt(value)))
  }
  if (input == decimalMagnitude(shortest)) return true

  // Also accept the full exact decimal. A binary fraction n/2^k equals n*5^k/10^k.
  const [whole, fraction] = Math.abs(value).toString(2).split('.')
  const coefficient = BigInt('0b' + whole + fraction) * 5n ** BigInt(fraction.length)
  return input == decimalMagnitude(`${coefficient}e-${fraction.length}`)
}

export function parseNotation(text: string, cddl?: CompiledCddl): CborItem {
  let item: CborItem
  try {
    // Resolve e'...' / e`...` named references without triggering whole-document validation.
    const options = cddl ? { extensions: [wireTags, createERefExtension(cddl)] } : undefined
    item = wireCbor.fromCDN(normalizeNotation(text), options)
  } catch (error) {
    throw new Error(`expected a single CBOR item: ${errorMessage(error)}`)
  }
  someItem(item, node => {
    if (!(node instanceof CborFloat)) return
    const literal = node.literalSource?.replace(/_[123]$/, '')
    if (literal && !floatRoundTrips(literal, node.value)) {
      throw new Error(`cannot represent ${literal} as a float without changing its value`)
    }
  })
  return item
}

function someItem(item: CborItem, matches: (node: CborItem) => boolean | void): boolean {
  if (matches(item)) return true
  if (item instanceof CborTag) return someItem(item.content, matches)
  if (item instanceof CborArray || item instanceof CborEmbeddedCBOR) {
    return item.items.some(child => someItem(child, matches))
  }
  return item instanceof CborMap && item.entries.some(([key, value]) => someItem(key, matches) || someItem(value, matches))
}

export function formatCborItem(item: CborItem, indent?: number): string {
  return item.toCDN({
    indent, appStrings: false, sqstr: 'none', preserveNumberFormat: true,
    itemOptions(node) {
      if (!(node instanceof CborFloat)) return
      // Decimal notation loses NaN payloads and can round large integer floats.
      if (Number.isNaN(node.value)) return { floatFormat: 'app-extension', appPrefix: true, encodingIndicators: 'never' }
      if (needsExactInteger(node.value) && !node.literalSource) return { floatFormat: 'hex' }
    },
  })
}

/** Messages and KV entries can contain a sequence of independently encoded items. */
export function toCborNotation(binaryData: string): string {
  if (!binaryData) return ''
  try {
    const items = wireCbor.fromCBORSeq(binaryStringToBytes(binaryData))
    // Whitespace alone would concatenate adjacent text or byte strings.
    return Array.from(items, item => formatCborItem(item, 2)).join(',\n')
  } catch {
    // not CBOR at all: leave the payload to the notation editor to complain about
    return binaryData
  }
}

export function getRulesFromSchema(schema: CddlSchema): string[] {
  return schema?.content && !schema.error ? schemaInfo(schema).rules : []
}

export function schemaId(schema: CddlSchema): string {
  return schema.id || schema.name
}

// A directory can exceed the small cache for ad hoc CDDL. Keep compiled rules
// for the lifetime of each loaded file so scanning a list never evicts them.
const loaded = new WeakMap<CddlSchema, CompileResult & { content: string, file: string, rules: string[] }>()

export function schemaInfo(schema: CddlSchema) {
  const file = schema.name || schema.id || ''
  const cached = loaded.get(schema)
  if (cached && cached.content === schema.content && cached.file === file) return cached

  const result = compileCddl(schema.content)
  const rules: string[] = []
  for (const [name, definitions] of result.compiled?.rules ?? []) {
    if (isTypeRule(definitions) && definitions.every(d => !d.generics?.length)) rules.push(name)
  }

  const stem = file.split(/[\\/]/).pop().replace(/\.cddl$/i, '')
  rules.sort((a, b) => {
    if (a == stem) return -1
    if (b == stem) return 1
    return a.localeCompare(b)
  })
  const info = { ...result, content: schema.content, file, rules }
  loaded.set(schema, info)
  return info
}

export function isTypeRule(definitions: readonly CddlRule[]): boolean {
  return definitions.every(d => d.assign != '//=' && ruleType(d.body))
}

/** Parentheses around a single type are transparent. A trailing comma, key
 * or occurrence makes the rule a group instead. */
export function ruleType(entry: CddlGroupEntry): CddlType | undefined {
  if (entry.occur) return
  if (entry.kind == 'entry') return entry.memberKey ? undefined : entry.value
  const { choices, trailingComma } = entry.group
  if (!trailingComma && choices.length == 1 && choices[0].length == 1) return ruleType(choices[0][0])
}

export function prepareCddlSchema(schema: CddlSchema): CddlSchema {
  if (schema.error) return schema
  const { rules, error } = schemaInfo(schema)
  if (error) return { ...schema, error: `Failed to compile: ${error}` }
  if (!rules.length) {
    return { ...schema, error: 'No selectable type. Add a concrete rule that supplies the generic arguments.' }
  }
  return schema
}

export function errorMessage(error: unknown): string {
  if (error instanceof RangeError && /call stack/i.test(error.message)) {
    return 'Processing limit reached. Try fewer items or less nesting.'
  }
  return error instanceof Error ? error.message : String(error)
}

export function toHex(bytes: Uint8Array): string {
  let hex = ''
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0')
  }
  return hex
}
