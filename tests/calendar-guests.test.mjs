import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = mkdtempSync(join(tmpdir(), "mailflare-calendar-guests-"));
after(() => rmSync(dir, { recursive: true, force: true }));
await build({
	entryPoints: { guests: join(root, "src/lib/calendar/guests.ts"), delivery: join(root, "src/lib/calendar/invite-delivery.ts"), utils: join(root, "src/lib/calendar/utils.ts") },
	outdir: dir, outExtension: { ".js": ".mjs" }, bundle: true, platform: "node", format: "esm", logLevel: "silent",
	alias: { "@": join(root, "src") },
});
const guests = await import(pathToFileURL(join(dir, "guests.mjs")).href);
const { invitationMessage, cancellationFile, calendarAttachment } = await import(pathToFileURL(join(dir, "delivery.mjs")).href);
const { createCalendarInvitation } = await import(pathToFileURL(join(dir, "utils.mjs")).href);

const ana = "ana@example.com";
const bob = "bob@example.com";

test("guest entries become bare addresses, de-duplicated without regard to case", () => {
	assert.deepEqual(guests.normalizeGuests(["Ana <ana@example.com>", "ANA@example.com", " bob@example.com ", "not-an-address", 7, "a b@x.com"]), [ana, bob]);
	assert.deepEqual(guests.normalizeGuests("ana@example.com"), [], "a non-array is no guests");
	assert.equal(guests.normalizeGuestAddress("Ana <ana@example.com>"), ana);
	assert.equal(guests.normalizeGuestAddress("ana@example"), null);
});

test("stored guests are read from the attendees column, and a bad column is no guests", () => {
	assert.deepEqual(guests.parseStoredGuests('["Ana@x.com","ana@x.com","oops"]'), ["Ana@x.com"]);
	assert.deepEqual(guests.parseStoredGuests("{not json"), []);
	assert.deepEqual(guests.parseStoredGuests(null), []);
});

test("a missing or unknown mode keeps the old behaviour of mailing everyone", () => {
	assert.equal(guests.parseSendUpdates(undefined), "all");
	assert.equal(guests.parseSendUpdates("everyone"), "all");
	assert.equal(guests.parseSendUpdates("new"), "new");
	assert.equal(guests.parseSendUpdates("none"), "none");
});

test("added and removed guests compare without regard to case", () => {
	assert.deepEqual(guests.addedGuests([ana], ["ANA@example.com", bob]), [bob]);
	assert.deepEqual(guests.removedGuests([ana, bob], ["ANA@example.com"]), [bob]);
	assert.deepEqual(guests.addedGuests([], []), []);
});

test("who is mailed for each mode", () => {
	const after = ["ANA@example.com", bob, "cy@example.com"];
	assert.deepEqual(guests.invitationRecipients("all", [ana, bob], after), ["ANA@example.com", bob, "cy@example.com"]);
	assert.deepEqual(guests.invitationRecipients("new", [ana, bob], after), ["cy@example.com"]);
	assert.deepEqual(guests.invitationRecipients("none", [ana, bob], after), []);
	assert.deepEqual(guests.invitationRecipients("new", [], after), ["ANA@example.com", bob, "cy@example.com"], "every guest is new on a new event");
	assert.deepEqual(guests.invitationRecipients("new", [ana, bob], [bob]), [], "removing a guest adds nobody");
});

test("guests taken off the event are told only when the save mails everyone", () => {
	assert.deepEqual(guests.cancellationRecipients("all", [ana, bob], [ana]), [bob]);
	assert.deepEqual(guests.cancellationRecipients("new", [ana, bob], [ana]), []);
	assert.deepEqual(guests.cancellationRecipients("none", [ana, bob], [ana]), []);
});

test("what to ask before a save: nothing when nobody would be emailed", () => {
	assert.equal(guests.sendPrompt({ created: true, previous: [], next: [], detailsChanged: true }), null, "no guests");
	assert.equal(guests.sendPrompt({ created: false, previous: [ana], next: [ana], detailsChanged: false }), null, "colour or reminder only");
	assert.deepEqual(guests.sendPrompt({ created: true, previous: [], next: [ana], detailsChanged: true }), { created: true, total: 1, added: 1, removed: 0 });
	assert.deepEqual(guests.sendPrompt({ created: false, previous: [ana], next: [ana, bob], detailsChanged: false }), { created: false, total: 2, added: 1, removed: 0 }, "a new guest alone is worth asking about");
	assert.deepEqual(guests.sendPrompt({ created: false, previous: [ana], next: [ana], detailsChanged: true }), { created: false, total: 1, added: 0, removed: 0 });
	assert.deepEqual(guests.sendPrompt({ created: false, previous: [ana, bob], next: [], detailsChanged: false }), { created: false, total: 0, added: 0, removed: 2 }, "guests taken off with none left still need telling");
});

test("the mail for a first invitation, an update and a cancellation", () => {
	assert.deepEqual(invitationMessage("invite", "Planning"), { subject: "Invitation: Planning", text: "You are invited to Planning." });
	assert.deepEqual(invitationMessage("update", "Planning"), { subject: "Updated invitation: Planning", text: "This event has been updated: Planning." });
	assert.deepEqual(invitationMessage("cancel", "Planning", "Ignored"), { subject: "Cancelled: Planning", text: "This event has been cancelled: Planning." });
	assert.equal(invitationMessage("update", "Planning", "Bring the draft").text, "Bring the draft");
});

test("a cancellation file keeps the event's UID and raises the revision above every invitation sent", () => {
	const startsAt = new Date("2026-12-03T18:00:00Z");
	const event = { id: "evt_1", title: "Planning", description: "", location: "", startsAt, endsAt: new Date("2026-12-03T19:00:00Z"), eventSequence: 2 };
	const file = new TextDecoder().decode(cancellationFile(event, "me@example.com", [ana])).replaceAll("\r\n ", "");
	assert.match(file, /METHOD:CANCEL/);
	assert.match(file, /UID:evt_1@mailflare/);
	assert.match(file, /SEQUENCE:3/);
	assert.match(file, /ORGANIZER[^\r\n]*mailto:me@example\.com/);
	assert.match(file, /ATTENDEE[^\r\n]*mailto:ana@example\.com/);
	assert.doesNotMatch(file, /RRULE/);
	const fresh = new TextDecoder().decode(cancellationFile({ ...event, eventSequence: null }, "me@example.com", [ana]));
	assert.match(fresh, /SEQUENCE:1/);
});

test("the method is in the attachment's content type as well as in the file", () => {
	const content = new ArrayBuffer(0);
	assert.deepEqual(calendarAttachment("REQUEST", content), { filename: "invite.ics", type: "text/calendar; method=REQUEST; charset=utf-8", content });
	assert.equal(calendarAttachment("CANCEL", content).type, "text/calendar; method=CANCEL; charset=utf-8");
});

test("a cancellation does not ask the guest to reply; an invitation still does", () => {
	const startsAt = new Date("2026-12-03T18:00:00Z");
	const base = { title: "Planning", description: "", location: "", startsAt, endsAt: new Date("2026-12-03T19:00:00Z"), uid: "evt_1", organizer: "me@example.com", attendees: [ana], sequence: 0, reminderMinutes: null, repeat: "none", repeatDays: [], repeatAnchorDay: null, repeatUntil: null, repeatInterval: 1, repeatWeekday: null, repeatWeek: null, excludedOccurrences: [], overrides: [] };
	const decode = (file) => new TextDecoder().decode(file).replaceAll("\r\n ", "");
	const cancel = decode(createCalendarInvitation({ ...base, method: "CANCEL" }));
	assert.match(cancel, /ATTENDEE;ROLE=REQ-PARTICIPANT:mailto:ana@example\.com/);
	assert.doesNotMatch(cancel, /RSVP|NEEDS-ACTION/);
	const request = decode(createCalendarInvitation({ ...base, method: "REQUEST" }));
	assert.match(request, /ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:ana@example\.com/);
});

test("'new guests only' is offered whenever it differs from 'everyone'", () => {
	const offered = (prompt) => guests.offersNewGuestsOnly(prompt);
	assert.equal(offered({ created: false, total: 2, added: 1, removed: 0 }), true, "some guests are not new");
	assert.equal(offered({ created: false, total: 1, added: 1, removed: 0 }), false, "every guest is new and nobody was removed: same as everyone");
	assert.equal(offered({ created: false, total: 1, added: 1, removed: 1 }), true, "everyone also tells the removed guest");
	assert.equal(offered({ created: false, total: 1, added: 0, removed: 1 }), false, "nobody is new");
	assert.equal(offered({ created: true, total: 2, added: 2, removed: 0 }), false, "a new event has no 'new' choice");
	assert.equal(offered({ created: false, deleting: true, total: 2, added: 1, removed: 0 }), false, "a delete has no 'new' choice");
});
