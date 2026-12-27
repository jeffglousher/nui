import { useState, useEffect, useMemo, useRef, useSyncExternalStore } from "react"
import { CborDecodedData, CddlSchema } from "@/types/Cbor"
import { decodeAndValidateCbor, getRulesFromSchema, schemaId } from "@/utils/cbor"
import { getTopicCache, probeSchemas, rememberedFor, resolveCbor } from "@/utils/cbor/resolve"
import cddlSo from "@/stores/cddl"
import { useStore } from "@priolo/jon"

interface UseCddlSchemaReturn {
  schemas: CddlSchema[]
  selectedSchemaId: string
  selectedRule: string
  selectionError?: string
  decodedData: CborDecodedData | null
  isLoadingSchemas: boolean
  schemaLoadError?: string
  showSchemaControls: boolean
  availableRules: string[]
  selectedSchema: CddlSchema | undefined
  setSelectedSchemaId: (id: string) => void
  setSelectedRule: (rule: string) => void
  setShowSchemaControls: (show: boolean) => void
  refreshSchemas: () => Promise<void>
  autoDetectRule: () => void
}

interface Selection {
  id: string
  rule: string
  payload?: string
  subject?: string
}

export function useCddlPreference(subject?: string) {
  const cache = getTopicCache()
  useSyncExternalStore(cache.subscribe, () => cache.preferred(subject))
}

export function useCddlSchema(binaryData?: string, subject?: string): UseCddlSchemaReturn {
  
  const { schemas, isLoading: isLoadingSchemas, error: schemaLoadError } = useStore(cddlSo)
  const [selection, setSelection] = useState<Selection | null>(null)
  const [showSchemaControls, setShowSchemaControls] = useState(false)

  // Keep an explicit choice when typing a subject, but reset it on a new message.
  const messageSubject = binaryData ? subject : undefined
  const manual = selection?.payload === binaryData && selection?.subject === messageSubject ? selection : null
  useEffect(() => {
    if (selection && !manual) {
      setSelection(null)
      setShowSchemaControls(false)
    }
  }, [selection, manual])

  useCddlPreference(manual ? undefined : subject)
  const automatic = !manual && binaryData ? resolveCbor(binaryData, schemas, subject) : undefined
  const suggested = automatic ?? (!manual && !binaryData ? rememberedFor(subject, schemas) : undefined)
  const findSchema = (id: string) => schemas.find(schema => schemaId(schema) === id)
  // Keep a remembered rule blocked while its file is broken (including across remounts),
  // and release it immediately if the preference itself is cleared.
  const pref = !manual && !binaryData ? getTopicCache().preferred(subject) : undefined
  const activeRemembered = useRef<{ id: string, rule: string, subject?: string } | null>(null)
  if (!pref || activeRemembered.current?.subject !== subject) activeRemembered.current = null
  if (pref && suggested) {
    activeRemembered.current = { id: schemaId(suggested.schema), rule: suggested.rule, subject }
  }
  const brokenPref = pref && findSchema(pref.schema)?.error
    ? { id: pref.schema, rule: pref.messageType }
    : null
  const active = manual ?? activeRemembered.current ?? brokenPref
  const selectedSchema = active ? findSchema(active.id) : suggested?.schema
  const selectedSchemaId = selectedSchema ? schemaId(selectedSchema) : ""
  const availableRules = selectedSchema ? getRulesFromSchema(selectedSchema) : []
  // A temporarily unreadable file has no usable rules. Retain the choice for recovery.
  const rule = active?.rule ?? suggested?.rule
  const selectedRule = availableRules.includes(rule) ? rule : ""
  const selectionError = active?.id && !selectedRule
    ? selectedSchema?.error || `Cannot check ${active.id}${rule ? ' / ' + rule : ''}. Select a type or clear the schema.`
    : undefined

  const choose = (id: string, rule: string) => {
    setSelection({ id, rule, payload: binaryData, subject: messageSubject })
    if (binaryData) setShowSchemaControls(true)
  }

  const chooseSchema = (id: string) => {
    const schema = findSchema(id)
    choose(id, schema ? getRulesFromSchema(schema)[0] ?? "" : "")
  }

  const autoDetectRule = () => {
    if (!binaryData) return
    const found = probeSchemas(binaryData, schemas, subject)
    if (found) choose(schemaId(found.schema), found.rule)
  }

  const decodedData = useMemo(() => {
    if (!binaryData) return null
    return automatic?.decoded ?? decodeAndValidateCbor(binaryData, selectedSchema, selectedRule || undefined)
  }, [automatic, binaryData, selectedSchema, selectedRule])

  // Reloading files or changing a preference in another card only refreshes the display.
  const learned = useRef<{ subject: string, payload: string }>(null)
  useEffect(() => {
    if (learned.current?.subject === subject && learned.current?.payload === binaryData) return
    learned.current = null
    if (!automatic || !subject || !schemas.some(schema => !schema.error)) return
    learned.current = { subject, payload: binaryData }
    if (automatic.fromCache) return
    const cache = getTopicCache()
    if (automatic.decoded.valid) cache.onSuccessfulDecode(subject, schemaId(automatic.schema), automatic.rule)
    else if (automatic.cacheStale) cache.onDecodeFailed(subject)
  }, [binaryData, subject, automatic, schemas])

  // Trying another file says nothing about the remembered rule. Learn only a confirmed match.
  const showControls = (show: boolean) => {
    if (!show && manual && subject && decodedData?.valid) {
      getTopicCache().onSuccessfulDecode(subject, selectedSchemaId, selectedRule)
    }
    setShowSchemaControls(show)
  }

  return {
    schemas,
    selectedSchemaId,
    selectedRule,
    selectionError,
    decodedData,
    isLoadingSchemas,
    schemaLoadError,
    showSchemaControls,
    availableRules,
    selectedSchema,
    setSelectedSchemaId: chooseSchema,
    setSelectedRule: rule => choose(selectedSchemaId, rule),
    setShowSchemaControls: showControls,
    refreshSchemas: cddlSo.refresh,
    autoDetectRule,
  }
}
