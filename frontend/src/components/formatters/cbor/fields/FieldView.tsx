import { FunctionComponent, useState } from "react"
import { CborEntry, CborField, CborOccur, FORM_LIMIT_MESSAGE, MAX_FORM_ROWS } from "@/utils/cbor/shape"
import {
  BytesEncoding, CborRow, CborValue, childSize, emptyValue, formSize, literalKey, reformatBytes, rowOf,
} from "@/utils/cbor/value"
import { styles } from "../cbor.styles"
import FieldShell from "./FieldShell"

export interface FieldViewProps {
  field: CborField
  value: CborValue
  onChange: (value: CborValue) => void
  errors?: Map<CborValue, string>
  remainingRows?: number
  readOnly?: boolean
  /** how the field reads where it sits; unset at the root */
  label?: string
  hint?: string
  occur?: CborOccur
  onRemove?: () => void
}

function rowLimit(needed: number, available: number) {
  return needed > available ? { disabled: true, title: FORM_LIMIT_MESSAGE } : {}
}

/** One CDDL field control; required members first, optionals via chips. */
const FieldView: FunctionComponent<FieldViewProps> = props => {
  const { field, value, errors, readOnly, label, hint, occur, onRemove } = props
  // A control edits the content of its tags. Keep the original tag headers.
  const onChange = (next: CborValue) => props.onChange({ ...next, tagWidths: value.tagWidths })
  const remainingRows = props.remainingRows ?? (readOnly ? 0 : MAX_FORM_ROWS - formSize(field, value))
  const error = errors?.get(value)
  const shell = { field, label, hint, occur, error, onRemove }

  switch (field.kind) {
    case "map":
    case "array":
      return <ContainerView {...props} field={field} remainingRows={remainingRows} />

    case "choice": {
      const chosen = value.kind == "choice" ? value : { kind: "choice" as const, option: 0, value: emptyValue(field.options[0]) }
      const option = field.options[chosen.option] ?? field.options[0]
      const available = readOnly ? 0 : remainingRows + formSize(option, chosen.value)
      return (
        <FieldShell {...shell}
          children={readOnly ? null : (
            <select style={styles.selectSmall}
              value={chosen.option}
              onChange={event => {
                const next = Number(event.target.value)
                onChange({ kind: "choice", option: next, value: emptyValue(field.options[next]) })
              }}
            >
              {field.options.map((candidate, index) => (
                <option key={candidate.path + index} value={index}
                  {...rowLimit(formSize(candidate), available)}
                >
                  {candidate.type}
                </option>
              ))}
            </select>
          )}
          below={
            <div style={styles.nested}>
              <FieldView {...props}
                remainingRows={remainingRows}
                field={option}
                value={chosen.value}
                label={undefined}
                occur={undefined}
                onRemove={undefined}
                onChange={next => onChange({ ...chosen, value: next })}
              />
            </div>
          }
        />
      )
    }

    case "const":
      return <FieldShell {...shell} children={<span style={styles.fixedValue}>{field.label}</span>} />

    case "bool": {
      const on = value.kind == "bool" && value.on
      if (readOnly) return <FieldShell {...shell} children={<span style={styles.readValue}>{`${on}`}</span>} />
      return (
        <FieldShell {...shell}
          children={
            <input type="checkbox"
              checked={on}
              onChange={event => onChange({ kind: "bool", on: event.target.checked })}
            />
          }
        />
      )
    }

    case "enum": {
      const index = value.kind == "enum" ? value.index : 0
      const option = field.options[index]
      if (readOnly) return <FieldShell {...shell} children={<span style={styles.readValue}>{option?.label}</span>} />
      return (
        <FieldShell {...shell}
          children={
            <select style={styles.selectSmall}
              value={index}
              onChange={event => onChange({ kind: "enum", index: Number(event.target.value) })}
            >
              {field.options.map((candidate, position) => (
                <option key={candidate.label} value={position}>{candidate.label}</option>
              ))}
            </select>
          }
        />
      )
    }

    default:
      return <ScalarView {...props} onChange={onChange} />
  }
}

export default FieldView

/** A leaf: text, a number, bytes, or a value written as diagnostic notation */
const ScalarView: FunctionComponent<FieldViewProps> = props => {
  const { field, value, onChange, errors, readOnly, label, hint, occur, onRemove } = props
  const [display, setDisplay] = useState<{ original: CborValue, converted: CborValue, error?: string }>()
  const current = display?.original === value ? display : undefined
  const shown = current?.converted ?? value
  const error = errors?.get(value)
  const text = shown.kind == "scalar" ? shown.text : ""
  const encoding = shown.kind == "scalar" ? shown.encoding ?? "hex" : "hex"
  const style = { ...styles.input, ...(error ? styles.inputInvalid : {}) }

  const changeEncoding = (next: BytesEncoding) => {
    if (value.kind != "scalar") return
    try {
      setDisplay({ original: value, converted: reformatBytes(value, next) })
    } catch {
      const error = `Cannot display these bytes as ${next == "utf8" ? "UTF-8" : next}.`
      setDisplay({ original: value, converted: shown, error })
    }
  }

  const shell = {
    field,
    label,
    hint,
    occur,
    error,
    onRemove,
    advanced: field.kind == "bytes" && !readOnly ? (
      <div style={styles.row}>
        <span>written as</span>
        <select style={styles.selectSmall}
          aria-label="Byte encoding"
          value={encoding}
          onChange={event => changeEncoding(event.target.value as BytesEncoding)}
        >
          <option value="hex">hex</option>
          <option value="utf8">text</option>
          <option value="base64">base64</option>
        </select>
        {current?.error && <span role="alert" style={styles.fieldError}>{current.error}</span>}
      </div>
    ) : undefined,
  }

  if (readOnly) {
    return <FieldShell {...shell} children={<span style={styles.readValue}>{text || "\u2014"}</span>} />
  }

  // an `any` field is the notation fallback, kept to the one value that needs it
  if (field.kind == "any") {
    return (
      <FieldShell {...shell}
        children={
          <textarea style={{ ...style, ...styles.notationInput }}
            aria-invalid={!!error}
            value={text}
            spellCheck={false}
            placeholder={field.reason == "recursive" ? "written as diagnostic notation" : "any value, as notation"}
            onChange={event => onChange({ kind: "scalar", text: event.target.value })}
          />
        }
      />
    )
  }

  return (
    <FieldShell {...shell}
      children={
        <input style={style}
          aria-invalid={!!error}
          value={text}
          spellCheck={false}
          inputMode={field.kind == "number" ? "numeric" : undefined}
          placeholder={placeholderOf(field, encoding)}
          onChange={event => onChange({ ...value, kind: "scalar", text: event.target.value, encoding })}
        />
      }
    />
  )
}

/** A map or an array: the members that are filled in, and a chip for the rest */
const ContainerView: FunctionComponent<FieldViewProps & { field: CborField & { entries: CborEntry[] } }> = ({
  field,
  value,
  onChange,
  errors,
  remainingRows,
  readOnly,
  label,
  hint,
  occur,
  onRemove,
}) => {
  const rows = value.kind == "rows" ? value.rows : []
  const setRows = (next: CborRow[]) => onChange({ ...value, kind: "rows", rows: next })

  const counts: number[] = []
  const usedKeys = new Set<unknown>()
  const positions = rows.map(({ entry }) => {
    const key = field.entries[entry].key
    if (!readOnly && key?.kind == "fixed") usedKeys.add(literalKey(key.value))
    const position = (counts[entry] ?? 0) + 1
    counts[entry] = position
    return position
  })
  const addable = readOnly ? [] : field.entries
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry, index }) => {
      if (entry.key?.kind == "fixed" && usedKeys.has(literalKey(entry.key.value))) return false
      return entry.occur.max == null || (counts[index] ?? 0) < entry.occur.max
    })

  // the rail marks a group as belonging to the field above it; the root belongs
  // to nothing, so it does not get one
  const members = (
    <div style={label ? styles.nested : styles.rootMembers}>
      {rows.map((row, index) => {
        const entry = field.entries[row.entry]
        if (!entry) return null
        const removable = !readOnly && counts[row.entry] > entry.occur.min
        return (
          <div key={row.id}>
            {entry.key?.kind == "open" && (
              <FieldView field={entry.key.field}
                value={row.key ?? emptyValue(entry.key.field)}
                onChange={next => setRows(rows.map(candidate => candidate.id == row.id ? { ...candidate, key: next } : candidate))}
                errors={errors}
                remainingRows={remainingRows}
                readOnly={readOnly}
                label="key"
              />
            )}
            <FieldView field={entry.value}
              value={row.value}
              onChange={next => setRows(rows.map(candidate => candidate.id == row.id ? { ...candidate, value: next } : candidate))}
              errors={errors}
              remainingRows={remainingRows}
              readOnly={readOnly}
              label={entry.occur.max == 1 ? entry.label : `${entry.label} ${positions[index]}`}
              hint={entry.hint}
              occur={entry.occur}
              onRemove={removable ? () => setRows(rows.filter(candidate => candidate.id != row.id)) : undefined}
            />
          </div>
        )
      })}

      {addable.length > 0 && (
        <div style={styles.chipRow}>
          {addable.map(({ entry, index }) => (
            <button key={index} style={styles.chip}
              title={entry.hint ?? entry.value.type}
              {...rowLimit(childSize(entry) + (counts[index] ? 1 : 0), remainingRows)}
              onClick={() => {
                const next = [...rows, rowOf(entry, index)]
                if (field.kind == "array") next.sort((a, b) => a.entry - b.entry)
                setRows(next)
              }}
            >
              {`+ ${entry.label}`}
            </button>
          ))}
        </div>
      )}
    </div>
  )

  // the root of a shape has no name to put above its members
  if (!label) return members

  return (
    <FieldShell field={field}
      label={label}
      hint={hint}
      occur={occur}
      error={errors?.get(value)}
      onRemove={onRemove}
      below={members}
    />
  )
}

function placeholderOf(field: CborField, encoding: BytesEncoding): string | undefined {
  if (field.kind == "bytes") return encoding == "hex" ? "hex, e.g. 01ff" : encoding
  if (field.kind == "number") return field.integer ? "whole number" : "number"
  return undefined
}
