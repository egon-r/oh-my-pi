import type { ShellCommandRequest, ShellCommandResult } from "@oh-my-pi/pi-natives";
import { errorMessage } from "@oh-my-pi/pi-utils";
import { encodeTerminalImage } from "../utils/terminal-graphics";

export const VIEW_IMAGE_COMMAND = "view-image";

/** Accept only stdin so opening files stays in the shell's normal filesystem and approval path. */
export async function runViewImageCommand({ argv, stdin }: ShellCommandRequest): Promise<ShellCommandResult> {
	if (argv.length !== 1 || argv[0] !== "-") {
		return { stdout: "", stderr: "Usage: base64 < file | view-image -\n", exitCode: 2 };
	}
	try {
		const data = await new Bun.Image(Buffer.from(stdin, "base64"))
			.resize(2000, 2000, { fit: "inside", withoutEnlargement: true })
			.png()
			.toBase64();
		return {
			stdout: await encodeTerminalImage({ type: "image", data, mimeType: "image/png" }),
			stderr: "",
			exitCode: 0,
		};
	} catch (error) {
		return { stdout: "", stderr: `view-image: ${errorMessage(error)}\n`, exitCode: 1 };
	}
}
