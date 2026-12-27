import { CborDecodedData, CddlSchema, CddlValidation } from '@/types/Cbor'
import type { CborItem } from '@cbortech/cbor/ast'
import { getRulesFromSchema, readCborPayload, schemaId, validateCborPayload } from '.'
import { CddlTopicCache } from './CddlTopicCache'
import logSo from '@/stores/log'
import { MESSAGE_TYPE } from '@/stores/log/utils'

interface RuleMatch {
  schema: CddlSchema
  rule: string
}

export const MAX_SCHEMAS_TO_PROBE = 200
const RESOLVED_CACHE_SIZE = 512

export interface CborResolution {
  schema?: CddlSchema
  rule?: string
  decoded: CborDecodedData
  fromCache: boolean
  cacheStale: boolean
  unmatched: boolean
}

let topicCache: CddlTopicCache | null = null

export function getTopicCache(): CddlTopicCache {
  if (!topicCache) topicCache = new CddlTopicCache()
  return topicCache
}

const resolved = new Map<string, CborResolution>()
let resolvedFor: CddlSchema[] | null = null
const reported = new Set<string>()

function stillFor(schemas: CddlSchema[]): boolean {
  if (schemas === resolvedFor) return true

  const same = schemas.length === resolvedFor?.length && schemas.every((schema, i) => {
    const previous = resolvedFor[i]
    return schema.id === previous.id && schema.name === previous.name
      && schema.content === previous.content && schema.error === previous.error
  })
  resolvedFor = schemas
  return same
}

// Read-only resolution for list rows; learning happens in the opened card (`useCddlSchema`).
export function resolveCbor(binaryData: string, schemas: CddlSchema[], subject?: string): CborResolution {
  if (!stillFor(schemas)) {
    resolved.clear()
    reported.clear()
  }

  const remembered = rememberedFor(subject, schemas)
  const key = JSON.stringify([subject, remembered && schemaId(remembered.schema), remembered?.rule]) + binaryData
  const kept = resolved.get(key)
  if (kept) return kept

  const answer = work(binaryData, schemas, subject, remembered)

  if (resolved.size >= RESOLVED_CACHE_SIZE) {
    const oldest = resolved.keys().next().value
    if (oldest != null) resolved.delete(oldest)
  }
  resolved.set(key, answer)
  return answer
}

function work(binaryData: string, schemas: CddlSchema[], subject?: string, remembered?: RuleMatch): CborResolution {
  const { decoded, item } = readCborPayload(binaryData)
  if (!item) return { decoded, fromCache: false, cacheStale: false, unmatched: true }

  const checked = remembered && { ...remembered, result: validateCborPayload(item, remembered.schema, remembered.rule) }
  const holds = checked?.result.valid
  const { match, warning } = holds ? { match: remembered } : probeItem(item, schemas, subject, checked)
  if (warning) decoded.validationWarnings = [warning]
  return {
    ...match,
    decoded: match ? { ...decoded, valid: true, schemaUsed: schemaId(match.schema), rule: match.rule } : decoded,
    fromCache: !!holds,
    cacheStale: holds === false,
    unmatched: !match,
  }
}

export function rememberedFor(
  subject: string | undefined,
  schemas: CddlSchema[],
): RuleMatch | undefined {
  const cached = getTopicCache().preferred(subject)
  if (!cached) return undefined

  const schema = schemas.find(candidate => schemaId(candidate) === cached.schema)
  if (!schema || schema.error || !getRulesFromSchema(schema).includes(cached.messageType)) return undefined

  return { schema, rule: cached.messageType }
}

export function probeSchemas(binaryData: string, schemas: CddlSchema[], subject?: string) {
  const { item } = readCborPayload(binaryData)
  return item && probeItem(item, schemas, subject).match
}

function probeItem(
  item: CborItem, schemas: CddlSchema[], subject?: string,
  checked?: RuleMatch & { result: CddlValidation },
): { match?: RuleMatch, warning?: string } {
  const usable = schemas.filter(schema => !schema.error)
  const probed = usable.slice(0, MAX_SCHEMAS_TO_PROBE)
  let warning: string | undefined

  for (const schema of probed) {
    for (const rule of getRulesFromSchema(schema)) {
      const result = checked?.schema === schema && checked.rule === rule
        ? checked.result
        : validateCborPayload(item, schema, rule)
      if (result.warnings) warning ??= `${schema.name} › ${rule}: ${result.warnings[0]}`
      if (!result.valid) continue
      report(`hit:${subject ?? ''}:${schema.name}:${rule}`, MESSAGE_TYPE.INFO,
        `${schema.name} \u203a ${rule} matches this payload`, subject)
      return { match: { schema, rule } }
    }
  }

  if (probed.length == 0) return {}

  if (usable.length > probed.length) {
    const bound = `no match in the first ${probed.length} of ${usable.length} schemas, and the rest were not tried`
    report(`bound:${usable.length}`, MESSAGE_TYPE.WARNING, bound, 'pick the schema and type by hand')
    return { warning: `${bound}. Select a schema manually.` }
  }
  if (warning) {
    report(`incomplete:${subject ?? ''}`, MESSAGE_TYPE.WARNING, 'CDDL validation incomplete', warning)
    return { warning }
  }

  report(`miss:${subject ?? ''}`, MESSAGE_TYPE.INFO,
    `no schema matches ${subject ? subject : 'this payload'}`,
    `tried every rule of ${probed.length} schema${probed.length == 1 ? '' : 's'}; showing plain CBOR`)
  return {}
}

// Deduplicate and defer log store updates out of render.
function report(key: string, type: MESSAGE_TYPE, body: string, data?: string): void {
  if (reported.has(key)) return
  reported.add(key)
  queueMicrotask(() => logSo.add({ type, title: 'CDDL', body, data }))
}

export function forgetResolutions(): void {
  resolved.clear()
  reported.clear()
  resolvedFor = null
}
