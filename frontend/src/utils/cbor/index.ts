import type { CborItem } from '@cbortech/cbor/ast'
import type { CborDecodedData, CborEncodedData, CddlSchema, CddlValidation } from '@/types/Cbor'
import {
  binaryStringToBytes, bytesToBinaryString, checkRule, errorMessage, parseNotation, readCborPayload,
  schemaId, schemaInfo, wireCbor,
} from './codec'

export {
  binaryStringToBytes, bytesToBinaryString, compileCddl, decodeCborPayload, getRulesFromSchema,
  parseNotation, prepareCddlSchema, readCborPayload, schemaId, toCborNotation,
} from './codec'

export function validateCborPayload(
  binaryData: string | CborItem,
  schema: CddlSchema,
  rule: string,
): CddlValidation {
  if (schema.error) return { valid: false, errors: [schema.error] }
  const compiled = schemaInfo(schema)

  let item: CborItem
  try {
    item = typeof binaryData == 'string' ? wireCbor.fromCBOR(binaryStringToBytes(binaryData)) : binaryData
  } catch (error) {
    return { valid: false, errors: [errorMessage(error)] }
  }
  return checkRule(compiled, rule, item)
}

export function decodeAndValidateCbor(
  binaryData: string,
  schema?: CddlSchema | null,
  rule?: string,
): CborDecodedData {
  const { decoded, item } = readCborPayload(binaryData)
  if (!decoded.success || !binaryData || !schema?.content || !rule) return decoded
  if (!item) return { ...decoded, validationWarnings: ['Select a single CBOR item to validate against a CDDL rule.'] }

  const validation = validateCborPayload(item, schema, rule)
  return {
    ...decoded,
    valid: validation.valid,
    validationErrors: validation.valid === false ? validation.errors : undefined,
    validationWarnings: validation.warnings,
    schemaUsed: schemaId(schema),
    rule,
  }
}

export function encodeCborPayload(
  text: string,
  schema?: CddlSchema | null,
  rule?: string,
): CborEncodedData {
  if (!text?.trim()) return { success: false, error: 'CBOR encode failed: the payload is empty' }

  let bytes: Uint8Array
  let item: CborItem
  try {
    const compiled = schema && rule && !schema.error ? schemaInfo(schema).compiled : undefined
    bytes = parseNotation(text, compiled).toCBOR()
    // Compilation can emit reserved simple values. Require a readable item.
    item = wireCbor.fromCBOR(bytes)
  } catch (error) {
    return { success: false, error: `CBOR encode failed: ${errorMessage(error)}` }
  }

  return checkCborPayload(bytesToBinaryString(bytes), schema, rule, item)
}

export function checkCborPayload(
  payload: string, schema?: CddlSchema, rule?: string, item?: CborItem,
): CborEncodedData {
  if (!schema && !rule) return { success: true, payload }
  if (!schema || !rule) return { success: false, error: 'Select a CDDL schema and rule.' }
  const validation = validateCborPayload(item ?? payload, schema, rule)
  if (validation.valid === false) {
    return {
      success: false,
      error: `The payload does not match '${rule}'`,
      validationErrors: validation.errors,
    }
  }
  if (validation.valid == null) {
    return { success: false, error: validation.warnings.join('\n') }
  }
  return { success: true, payload }
}
