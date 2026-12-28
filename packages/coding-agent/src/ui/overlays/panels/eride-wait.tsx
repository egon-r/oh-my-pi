/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * A question or approval eride holds (see `eride-ask.ts`): the TUI's dialog is built, so its countdown runs,
 * but one status line stands in its place until the user asks to answer here or eride cannot show it.
 */
import type { JSXNode, UiNode } from "@oh-my-pi/pi-tui";
import type { ErideHold } from "../../../eride-ask";
import { getKeybindings } from "../../../config/keybindings/keybindings";
import { formatKeyHint } from "../../keys/hints";

export function ErideWait(props: { hold: ErideHold; dialog: UiNode; notice?: () => string | undefined }): JSXNode {
	const line = (): string => {
		const key = getKeybindings().keysFor("app.thinking.cycle")[0];
		return key
			? `waiting for your answer in eride · ${formatKeyHint(key)} answers here`
			: "waiting for your answer in eride";
	};
	return (
		<col role="omp.eride">
			{() =>
				props.hold.held() ? (
					<col key="wait">
						<text text={line()} tone="muted" />
						{() => {
							const notice = props.notice?.();
							return notice ? <text text={notice} tone="warning" /> : undefined;
						}}
					</col>
				) : (
					props.dialog
				)
			}
		</col>
	);
}
