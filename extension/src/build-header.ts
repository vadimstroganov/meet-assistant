// The build id every request to the service carries (x-ma-build), so the service knows which extension is talking to
// it. fetch refuses a header value with a line break or a character outside Latin-1 and throws before anything is
// sent: with such an id baked in, the worker would take the service for down on every request and no call would reach
// it. An id a header cannot carry as it is (also one with spaces at its ends, which a header trims, or an overlong one)
// is left out, and the requests go on without it.

import { BUILD_HEADER } from "../../src/recorder/wire-contract";

export const BUILD_ID_MAX = 128;
const HEADER_SAFE = /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/u;

/** The header naming this build, or none for an id no header can hold unchanged. */
export function buildHeaders(build: string): Record<string, string> {
  return build.length <= BUILD_ID_MAX && HEADER_SAFE.test(build) ? { [BUILD_HEADER]: build } : {};
}
