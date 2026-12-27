export interface CddlSchema {
  id?: string
  name: string
  content: string
  description?: string
  /** File read or compile error. */
  error?: string
}

export type CddlSelection = {
  schema: CddlSchema
  rule: string
  error?: never
} | { error: string, schema?: never, rule?: never }

export interface CborDecodedData {
  /** the payload was decoded as CBOR: says nothing about the CDDL verdict */
  success: boolean
  data?: unknown
  dataJson?: string
  /** why the payload could not be decoded; unset when success */
  error?: string
  /** Unset if no rule was selected or the validator skipped a constraint. */
  valid?: boolean
  validationErrors?: string[]
  validationWarnings?: string[]
  schemaUsed?: string
  rule?: string
}

export interface CborEncodedData {
  success: boolean
  /** binary string ready for the publish API; unset when the encoding failed */
  payload?: string
  error?: string
  validationErrors?: string[]
}

export interface CddlValidation {
  /** Unset when the validator could only check part of the rule. */
  valid: boolean | undefined
  errors: string[]
  warnings?: string[]
}
