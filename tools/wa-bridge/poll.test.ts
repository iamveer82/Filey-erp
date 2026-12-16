import { expect, it } from "vitest";
import crypto from "node:crypto";
import { aesEncryptGCM, hmacSign, proto } from "@whiskeysockets/baileys";
import { readVote } from "./poll.mjs";

const secret = crypto.randomBytes(32);
const me = "971500000001:3@s.whatsapp.net";

/** What the owner's phone sends for a tap: the mirror image of Baileys' decryptPollVote. */
function tap(option: string | null, voter: string, pollId = "poll-1", creator = "971500000001@s.whatsapp.net", key = secret) {
  const sign = Buffer.concat([Buffer.from(pollId), Buffer.from(creator), Buffer.from(voter), Buffer.from("Poll Vote"), new Uint8Array([1])]);
  const encKey = hmacSign(sign, hmacSign(key, new Uint8Array(32), "sha256"), "sha256");
  const encIv = crypto.randomBytes(12);
  const vote = proto.Message.PollVoteMessage.encode({ selectedOptions: option ? [crypto.createHash("sha256").update(option).digest()] : [] }).finish();
  return { encPayload: aesEncryptGCM(vote, encKey, encIv, Buffer.from(`${pollId}\u0000${voter}`)), encIv };
}

it("reads a Yes or No tap from the owner, whichever JID form they voted with", () => {
  const poll = { pollId: "poll-1", secret, creators: [me, "900000000001:3@lid"] };
  expect(readVote(tap("Yes", "971500000002@s.whatsapp.net"), { ...poll, voters: ["971500000002@s.whatsapp.net"] })).toBe("yes");
  expect(readVote(tap("No", "900000000002@lid"), { ...poll, voters: ["971500000002@s.whatsapp.net", "900000000002@lid"] })).toBe("no");
  // Self-chat: the owner votes as the account itself.
  expect(readVote(tap("Yes", "971500000001@s.whatsapp.net"), { ...poll, voters: [me] })).toBe("yes");
});

it("never reads a removed vote, another poll's vote or a vote sealed with another secret", () => {
  const poll = { pollId: "poll-1", secret, creators: [me], voters: ["971500000002@s.whatsapp.net"] };
  expect(readVote(tap(null, "971500000002@s.whatsapp.net"), poll)).toBeNull();
  expect(readVote(tap("Yes", "971500000002@s.whatsapp.net", "poll-0"), poll)).toBeNull();
  expect(readVote(tap("Yes", "971500000002@s.whatsapp.net", "poll-1", undefined, crypto.randomBytes(32)), poll)).toBeNull();
  expect(readVote(tap("Maybe", "971500000002@s.whatsapp.net"), poll)).toBeNull();
});
