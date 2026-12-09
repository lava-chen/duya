import { codingPresentation } from "./projection.js";
import {
  encodeCodingInput,
  readSubmittedTurn,
  readTurnCompletion,
} from "./index.js";

/**
 * Host-side client surface for the Coding Agent.
 *
 * The host loads this module through the manifest's `agent.client` entry with
 * the same integrity and trust gate as a TUI extension, so it never imports
 * `@duya/agent-coding` directly. Export names are the contract the host reads.
 */
export const presentation = codingPresentation;

export const codec = {
  encodeInput: encodeCodingInput,
  turnCompletion: readTurnCompletion,
  submittedTurn: readSubmittedTurn,
};

export default { presentation, codec };
