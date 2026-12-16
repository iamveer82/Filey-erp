import crypto from "node:crypto";
import { decryptPollVote, jidNormalizedUser } from "@whiskeysockets/baileys";
import { POLL_OPTIONS } from "./delivery.mjs";

const hash = (option) => crypto.createHash("sha256").update(option).digest("hex");

/** The owner's single choice on an approval poll: "yes", "no", or null for a removed vote,
 *  an unknown option or a vote that does not decrypt. WhatsApp encrypts each vote to the
 *  poll's secret and to both JIDs, which may be phone JIDs or LIDs, so every pairing is
 *  tried; only one whose AES-GCM tag verifies is read. */
export function readVote(vote, { pollId, secret, creators, voters }) {
  const unique = (jids) => [...new Set(jids.filter(Boolean).map(jidNormalizedUser))];
  for (const creator of unique(creators))
    for (const voter of unique(voters)) {
      let options;
      try {
        options = decryptPollVote(vote, { pollEncKey: secret, pollCreatorJid: creator, pollMsgId: pollId, voterJid: voter }).selectedOptions ?? [];
      } catch {
        continue;
      }
      const picked = options.map((option) => Buffer.from(option).toString("hex"));
      if (picked.length !== 1) return null;
      const choice = POLL_OPTIONS.find((option) => hash(option) === picked[0]);
      return choice ? choice.toLowerCase() : null;
    }
  return null;
}
