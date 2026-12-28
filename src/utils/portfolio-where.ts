// How a message names a silo's part of the store. Pure wording, for the messages of the lots check; it reads and
// writes nothing.
import type { Currency } from "../types.js";

/** `the store (USD)`: the store and the silo, the prefix of every message about the lots of one silo. */
export const portfolioWhere = (currency: Currency): string => `the store (${currency})`;
