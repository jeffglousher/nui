import { toJson } from "@/utils/editor"
import { Fragment, FunctionComponent, useMemo } from "react"
import TextRow from "../text/TextRow"
import { binaryStringToString } from "../../../utils/string"

const limits = [8, 3, 2]

interface Props {
	text?: string
	binary?: boolean
}

const JsonRow: FunctionComponent<Props> = ({ text, binary }) => {
	const { json, success } = useMemo(
		() => toJson(binary && text ? binaryStringToString(text) : text),
		[text, binary],
	)
	if (!success) return <TextRow text={text} error />

	return <div style={cssBody}><FormatObj json={json} /></div>
}

export default JsonRow

const cssBody: React.CSSProperties = {
	fontSize: 12,
	overflowWrap: "break-word",
	fontFamily: "monospace",
}

function FormatObj({ json, deep = 0 }: { json: unknown, deep?: number }) {
	if (json == null) return <span style={cssNull}>null</span>
	if (typeof json == "number") return <span style={cssNumber}>{json}</span>
	if (typeof json == "boolean") {
		return <span style={json ? cssTrue : cssFalse}>{deep ? (json ? "✔" : "✖") : String(json)}</span>
	}
	if (typeof json == "string") {
		const shown = json.length > 8 ? json.slice(0, 8).replace(/[\uD800-\uDBFF]$/, "") + "…" : json
		return <span style={cssString}>{JSON.stringify(shown)}</span>
	}
	if (deep >= limits.length) return "…"

	const array = Array.isArray(json)
	const keys = Object.keys(json)
	const limit = limits[deep]
	return (
		<span style={{ wordBreak: "break-all" }}>
			<span style={cssBrackets(deep)}>{array ? "[" : "{"}</span>
			{array && keys.length > 2
				? <span style={cssArrayInfo}>…{keys.length}</span>
				: keys.slice(0, limit).map((key, index) => (
					<Fragment key={key}>
						{index > 0 && <span>, </span>}
						{!array && <span>{key}:</span>}
						<FormatObj json={json[key]} deep={deep + 1} />
					</Fragment>
				))}
			{!array && keys.length > limit && ", …"}
			<span style={cssBrackets(deep)}>{array ? "]" : "}"}</span>
		</span>
	)
}


const cssNull: React.CSSProperties = {
	color: "#F374E6",
}
const cssString: React.CSSProperties = {
	color: "#BBFB35",
}
const cssNumber: React.CSSProperties = {
	color: "#10F3F3",
}
const cssTrue: React.CSSProperties = {
	color: "#BBFB35",
}
const cssFalse: React.CSSProperties = {
	color: "#F374E6",
}
const cssArrayInfo: React.CSSProperties = {
	opacity: .5
}
const cssBrackets = (deep: number): React.CSSProperties => {
	return {
		color: [
			null,
			"#10F3F3",
			"#F374E6",
			"#EBFB35",
		][deep % 4]
	}
}
