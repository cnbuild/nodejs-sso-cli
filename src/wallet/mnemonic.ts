import { validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { AppError } from "../core/errors.js";

const VALID_LENGTHS = [12, 15, 18, 21, 24];
const WORDS = new Set(wordlist);

/**
 * Normalizes a recovery phrase the way BIP-39 wallets do: Unicode NFKD, lower case, single spaces.
 * Throws an AppError that names word positions, never the words themselves.
 */
export function normalizeMnemonic(raw: string | undefined): string {
  if (raw === undefined || !raw.trim()) {
    throw new AppError("MNEMONIC isn't set", 'Copy .env.example to .env and put your 12 words in MNEMONIC="..." (keep the quotes).');
  }
  const phrase = raw.normalize("NFKD").trim().toLowerCase().replace(/\s+/g, " ");
  if (/word\d/.test(phrase)) throw new AppError("MNEMONIC still holds the example placeholder", "Replace it with your own Secret Recovery Phrase.");
  const words = phrase.split(" ");
  if (!VALID_LENGTHS.includes(words.length)) {
    throw new AppError(
      `MNEMONIC has ${words.length} word${words.length === 1 ? "" : "s"}; a recovery phrase has 12 (or 15, 18, 21, 24)`,
      'Separate the words with single spaces and keep the whole phrase inside double quotes.',
    );
  }
  const unknown = words.map((word, index) => (WORDS.has(word) ? 0 : index + 1)).filter(Boolean);
  if (unknown.length) {
    throw new AppError(
      `Word${unknown.length > 1 ? "s" : ""} #${unknown.join(", #")} of MNEMONIC ${unknown.length > 1 ? "aren't" : "isn't"} in the BIP-39 English word list`,
      "Check the spelling against your backup. MetaMask phrases use English words only.",
    );
  }
  if (!validateMnemonic(phrase, wordlist)) {
    throw new AppError(
      "MNEMONIC fails the BIP-39 checksum: a word is wrong or the order is off",
      "Every word is valid on its own, so compare the order and each word against your backup.",
    );
  }
  return phrase;
}

export function wordCount(phrase: string): number {
  return phrase.split(" ").length;
}
