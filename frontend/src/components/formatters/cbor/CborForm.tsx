import { Editor } from "@monaco-editor/react"
import { CSSProperties, FunctionComponent, useEffect, useLayoutEffect, useMemo, useState } from "react"
import type { CddlSelection } from "@/types/Cbor"
import { useCddlSchema } from "@/hooks/useCddlSchema"
import { checkCborPayload, encodeCborPayload, readCborPayload } from "@/utils/cbor"
import { CborField, deriveShape } from "@/utils/cbor/shape"
import { CborValue, CborValueError, fromNotation, markedFields, toNotation } from "@/utils/cbor/value"
import { styles } from "./cbor.styles"
import FieldView from "./fields/FieldView"
import SchemaSelector from "./SchemaSelector"

interface Props {
  /** the payload being written, as CBOR diagnostic notation */
  text?: string
  /** original stored bytes while an edited KV entry has not been modified yet */
  storedPayload?: string
  subject?: string
  style?: CSSProperties
  onCddlChange?: (selection?: CddlSelection) => void
  onChange?: (text: string) => void
}

interface FieldEdit {
  schemaId: string
  rule: string
  field: CborField
  value: CborValue
  errors: CborValueError[]
  text: string
}

/** Send editor: CDDL fields when a type is selected, otherwise diagnostic notation. */
const CborForm: FunctionComponent<Props> = ({ text = "", storedPayload, subject, style, onChange, onCddlChange }) => {
  const {
    schemas,
    selectedSchemaId,
    selectedRule,
    selectionError,
    isLoadingSchemas,
    schemaLoadError,
    showSchemaControls,
    availableRules,
    selectedSchema,
    setSelectedSchemaId,
    setSelectedRule,
    setShowSchemaControls,
    refreshSchemas,
  } = useCddlSchema(undefined, subject)

  // The sender must check the actual text against the same rule as the footer.
  const schema = selectedRule && !selectedSchema?.error ? selectedSchema : undefined
  useLayoutEffect(() => {
    if (selectionError) onCddlChange?.({ error: selectionError })
    else onCddlChange?.(schema ? { schema, rule: selectedRule } : undefined)
  }, [onCddlChange, schema, selectedRule, selectionError])

  const [asText, setAsText] = useState(false)
  const [edit, setEdit] = useState<FieldEdit | null>(null)
  const shape = useMemo(
    () => selectedSchema?.content && selectedRule ? deriveShape(selectedSchema, selectedRule) : undefined,
    [selectedSchema, selectedRule],
  )
  const field = shape?.field
  const stored = useMemo(
    () => storedPayload ? readCborPayload(storedPayload) : undefined,
    [storedPayload],
  )
  const storedError = stored && !stored.decoded.success ? stored.decoded.error : undefined
  // Changing subjects can suggest another rule. Only a new edit replaces the draft.
  const current = edit?.schemaId === selectedSchemaId && edit.rule === selectedRule && edit.text === text ? edit : null
  const { draft, importError, recovered } = useMemo(() => {
    if (!field || asText) return {}
    if (storedError) return { importError: storedError }
    if (current?.field === field) return { draft: current }
    const { value, error } = fromNotation(field, text, current)
    if (error) return { importError: error }
    const { errors, text: notation } = toNotation(field, value)
    return { draft: { field, value, errors }, recovered: current && !text ? notation : undefined }
  }, [field, text, current, asText, storedError])

  useEffect(() => {
    if (edit && text !== edit.text) setEdit(null)
    if (recovered) onChange?.(recovered)
  }, [edit, text, recovered, onChange])

  const check = useMemo(() => {
    if (draft?.errors.length) return { errors: draft.errors, valid: false, size: 0 }
    if (storedPayload != null) {
      if (!storedPayload) return null
      if (storedError) return { errors: [], valid: false, size: 0, mismatch: storedError }
      const result = checkCborPayload(storedPayload, schema, selectedRule, stored?.item)
      if (!schema && result.success) return null
      const mismatch = result.validationErrors?.[0] ?? result.error
      return { errors: [], valid: result.success, size: result.payload?.length, mismatch }
    }
    // Only the actual text on the card can be ready to send.
    if (!text?.trim()) return null
    const result = encodeCborPayload(text, schema, selectedRule)
    if (!schema && result.success) return null
    const mismatch = result.validationErrors?.[0] ?? result.error
    return { errors: [], valid: result.success, size: result.payload?.length, mismatch }
  }, [draft, schema, selectedRule, stored, storedError, storedPayload, text])

  const wrong = useMemo(() => markedFields(check?.errors ?? []), [check])

  const changeField = (value: CborValue) => {
    const { text = "", errors } = toNotation(draft.field, value)
    setEdit({ schemaId: selectedSchemaId, rule: selectedRule, field: draft.field, value, errors, text })
    onChange?.(text)
  }

  const hasSelection = !!schema
  const showText = asText || !!importError
  const choosing = showSchemaControls || !hasSelection

  return (
    <div style={{ ...style, ...styles.container }}>
      <div style={styles.schemaHeader}>
        {hasSelection && !choosing ? (
          <button style={styles.headerButton}
            title="Use another schema or type"
            onClick={() => setShowSchemaControls(true)}
          >
            {selectedSchema?.name} <span style={{ opacity: 0.5 }}>{"\u203a"}</span> {selectedRule} {"\u2304"}
          </button>
        ) : (
          <span style={styles.schemaText}>CBOR</span>
        )}

        {field && (
          <div style={styles.segmented}>
            <button style={{ ...styles.segment, ...(showText ? {} : styles.segmentOn) }}
              title="Fill in the fields of the selected type"
              onClick={() => setAsText(false)}
            >
              Fields
            </button>
            <button style={{ ...styles.segment, ...(showText ? styles.segmentOn : {}) }}
              title="Edit as CBOR diagnostic notation (JSON works too)"
              onClick={() => setAsText(true)}
            >
              Text
            </button>
          </div>
        )}
      </div>

      {choosing && (
        <SchemaSelector
          schemas={schemas}
          selectedSchemaId={selectedSchemaId}
          selectedRule={selectedRule}
          availableRules={availableRules}
          isLoadingSchemas={isLoadingSchemas}
          schemaLoadError={schemaLoadError}
          onSchemaChange={setSelectedSchemaId}
          onRuleChange={rule => {
            setSelectedRule(rule)
            if (rule) setShowSchemaControls(false)
          }}
          onRefreshSchemas={refreshSchemas}
          showAutoDetect={false}
          compact
        />
      )}

      {(selectionError || shape?.error) && (
        <div role="alert" style={styles.errorContainer}>
          {selectionError ?? shape.error}
          {selectionError && <button style={styles.buttonSmall} onClick={() => setSelectedSchemaId("")}>Clear schema</button>}
        </div>
      )}
      {importError && (
        <div role="alert" style={styles.errorContainer}>
          {current && !text
            ? "The schema changed. Restore the previous schema to resume your draft."
            : "Could not read the text into fields."} {importError}
        </div>
      )}

      {draft ? (
        <div style={styles.form}>
          <FieldView field={draft.field} value={draft.value} errors={wrong} onChange={changeField} />
        </div>
      ) : (
        <div style={styles.dataDisplay}>
          <Editor
            height="100%"
            language="json"
            value={text}
            theme="vs-dark"
            onChange={notation => {
              if (field) setAsText(true)
              setEdit(null)
              onChange?.(notation ?? "")
            }}
            options={{ minimap: { enabled: false }, scrollBeyondLastLine: false }}
          />
        </div>
      )}

      <div role="status" style={styles.formFooter}>{statusOf()}</div>
    </div>
  )

  function statusOf() {
    if (selectionError) return <span style={styles.statusWrong}>Waiting for a usable schema</span>
    if (!check) {
      if (draft) return (
        <button style={styles.chip} onClick={() => changeField(draft.value)}>Use these values</button>
      )
      return (
        <span style={styles.statusQuiet}>
          {hasSelection
            ? `Enter a value to check against ${selectedRule}`
            : `JSON works here, and so does h'01ff' and 32("a")`}
        </span>
      )
    }

    const invalid = check.errors.filter(error => error.kind == "invalid")
    if (invalid.length > 0) return <span style={styles.statusWrong}>{invalid[0].message}</span>

    const missing = check.errors.map(error => nameOf(error.path))
    if (missing.length > 0) {
      return <span style={styles.statusQuiet}>{`waiting for ${listOf(missing)}`}</span>
    }
    if (!check.valid) return <span style={styles.statusWrong}>{check.mismatch}</span>

    return <span style={styles.statusReady}>{`ready \u00b7 ${check.size} bytes \u00b7 matches ${selectedRule}`}</span>
  }
}

export default CborForm

function nameOf(path: string): string {
  const last = path.split(".").pop()
  return !last || last == "$" ? "a value" : last
}

/** "a", "a and b", or "a, b and N more" */
function listOf(names: string[]): string {
  const said = [...new Set(names)]
  if (said.length == 1) return said[0]
  if (said.length == 2) return `${said[0]} and ${said[1]}`
  return `${said[0]}, ${said[1]} and ${said.length - 2} more`
}
