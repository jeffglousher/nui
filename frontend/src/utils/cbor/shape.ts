import { CBOR } from '@cbortech/cbor'
import { CborFloat, CborItem, CborTag, type FloatPrecision } from '@cbortech/cbor/ast'
import { getPreludeRules } from '@cbortech/cbor/cddl'
import type {
  CddlArrayType,
  CddlGroup,
  CddlGroupEntry,
  CddlMapType,
  CddlOccur,
  CddlRule,
  CddlSchema as CompiledSchema,
  CddlType,
  CddlType1,
  CddlType2,
} from '@cbortech/cbor/cddl'
import {
  bignumTag, checkRule, compileCddl, type CompileResult, errorMessage, isTypeRule, needsBignum, parseNotation, ruleType, schemaInfo,
} from './codec'
import type { CddlSchema, CddlValidation } from '@/types/Cbor'

export interface CborOccur {
  min: number
  max?: number
}

export interface CborFieldBase {
  path: string
  type: string
  hint?: string
  tags?: number[]
  parse?: (text: string) => CborItem
  check?: (item: CborItem) => CddlValidation
  defaultValue?: { value: unknown, label: string }
}

export interface CborTextField extends CborFieldBase {
  kind: 'text'
}

export interface CborNumberField extends CborFieldBase {
  kind: 'number'
  integer?: boolean
  precisions?: FloatPrecision[]
  big?: 'allowed' | 'required'
  min?: 0
  max?: -1
}

export interface CborBoolField extends CborFieldBase {
  kind: 'bool'
}

export interface CborBytesField extends CborFieldBase {
  kind: 'bytes'
}

export interface CborConstField extends CborFieldBase {
  kind: 'const'
  value: unknown
  label: string
}

export interface CborEnumField extends CborFieldBase {
  kind: 'enum'
  options: { label: string, value: unknown }[]
}

export interface CborMapField extends CborFieldBase {
  kind: 'map'
  entries: CborEntry[]
}

export interface CborArrayField extends CborFieldBase {
  kind: 'array'
  entries: CborEntry[]
}

export interface CborChoiceField extends CborFieldBase {
  kind: 'choice'
  options: CborField[]
}

export interface CborAnyField extends CborFieldBase {
  kind: 'any'
  reason?: 'recursive' | 'unsupported'
}

export type CborField =
  | CborTextField
  | CborNumberField
  | CborBoolField
  | CborBytesField
  | CborConstField
  | CborEnumField
  | CborMapField
  | CborArrayField
  | CborChoiceField
  | CborAnyField

export type CborEntryKey =
  | { kind: 'fixed', value: unknown, label: string }
  | { kind: 'open', field: CborField }

export interface CborEntry {
  path: string
  label: string
  key?: CborEntryKey
  value: CborField
  occur: CborOccur
  inlineGroup?: boolean
  cut?: boolean
  hint?: string
}

export interface CborShape {
  field?: CborField
  error?: string
}

const MAX_DEPTH = 12
const MAX_SHAPE_NODES = 16_384
export const MAX_FORM_ROWS = 2048
export const FORM_LIMIT_MESSAGE = `Too many fields to display (limit ${MAX_FORM_ROWS}). Use Text for this value.`

const ONCE: CborOccur = { min: 1, max: 1 }

const shapes = new WeakMap<CompiledSchema, Map<string, CborShape>>()

export function deriveShape(schema: CddlSchema | string, rule: string): CborShape {
  const result = typeof schema == 'string' ? compileCddl(schema) : schemaInfo(schema)

  const { compiled, error } = result
  if (!compiled) return { error: error ?? 'CDDL compile failed' }

  let rules = shapes.get(compiled)
  if (!rules) {
    rules = new Map()
    shapes.set(compiled, rules)
  }
  if (!rules.has(rule)) rules.set(rule, buildShape(result, rule))
  return rules.get(rule)
}

function buildShape(result: CompileResult, rule: string): CborShape {
  const { compiled } = result
  const definitions = definitionsOf(compiled, rule)
  if (definitions.length == 0) return { error: `'${rule}' is not a rule of this schema` }
  if (definitions.some(definition => definition.generics?.length)) {
    return { error: `'${rule}' takes generic parameters, so it has no shape of its own` }
  }

  const ctx: Context = {
    schema: compiled, stack: [rule], remaining: MAX_SHAPE_NODES,
    check: fieldChecks(result),
    lines: lineStarts(compiled.source),
    comments: new Map(compiled.comments.map(comment => [comment.line, comment])),
  }
  try {
    const field = fieldFromDefinitions(definitions, ctx, { path: '$', scope: null, depth: 0 })
    return { field: { ...field, parse: text => parseNotation(text, compiled) } }
  } catch (error) {
    return { error: errorMessage(error) }
  }
}

interface Context {
  remaining: number
  check: ReturnType<typeof fieldChecks>
  schema: CompiledSchema
  lines: number[]
  comments: Map<number, CompiledSchema['comments'][number]>
  stack: string[]
}

interface At {
  path: string
  scope: Scope
  depth: number
}

function fieldFromDefinitions(definitions: readonly CddlRule[], ctx: Context, at: At): CborField {
  const types = definitions.flatMap(definition => ruleType(definition.body)?.alternatives ?? [])
  if (!types.length) return unsupported(ctx, definitions[0].body, at, 'unsupported')
  return alternatives(types, ctx, at)
}

function fieldFromType(type: CddlType, ctx: Context, at: At): CborField {
  return alternatives(type.alternatives, ctx, at)
}

function alternatives(types: readonly CddlType1[], ctx: Context, at: At): CborField {
  const name = ctx.stack[ctx.stack.length - 1]
  const userRule = ctx.schema.rules.has(name)
  const options = types.map(node => {
    const field = fieldFromType1(node, ctx, at)
    // The full expression distinguishes e.g. two different .size constraints on refresh.
    if (userRule && types.length > 1) field.type = ctx.schema.source.slice(node.start, node.end)
    const target = node.target
    // Primitive alternatives already match by wire type. A whole rule can
    // constrain tags, generic arguments or a group of several members.
    if (!userRule) return field
    const wrapped = (target.kind == 'tagged' || target.kind == 'unwrap') && field.check
    const major = target.kind == 'major' && field.kind == 'any'
    if (!node.op && !wrapped && !major) {
      if (types.length == 1 || field.kind == 'const' || target.kind == 'any') return field
      if (target.kind == 'ref' && !ctx.schema.rules.has(target.name) && !at.scope?.params.includes(target.name)) return field
    }
    return { ...field, check: ctx.check(node, at.scope) }
  })
  return asChoice(options, at)
}

type Scope = { params: string[], args: CddlType1[], parent?: Scope }

// validate() takes a rule name. Give anonymous field expressions names once
// per form for widget selection and feedback. Payloads use the original schema.
function fieldChecks(result: CompileResult) {
  const { source } = result.compiled
  const text = ({ start, end }: Span) => source.slice(start, end)
  let prefix = 'nui-choice-'
  while (source.includes(prefix)) prefix += 'x'
  const rules: string[] = []
  let checks: CompileResult
  return (node: CddlType1 | Span, scope: Scope, container?: 'map' | 'array'): CborFieldBase['check'] => {
    const ref = 'target' in node && !node.op ? node.target : undefined
    if (ref?.kind == 'ref' && !ref.genericArgs && !scope?.params.includes(ref.name)) {
      return item => checkRule(result, ref.name, item)
    }
    let expression = text(node)
    if (container) expression = container == 'map' ? `{${expression}}` : `[${expression}]`
    // Bind each argument in the scope of the enclosing generic.
    for (; scope; scope = scope.parent) {
      const template = prefix + rules.length
      rules.push(`${template}<${scope.params}> = ${expression}`)
      expression = `${template}<${scope.args.map(text)}>`
    }
    const rule = prefix + rules.length
    rules.push(`${rule} = ${expression}`)
    return item => {
      checks ??= compileCddl([source, ...rules].join('\n'))
      return checks.compiled && checkRule(checks, rule, item)
    }
  }
}

function fieldFromType1(type1: CddlType1, ctx: Context, at: At): CborField {
  const field = fieldFromType2(type1.target, ctx, at)
  if (!type1.op || !type1.controller) return field
  // Operators affect the widget only when they change the kind of input.
  // The compiled schema checks the actual bounds, sizes and patterns.
  if (type1.op.kind == 'range') {
    const type = sourceOf(ctx, type1)
    if (field.kind != 'const') return { kind: 'any', path: field.path, type }
    const integer = !(field.value instanceof CborFloat)
    return { kind: 'number', path: field.path, type, integer, big: integer ? 'allowed' : undefined }
  }
  const { name } = type1.op
  if (name == 'cat' || name == 'det') return { kind: 'any', path: field.path, type: sourceOf(ctx, type1) }
  if (name != 'plus' && name != 'eq' && name != 'default') return field
  const operand = fieldFromType2(type1.controller, ctx, { ...at, depth: at.depth + 1 })
  return withControl(field, name, operand)
}

function fieldFromType2(type2: CddlType2, ctx: Context, at: At): CborField {
  if (--ctx.remaining < 0) throw new Error(FORM_LIMIT_MESSAGE)
  if (at.depth > MAX_DEPTH) return unsupported(ctx, type2, at, 'recursive')

  switch (type2.kind) {
    case 'value': {
      return { kind: 'const', ...base(ctx, type2, at), value: literalOf(type2), label: type2.raw }
    }

    case 'ref':
      return fieldFromRef(type2, ctx, at)

    case 'paren':
      return fieldFromType(type2.type, ctx, at)

    case 'map':
    case 'array':
      return fieldFromContainer(type2, ctx, at)

    case 'unwrap':
      return fieldFromUnwrap(type2, ctx, at)

    case 'enum':
      return fieldFromEnum(type2, ctx, at)

    case 'tagged': {
      if (typeof type2.tag != 'bigint' || !isSafe(type2.tag)) return unsupported(ctx, type2, at, 'unsupported')
      const inner = fieldFromType(type2.item, ctx, { ...at, depth: at.depth + 1 })
      // the tag travels with the value: the editor shows it, nobody types it in
      return {
        ...inner,
        ...base(ctx, type2, at),
        tags: [Number(type2.tag), ...inner.tags ?? []],
      }
    }

    case 'major':
      return fieldFromMajor(type2, ctx, at)

    case 'any':
      return { kind: 'any', ...base(ctx, type2, at) }
  }
}

function fieldFromRef(ref: Extract<CddlType2, { kind: 'ref' }>, ctx: Context, at: At): CborField {
  const index = at.scope?.params.indexOf(ref.name)
  if (index >= 0) return alternatives([at.scope.args[index]], ctx, { ...at, scope: at.scope.parent })

  const shorthand = PRELUDE_SHORTHAND[ref.name]
  if (shorthand && !ctx.schema.rules.has(ref.name)) return shorthand(base(ctx, ref, at))

  const definitions = definitionsOf(ctx.schema, ref.name)
  if (definitions.length == 0) return unsupported(ctx, ref, at, 'unsupported')

  if (ctx.stack.includes(ref.name)) return unsupported(ctx, ref, at, 'recursive')

  const scope = bindGenerics(definitions[0], ref.genericArgs, at)
  ctx.stack.push(ref.name)
  try {
    const field = fieldFromDefinitions(definitions, ctx, { ...at, scope, depth: at.depth + 1 })
    return { ...field, type: sourceOf(ctx, ref), hint: field.hint ?? hintOf(ctx, ref) }
  } finally {
    ctx.stack.pop()
  }
}

function fieldFromContainer(node: CddlMapType | CddlArrayType, ctx: Context, at: At): CborField {
  const kind = node.kind
  const common = base(ctx, node, at)
  const choices = node.group.choices

  if (choices.length <= 1) {
    const entries = entriesOfChoice(choices[0] ?? [], ctx, at, kind)
    const [only] = entries
    if (entries.length == 1 && only.inlineGroup && only.occur == ONCE) return { ...only.value, ...common }
    return { kind, ...common, entries }
  }
  const options = groupOptions(node.group, ctx, at, kind)
  return { kind: 'choice', ...common, options }
}

function groupOptions(group: CddlGroup, ctx: Context, at: At, kind: 'map' | 'array') {
  return group.choices.map<CborField>((choice, index) => {
    const path = `${at.path}/${index}`
    const span = { start: choice[0]?.start ?? group.start, end: choice[choice.length - 1]?.end ?? group.start }
    return {
      kind, path,
      type: choice.length ? ctx.schema.source.slice(span.start, span.end) : 'empty',
      check: group.choices.length > 1 ? ctx.check(span, at.scope, kind) : undefined,
      entries: entriesOfChoice(choice, ctx, { ...at, path }, kind),
    }
  })
}

function repeatMember(member: CborEntry, outer: CborOccur): CborEntry {
  const inner = member.occur
  const min = outer.min * inner.min
  const max = member.key?.kind == 'fixed' ? 1
    : outer.max == null || inner.max == null ? undefined : outer.max * inner.max
  return { ...member, occur: { min, max }, cut: outer.min > 0 && member.cut }
}

/** Members of a map group can be interleaved with other keys. Show all its
 * fields and let CDDL enforce which combinations are required. */
function mapMembers(entry: CborEntry): CborEntry[] {
  if (!entry.inlineGroup || entry.value.kind != 'choice') return [entry]
  const groups = entry.value.options
  // A repeated fixed key needs its own add button so it can disappear once used.
  if (groups.every(group => group.kind == 'map' && group.entries.length == 1
    && group.entries[0].occur == ONCE && (entry.occur.max == 1 || group.entries[0].key?.kind != 'fixed'))) {
    return [entry]
  }
  // Each alternative is optional, but can occur as often as the parent group.
  const occur = { min: 0, max: entry.occur.max }
  return groups.flatMap(group => group.kind == 'map'
    ? group.entries.map(member => repeatMember(member, occur)) : [])
}

function fieldFromUnwrap(unwrap: Extract<CddlType2, { kind: 'unwrap' }>, ctx: Context, at: At): CborField {
  const field = fieldFromRef(unwrap.ref, ctx, at)
  if (field.tags?.length) return { ...field, tags: field.tags.slice(1), type: sourceOf(ctx, unwrap) }
  if (field.kind != 'map' && field.kind != 'array') return unsupported(ctx, unwrap, at, 'unsupported')
  return { ...field, type: sourceOf(ctx, unwrap) }
}

function fieldFromEnum(node: Extract<CddlType2, { kind: 'enum' }>, ctx: Context, at: At): CborField {
  const group = node.group.kind == 'group'
    ? node.group
    : groupOfRules(definitionsOf(ctx.schema, node.group.name))
  if (!group) return unsupported(ctx, node, at, 'unsupported')

  const options: { label: string, value: unknown }[] = []
  for (const entry of group.choices.flat()) {
    if (entry.kind != 'entry') return unsupported(ctx, node, at, 'unsupported')
    const target = fieldFromType(entry.value, ctx, { ...at, depth: at.depth + 1 })
    if (target.kind != 'const' || target.tags?.length) return unsupported(ctx, node, at, 'unsupported')
    options.push({ label: labelOfEntry(entry) ?? target.label, value: target.value })
  }
  if (options.length == 0) return unsupported(ctx, node, at, 'unsupported')
  return { kind: 'enum', ...base(ctx, node, at), options }
}

function fieldFromMajor(node: Extract<CddlType2, { kind: 'major' }>, ctx: Context, at: At): CborField {
  const common = base(ctx, node, at)
  switch (node.major) {
    case 0:
      return { kind: 'number', ...common, integer: true, min: 0 }
    case 1:
      return { kind: 'number', ...common, integer: true, max: -1 }
    case 2:
      return { kind: 'bytes', ...common }
    case 3:
      return { kind: 'text', ...common }
    case 4:
      return { kind: 'array', ...common, entries: [openEntry(at, 0, anyField(ctx, node, at))] }
    case 5:
      return {
        kind: 'map',
        ...common,
        entries: [openEntry(at, 0, anyField(ctx, node, at), anyField(ctx, node, at))],
      }
    case 7:
      return fieldFromSimple(node, ctx, at)
    default:
      // major 6 is a tag with no type given for its content
      return { kind: 'any', ...common }
  }
}

function fieldFromSimple(node: Extract<CddlType2, { kind: 'major' }>, ctx: Context, at: At): CborField {
  const common = base(ctx, node, at)
  if (typeof node.ai != 'bigint') return { kind: 'any', ...common }
  switch (Number(node.ai)) {
    case 20:
      return { kind: 'const', ...common, value: false, label: 'false' }
    case 21:
      return { kind: 'const', ...common, value: true, label: 'true' }
    case 22:
      return { kind: 'const', ...common, value: null, label: 'null' }
    case 23:
      return { kind: 'const', ...common, value: undefined, label: 'undefined' }
    case 25:
      return { kind: 'number', ...common, integer: false, precisions: ['half'] }
    case 26:
      return { kind: 'number', ...common, integer: false, precisions: ['single'] }
    case 27:
      return { kind: 'number', ...common, integer: false, precisions: ['double'] }
    default:
      return { kind: 'const', ...common, value: simpleValue(Number(node.ai)), label: `simple(${node.ai})` }
  }
}

function entriesOfChoice(
  choice: readonly CddlGroupEntry[],
  ctx: Context,
  at: At,
  container: 'map' | 'array',
  offset = 0,
): CborEntry[] {
  // A group can expand into many optional controls without creating a single row.
  ctx.remaining -= choice.length
  if (ctx.remaining < 0 || at.depth > MAX_DEPTH) throw new Error(FORM_LIMIT_MESSAGE)
  const entries: CborEntry[] = []
  for (const entry of choice) {
    const index = offset + entries.length
    const inlined = inlineOf(entry, ctx, at, container, index)
    if (inlined) {
      entries.push(...inlined)
      continue
    }
    entries.push(entryOf(entry as Extract<CddlGroupEntry, { kind: 'entry' }>, ctx, at, container, index))
  }
  const members = container == 'map' && (entries.length > 1 || entries[0]?.occur != ONCE)
    ? entries.flatMap(mapMembers) : entries
  if (members.length > MAX_FORM_ROWS) throw new Error(FORM_LIMIT_MESSAGE)
  return members
}

function inlineOf(
  entry: CddlGroupEntry,
  ctx: Context,
  at: At,
  container: 'map' | 'array',
  index: number,
): CborEntry[] | null {
  const inline = entry.kind == 'entry-group' ? { group: entry.group, name: null } : groupRefOf(entry, ctx, at)
  if (!inline) return null
  if ('scope' in inline) at = { ...at, scope: inline.scope }

  if (inline.name) ctx.stack.push(inline.name)
  try {
    const occur = occurOf(entry.occur)
    const choices = inline.group.choices
    if (choices.length > 1 || (container == 'array' && entry.occur)) {
      const group = groupEntry(inline.group, ctx, at, container, index)
      // Only a single, unrepeated member can take the group's occurrence.
      // A reference may expand to several members even inside one pair of parentheses.
      if (group.value.kind == 'array' && group.value.entries.length == 1) {
        const [member] = group.value.entries
        if (member.occur == ONCE) return [{ ...member, occur }]
      }
      return [{ ...group, occur }]
    }
    const members = entriesOfChoice(choices[0] ?? [], ctx, { ...at, depth: at.depth + 1 }, container, index)

    if (occur == ONCE) return members

    // Map keys can interleave. Keep the total bounds for each key.
    return members.map(member => repeatMember(member, occur))
  } finally {
    if (inline.name) ctx.stack.pop()
  }
}

function groupRefOf(entry: CddlGroupEntry, ctx: Context, at: At) {
  if (entry.kind != 'entry' || entry.memberKey) return null
  const alternatives = entry.value.alternatives
  if (alternatives.length != 1 || alternatives[0].op) return null

  const target = alternatives[0].target
  let ref = target.kind == 'ref' ? target : target.kind == 'unwrap' ? target.ref : null
  // Unwrapping an alias follows its references to the actual container.
  for (let depth = at.depth; ref && depth <= MAX_DEPTH; depth++) {
    const { name, genericArgs } = ref
    if (ctx.stack.includes(name)) return null
    const rules = definitionsOf(ctx.schema, name)
    if (!rules.length) return null
    if (target.kind != 'unwrap' && isTypeRule(rules)) return null
    const type = ruleType(rules[0].body)
    const scope = bindGenerics(rules[0], genericArgs, at)
    const group = groupOfRules(rules)
    if (group) return { group, name, scope }
    const alias = type?.alternatives[0]
    if (type?.alternatives.length != 1 || alias.op || alias.target.kind != 'ref') return null
    ref = alias.target
    at = { ...at, scope }
  }
  return null
}

/** Keep each repetition together in the form, without introducing an array on the wire. */
function groupEntry(
  group: CddlGroup,
  ctx: Context,
  at: At,
  container: 'map' | 'array',
  index: number,
): CborEntry {
  const path = `${at.path}/${index}`
  const type = sourceOf(ctx, group)
  const options = groupOptions(group, ctx, { ...at, path, depth: at.depth + 1 }, container)
  return {
    path,
    label: options.length > 1 ? 'choice' : type,
    value: options.length > 1 ? { kind: 'choice', path, type, options } : options[0],
    inlineGroup: true,
    occur: ONCE,
  }
}

function entryOf(
  entry: Extract<CddlGroupEntry, { kind: 'entry' }>,
  ctx: Context,
  at: At,
  container: 'map' | 'array',
  index: number,
): CborEntry {
  const name = labelOfEntry(entry)
  const path = `${at.path}.${name ?? index}`
  const value = fieldFromType(entry.value, ctx, { ...at, path, depth: at.depth + 1 })
  const occur = occurOf(entry.occur)
  const hint = hintOf(ctx, entry)

  // inside an array a key, when written at all, only documents the position, so
  // an unnamed item goes by the type it is: 'line', not '0'
  if (container == 'array') return { path, label: name ?? value.type ?? `${index}`, value, occur, hint }

  const key = keyOf(entry, ctx, { ...at, path })
  const label = name ?? (key.kind == 'fixed' ? key.label : 'entry')
  return { path, label, key, value, occur, hint, cut: entry.memberKey?.cut }
}

function keyOf(
  entry: Extract<CddlGroupEntry, { kind: 'entry' }>,
  ctx: Context,
  at: At,
): CborEntryKey {
  const memberKey = entry.memberKey
  const path = `${at.path}#key`
  if (!memberKey) return { kind: 'open', field: { kind: 'any', path, type: 'any' } }
  if (memberKey.kind == 'bareword') return { kind: 'fixed', value: memberKey.key, label: memberKey.key }
  if (memberKey.kind == 'value') return { kind: 'fixed', value: literalOf(memberKey.key), label: memberKey.key.raw }

  const field = alternatives([memberKey.key], ctx, { ...at, path, depth: at.depth + 1 })
  const literal = field.kind == 'const' ? field : field.kind == 'enum' && field.options.length == 1 ? field.options[0] : null
  if (!literal) return { kind: 'open', field }

  let value = literal.value
  if (field.tags?.length) {
    const item = value instanceof CborItem ? value : CBOR.fromJS(value)
    value = field.tags.reduceRight<CborItem>((inner, tag) => new CborTag(tag, inner), item)
  }
  return { kind: 'fixed', value, label: field.tags?.length ? field.type : literal.label }
}

function openEntry(at: At, index: number, value: CborField, key?: CborField): CborEntry {
  const path = `${at.path}.${index}`
  return {
    path,
    label: key ? 'entry' : `${index}`,
    key: key ? { kind: 'open', field: key } : undefined,
    value,
    occur: { min: 0 },
  }
}

function withControl(field: CborField, op: string, operand: CborField): CborField {
  const literal = operand.kind == 'const' && !operand.tags ? operand : undefined
  const value = literal?.value
  switch (op) {
    case 'plus':
      if (field.kind == 'const' && typeof field.value == 'number' && typeof value == 'number') {
        const sum = field.value + value
        if (Number.isSafeInteger(sum)) return { ...field, value: sum, label: String(sum) }
      }
      return { kind: 'any', path: field.path, type: field.type }
    case 'eq': {
      if (!literal) return field
      let eqValue = value
      if (field.kind == 'number' && field.big == 'required' && (typeof value == 'number' || typeof value == 'bigint')) {
        const n = BigInt(value)
        // Large bignums encode as tag 2/3 natively and match padded bytes numerically.
        eqValue = needsBignum(n) ? n : bignumTag(n)
      }
      return {
        kind: 'const',
        path: field.path,
        type: field.type,
        hint: field.hint,
        tags: field.tags,
        value: eqValue,
        label: literal.label,
      }
    }
    case 'default':
      return { ...field, defaultValue: literal }
    default:
      return field
  }
}

function asChoice(options: CborField[], at: At): CborField {
  if (options.length == 1) return options[0]
  if (options.length == 0) return { kind: 'any', path: at.path, type: 'any', reason: 'unsupported' }

  const type = options.map(option => option.type).join(' / ')
  // a choice between literals is a set of values, which reads as a single control
  if (options.every(option => option.kind == 'const' && !option.tags?.length && !option.check)) {
    const constants = options as CborConstField[]
    return {
      kind: 'enum',
      path: at.path,
      type,
      options: constants.map(option => ({ label: option.label, value: option.value })),
    }
  }
  return { kind: 'choice', path: at.path, type, options }
}

function bindGenerics(rule: CddlRule, args: readonly CddlType1[] | undefined, at: At): Scope {
  if (!rule.generics?.length || !args?.length) return null
  return { params: rule.generics, args: [...args], parent: at.scope }
}

function definitionsOf(schema: CompiledSchema, name: string): readonly CddlRule[] {
  const rules = schema.rules.get(name)
  if (rules?.length) return rules
  const prelude = getPreludeRules().get(name)
  return prelude ? [prelude] : []
}

function base(ctx: Context, node: Span, at: At) {
  return { path: at.path, type: sourceOf(ctx, node), hint: hintOf(ctx, node) }
}

function anyField(ctx: Context, node: Span, at: At): CborField {
  return { kind: 'any', ...base(ctx, node, at) }
}

function unsupported(ctx: Context, node: Span, at: At, reason: 'recursive' | 'unsupported'): CborAnyField {
  return { kind: 'any', ...base(ctx, node, at), reason }
}

function occurOf(occur?: CddlOccur): CborOccur {
  if (!occur) return ONCE
  switch (occur.marker) {
    case '?':
      return { min: 0, max: 1 }
    case '+':
      return { min: 1 }
    case '*':
      return { min: occur.min ?? 0, max: occur.max }
  }
}

function labelOfEntry(entry: Extract<CddlGroupEntry, { kind: 'entry' }>): string | undefined {
  const memberKey = entry.memberKey
  if (!memberKey) return undefined
  if (memberKey.kind == 'bareword') return memberKey.key
  if (memberKey.kind == 'value') return memberKey.key.type == 'text' ? memberKey.key.value : memberKey.key.raw
  const target = memberKey.key.target
  return target.kind == 'value' && target.type == 'text' ? target.value : undefined
}

/** A named group includes every alternative added with //=. */
function groupOfRules(rules: readonly CddlRule[]): CddlGroup | undefined {
  const first = groupOfRule(rules[0])
  if (!first || rules.length == 1) return first
  return { ...first, choices: rules.flatMap(rule => groupOfRule(rule)?.choices ?? []) }
}

function groupOfRule(rule?: CddlRule): CddlGroup | undefined {
  if (!rule) return undefined
  const { body } = rule
  if (body.kind == 'entry-group' && !body.occur) return body.group
  if (body.occur || body.kind == 'entry' && body.memberKey) {
    return { kind: 'group', start: body.start, end: body.end, choices: [[body]] }
  }
  const target = ruleType(body)?.alternatives[0]?.target
  if (target?.kind == 'array' || target?.kind == 'map') return target.group
  return undefined
}

function literalOf(value: Extract<CddlType2, { kind: 'value' }>): unknown {
  if (value.type == 'float') return new CborFloat(value.value)
  if (value.type != 'int') return value.value
  return typeof value.value == 'bigint' && isSafe(value.value) ? Number(value.value) : value.value
}

function simpleValue(value: number): unknown {
  return new CBOR.Simple(value)
}

function isSafe(value: bigint): boolean {
  return value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER)
}

interface Span {
  start: number
  end: number
}

function sourceOf(ctx: Context, node: Span): string {
  const text = ctx.schema.source.slice(node.start, node.end).replace(/\s+/g, ' ').trim()
  return text.length > 60 ? `${text.slice(0, 57)}...` : text
}

function hintOf(ctx: Context, node: Span): string | undefined {
  const trailing = ctx.comments.get(lineOf(ctx.lines, node.end))
  if (trailing && trailing.start >= node.end) return trailing.text.trim()

  const above: string[] = []
  for (let line = lineOf(ctx.lines, node.start) - 1; line >= 1; line--) {
    const comment = ctx.comments.get(line)
    if (!comment) break
    // a comment sharing its line with code belongs to that code, not to this node
    if (ctx.schema.source.slice(ctx.lines[line - 1], comment.start).trim().length > 0) break
    above.push(comment.text.trim())
  }
  return above.length > 0 ? above.reverse().join(' ') : undefined
}

function lineStarts(source: string): number[] {
  const starts = [0]
  for (let i = 0; i < source.length; i++) {
    if (source[i] == '\n') starts.push(i + 1)
  }
  return starts
}

function lineOf(starts: number[], offset: number): number {
  let low = 0
  let high = starts.length - 1
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (starts[mid] <= offset) low = mid
    else high = mid - 1
  }
  return low + 1
}

/**
 * Prelude names whose definition builds a clumsier field than the name itself:
 * `bool` is `false / true`, a choice of two constants rather than a switch.
 */
const PRELUDE_SHORTHAND: Record<string, (common: CborFieldBase) => CborField> = {
  bool: common => ({ kind: 'bool', ...common }),
  int: common => ({ kind: 'number', ...common, integer: true }),
  number: common => ({ kind: 'number', ...common }),
  float: common => ({ kind: 'number', ...common, integer: false }),
  'float16-32': common => ({ kind: 'number', ...common, integer: false, precisions: ['half', 'single'] }),
  'float32-64': common => ({ kind: 'number', ...common, integer: false, precisions: ['single', 'double'] }),
  integer: common => ({ kind: 'number', ...common, integer: true, big: 'allowed' }),
  unsigned: common => ({ kind: 'number', ...common, integer: true, big: 'allowed', min: 0 }),
  bigint: common => ({ kind: 'number', ...common, integer: true, big: 'required' }),
  biguint: common => ({ kind: 'number', ...common, integer: true, big: 'required', min: 0 }),
  bignint: common => ({ kind: 'number', ...common, integer: true, big: 'required', max: -1 }),
}
