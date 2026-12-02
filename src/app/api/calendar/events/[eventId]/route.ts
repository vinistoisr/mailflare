import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { calendarEventOverrides, calendarEvents } from "@/db/schema";
import { getEnv } from "@/lib/cloudflare";
import { createCalendarInvitation } from "@/lib/calendar/utils";
import { sendEmail } from "@/lib/email/send";
import { cancellationFile, invitationMessage, sendToAttendees } from "@/lib/calendar/invite-delivery";
import { addedGuests, cancellationRecipients, guestKey, invitationRecipients, normalizeGuests, parseSendUpdates, parseStoredGuests } from "@/lib/calendar/guests";
import type { CalendarEventInput } from "../types";
import type { CalendarEventRouteParams } from "./types";
import { normalizeCalendarColor } from "@/lib/calendar/colors";
import { normalizeReminderMinutes } from "@/lib/calendar/reminder-utils";
import { DEFAULT_REPEAT_DAYS, normalizeCalendarRepeat, normalizeCalendarRepeatDays, normalizeRepeatInterval, normalizeRepeatWeek, normalizeRepeatWeekday, parseCalendarOccurrenceId, parseCalendarRepeatDays, parseExcludedOccurrences } from "@/lib/calendar/recurrence";
import { newId } from "@/lib/ids";
import { getRequestTimeZone, normalizeTimeZone } from "@/lib/time/utils";
import { authorizeCalendarRequest, calendarKeyCanSendInvitations } from "@/lib/calendar/api-auth";
import { buildSplitAnnouncement } from "@/lib/calendar/split-announcement";
import { readJsonObject } from "@/lib/http/request";

export async function PATCH(request: Request, { params }: CalendarEventRouteParams) {
	const env = getEnv();
	const { user, key, error } = await authorizeCalendarRequest(env, request, "calendar:write");
	if (error) return error;
	const { eventId } = await params;
	const occurrence = parseCalendarOccurrenceId(eventId);
	const input = await readJsonObject<CalendarEventInput>(request);
	if (!input) return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
	const startsAt = new Date(input.startsAt);
	const endsAt = new Date(input.endsAt);
	const effectiveFrom = input.effectiveFrom ? new Date(input.effectiveFrom) : occurrence?.startsAt;
	if (!input.title?.trim() || Number.isNaN(startsAt.getTime()) || Number.isNaN(endsAt.getTime()) || endsAt <= startsAt) return NextResponse.json({ error: "Enter a title and valid event times" }, { status: 400 });
	if (effectiveFrom && Number.isNaN(effectiveFrom.getTime())) return NextResponse.json({ error: "Invalid repeat start" }, { status: 400 });
	const db = getDb(env);
	const [existing] = await db.select().from(calendarEvents).where(and(eq(calendarEvents.id, occurrence?.seriesId ?? eventId), eq(calendarEvents.userId, user.id))).limit(1);
	if (!existing) return NextResponse.json({ error: "Event not found" }, { status: 404 });
	// An invitation received by mail is never re-announced to its guests from here.
	const isInboundInvite = existing.responseStatus != null || existing.inviteMessageId != null;
	const timeZone = input.timeZone ? normalizeTimeZone(input.timeZone) : existing.timeZone ?? getRequestTimeZone(request, user.timeZone);
	if (occurrence && (existing.repeat === "none" || occurrence.startsAt < existing.startsAt || (existing.repeatUntil && occurrence.startsAt >= existing.repeatUntil))) return NextResponse.json({ error: "Occurrence not found" }, { status: 404 });
	if (existing.repeat !== "none" && effectiveFrom && existing.repeatUntil && effectiveFrom >= existing.repeatUntil) return NextResponse.json({ error: "No future occurrences remain" }, { status: 404 });
	const attendees = normalizeGuests(input.attendees);
	// The guests the event had before this save: they hold its UID, so they are who hears about changes to it.
	const previousGuests = parseStoredGuests(existing.attendees);
	const sendUpdates = parseSendUpdates(input.sendUpdates);
	// Only a save that could mail someone needs the send permission: "new" mails only guests it adds, and an invitation received by mail mails nobody.
	const couldMail = sendUpdates === "all" ? attendees.length > 0 || previousGuests.length > 0 : sendUpdates === "new" && addedGuests(previousGuests, attendees).length > 0;
	if (couldMail && !isInboundInvite && existing.mailboxId && input.from && !calendarKeyCanSendInvitations(key, existing.mailboxId)) return NextResponse.json({ error: "Sending invitations requires mail send permission for this mailbox" }, { status: 403 });
	const canMail = sendUpdates !== "none" && !!existing.mailboxId && !!input.from && !isInboundInvite;
	const addedKeys = new Set(addedGuests(previousGuests, attendees).map(guestKey));
	const mail = (recipients: string[], kind: (to: string) => "invite" | "update", title: string, description: string, file: (to: string) => ArrayBuffer) =>
		sendToAttendees(recipients, (to) => sendEmail(env, { userId: user.id, mailboxId: existing.mailboxId!, from: input.from!, to, ...invitationMessage(kind(to), title, description), attachments: [{ filename: "invite.ics", type: "text/calendar; charset=utf-8", content: file(to) }] }));
	const inviteErrors: string[] = [];
	if (input.moveOccurrenceToPast) {
		if (!occurrence || existing.repeat === "none" || startsAt >= new Date()) return NextResponse.json({ error: "Choose a past time for this occurrence" }, { status: 400 });
		const excluded = parseExcludedOccurrences(existing.excludedOccurrences);
		if (excluded.includes(occurrence.startsAt.getTime())) return NextResponse.json({ error: "Occurrence already moved" }, { status: 409 });
		const now = new Date();
		const moved = { ...existing, id: newId("evt"), eventSequence: 0, title: input.title.trim(), description: input.description?.trim() ?? "", location: input.location?.trim() ?? "", attendees: JSON.stringify(attendees), color: normalizeCalendarColor(input.color ?? existing.color), repeat: "none" as const, repeatDays: "[]", repeatAnchorDay: null, repeatUntil: null, repeatInterval: 1, repeatWeekday: null, repeatWeek: null, excludedOccurrences: "[]", startsAt, endsAt, createdAt: now, updatedAt: now };
		const newExcluded = [...excluded, occurrence.startsAt.getTime()];
		// Guests track revisions per UID, so the series row moves to the sequence this update carries.
		const seriesSequence = (existing.eventSequence ?? 0) + 1;
		await db.insert(calendarEvents).values(moved);
		await db.update(calendarEvents).set({ excludedOccurrences: JSON.stringify(newExcluded), eventSequence: seriesSequence, updatedAt: now }).where(eq(calendarEvents.id, existing.id));
		if (canMail) {
			// The moved occurrence is a new event for the guests listed now; the series keeps its UID and its own guests.
			const movedRecipients = invitationRecipients(sendUpdates, previousGuests, attendees);
			if (movedRecipients.length) {
				const movedFile = createCalendarInvitation({ title: moved.title, description: moved.description, location: moved.location, startsAt, endsAt, uid: moved.id, organizer: input.from, attendees, sequence: 0, reminderMinutes: moved.reminderMinutes, repeat: "none", repeatDays: [], repeatAnchorDay: null, repeatUntil: null, repeatInterval: 1, repeatWeekday: null, repeatWeek: null, excludedOccurrences: [], overrides: [] });
				inviteErrors.push(...await mail(movedRecipients, (to) => addedKeys.has(guestKey(to)) ? "invite" : "update", moved.title, moved.description, () => movedFile));
			}
			// Everyone who holds the series, including a guest taken off the event now, is told it dropped this occurrence.
			const seriesRecipients = sendUpdates === "all" ? previousGuests : [];
			if (seriesRecipients.length) {
				const seriesOverrides = (await db.select().from(calendarEventOverrides).where(eq(calendarEventOverrides.eventId, existing.id))).map((override) => ({ recurrenceId: new Date(override.occurrenceMs), startsAt: override.startsAt, endsAt: override.endsAt }));
				const seriesFile = createCalendarInvitation({ title: existing.title, description: existing.description, location: existing.location, startsAt: existing.startsAt, endsAt: existing.endsAt, uid: existing.id, organizer: input.from, attendees: previousGuests, sequence: seriesSequence, reminderMinutes: existing.reminderMinutes, repeat: existing.repeat, repeatDays: parseCalendarRepeatDays(existing.repeatDays), repeatAnchorDay: existing.repeatAnchorDay, repeatUntil: existing.repeatUntil, repeatInterval: existing.repeat === "weekdays" ? 1 : normalizeRepeatInterval(existing.repeatInterval), repeatWeekday: existing.repeatWeekday, repeatWeek: existing.repeatWeek, excludedOccurrences: newExcluded, overrides: seriesOverrides });
				inviteErrors.push(...await mail(seriesRecipients, () => "update", existing.title, existing.description, () => seriesFile));
			}
		}
		return NextResponse.json(inviteErrors.length ? { ok: true, inviteErrors: [...new Set(inviteErrors)] } : { ok: true });
	}
	const repeat = normalizeCalendarRepeat(input.repeat ?? existing.repeat);
	const repeatDays = repeat === "weekdays" ? normalizeCalendarRepeatDays(input.repeatDays ?? (existing.repeat === "weekdays" ? parseCalendarRepeatDays(existing.repeatDays) : DEFAULT_REPEAT_DAYS)) : [];
	if (repeat === "weekdays" && repeatDays.length === 0) return NextResponse.json({ error: "Choose at least one weekday" }, { status: 400 });
	const repeatInterval = repeat === "weekdays" ? 1 : (input.repeatInterval !== undefined ? normalizeRepeatInterval(input.repeatInterval) : normalizeRepeatInterval(existing.repeatInterval));
	// A listed-days repeat steps day by day, so its interval is always 1.
	let repeatWeekday = input.repeatWeekday !== undefined ? normalizeRepeatWeekday(input.repeatWeekday) : normalizeRepeatWeekday(existing.repeatWeekday);
	let repeatWeek = input.repeatWeek !== undefined ? normalizeRepeatWeek(input.repeatWeek) : normalizeRepeatWeek(existing.repeatWeek);
	if (repeat !== "monthly") {
		if ((input.repeatWeekday !== undefined && normalizeRepeatWeekday(input.repeatWeekday) != null) || (input.repeatWeek !== undefined && normalizeRepeatWeek(input.repeatWeek) != null)) return NextResponse.json({ error: "Weekday repeats are only valid for monthly events" }, { status: 400 });
		repeatWeekday = null;
		repeatWeek = null;
	} else if ((repeatWeekday == null) !== (repeatWeek == null)) return NextResponse.json({ error: "Set both a weekday and a week for this repeat" }, { status: 400 });
	const repeatAnchorDay = repeat === "monthly" && Number.isInteger(input.repeatAnchorDay) && input.repeatAnchorDay! >= 1 && input.repeatAnchorDay! <= 31 ? input.repeatAnchorDay : repeat === "monthly" ? existing.repeatAnchorDay : null;
	const nextSequence = (existing.eventSequence ?? 0) + 1;
	const event = { ...existing, timeZone, eventSequence: nextSequence, title: input.title.trim(), description: input.description?.trim() ?? "", location: input.location?.trim() ?? "", attendees: JSON.stringify(attendees), color: normalizeCalendarColor(input.color ?? existing.color), repeat, repeatDays: JSON.stringify(repeatDays), repeatAnchorDay, repeatInterval, repeatWeekday, repeatWeek, repeatUntil: repeat === "none" ? null : existing.repeatUntil, reminderMinutes: input.reminderMinutes === undefined ? existing.reminderMinutes : normalizeReminderMinutes(input.reminderMinutes), lastRemindedStart: null, startsAt, endsAt };
	const splitAt = existing.repeat !== "none" ? effectiveFrom : null;
	if (splitAt && splitAt > existing.startsAt) {
		// The fork continues the series at and after the split; an older start would overlap the truncated original.
		if (startsAt < splitAt) return NextResponse.json({ error: "The new series must start at or after the split point" }, { status: 400 });
		const now = new Date();
		const forkId = newId("evt");
		await db.insert(calendarEvents).values({ ...event, id: forkId, eventSequence: 0, createdAt: now, updatedAt: now });
		await db.update(calendarEvents).set({ repeatUntil: splitAt, eventSequence: nextSequence, updatedAt: now }).where(eq(calendarEvents.id, existing.id));
		// Overrides at or after the split belong to the fork; earlier ones stay on the truncated original.
		const stored = await db.select().from(calendarEventOverrides).where(eq(calendarEventOverrides.eventId, existing.id));
		for (const override of stored) {
			if (override.occurrenceMs >= splitAt.getTime()) await db.update(calendarEventOverrides).set({ eventId: forkId, updatedAt: new Date() }).where(and(eq(calendarEventOverrides.eventId, existing.id), eq(calendarEventOverrides.occurrenceMs, override.occurrenceMs)));
		}
		if (canMail) {
			const toOverrides = (rows: typeof stored) => rows.map((override) => ({ recurrenceId: new Date(override.occurrenceMs), startsAt: override.startsAt, endsAt: override.endsAt }));
			const announce = (guests: string[]) => buildSplitAnnouncement({
				original: {
					uid: existing.id, title: existing.title, description: existing.description, location: existing.location,
					startsAt: existing.startsAt, endsAt: existing.endsAt,
					repeat: existing.repeat, repeatDays: parseCalendarRepeatDays(existing.repeatDays), repeatAnchorDay: existing.repeatAnchorDay,
					repeatUntil: splitAt, repeatInterval: existing.repeat === "weekdays" ? 1 : normalizeRepeatInterval(existing.repeatInterval),
					repeatWeekday: existing.repeatWeekday, repeatWeek: existing.repeatWeek,
					reminderMinutes: existing.reminderMinutes, excludedOccurrences: parseExcludedOccurrences(existing.excludedOccurrences),
					overrides: toOverrides(stored.filter((override) => override.occurrenceMs < splitAt.getTime())),
					sequence: nextSequence,
				},
				fork: {
					uid: forkId, title: event.title, description: event.description, location: event.location,
					startsAt: event.startsAt, endsAt: event.endsAt,
					repeat: event.repeat, repeatDays, repeatAnchorDay: event.repeatAnchorDay ?? null,
					repeatUntil: event.repeatUntil, repeatInterval: event.repeatInterval,
					repeatWeekday: event.repeatWeekday, repeatWeek: event.repeatWeek,
					reminderMinutes: event.reminderMinutes, excludedOccurrences: parseExcludedOccurrences(event.excludedOccurrences),
					overrides: toOverrides(stored.filter((override) => override.occurrenceMs >= splitAt.getTime())),
					sequence: 0,
				},
				organizer: input.from!, attendees: guests,
			});
			// Everyone who holds the original series, including a guest taken off the event now, is told it ends at the split.
			const truncationRecipients = sendUpdates === "all" ? previousGuests : [];
			if (truncationRecipients.length) {
				const { truncationFile } = announce(previousGuests);
				inviteErrors.push(...await mail(truncationRecipients, () => "update", existing.title, existing.description, () => truncationFile));
			}
			// The fork is a new event for the guests listed now.
			const forkRecipients = invitationRecipients(sendUpdates, previousGuests, attendees);
			if (forkRecipients.length) {
				const { forkFile } = announce(attendees);
				inviteErrors.push(...await mail(forkRecipients, () => "invite", event.title, event.description, () => forkFile));
			}
		}
		return NextResponse.json(inviteErrors.length ? { ok: true, inviteErrors: [...new Set(inviteErrors)] } : { ok: true });
	}
	await db.update(calendarEvents).set({ title: event.title, description: event.description, location: event.location, attendees: event.attendees, color: event.color, repeat: event.repeat, repeatDays: event.repeatDays, repeatAnchorDay: event.repeatAnchorDay, repeatInterval: event.repeatInterval, repeatWeekday: event.repeatWeekday, repeatWeek: event.repeatWeek, repeatUntil: event.repeatUntil, eventSequence: nextSequence, reminderMinutes: event.reminderMinutes, lastRemindedStart: null, timeZone, startsAt, endsAt, updatedAt: new Date() }).where(eq(calendarEvents.id, existing.id));
	if (canMail) {
		const recipients = invitationRecipients(sendUpdates, previousGuests, attendees);
		if (recipients.length) {
			const overrides = (await db.select().from(calendarEventOverrides).where(eq(calendarEventOverrides.eventId, existing.id))).map((override) => ({ recurrenceId: new Date(override.occurrenceMs), startsAt: override.startsAt, endsAt: override.endsAt }));
			const file = createCalendarInvitation({ title: event.title, description: event.description, location: event.location, startsAt: event.startsAt, endsAt: event.endsAt, uid: existing.id, organizer: input.from, attendees, sequence: nextSequence, reminderMinutes: event.reminderMinutes, repeat: event.repeat, repeatDays, repeatAnchorDay: event.repeatAnchorDay, repeatUntil: event.repeatUntil, repeatInterval: event.repeatInterval, repeatWeekday: event.repeatWeekday, repeatWeek: event.repeatWeek, excludedOccurrences: parseExcludedOccurrences(event.excludedOccurrences), overrides });
			// A guest this save adds is invited; a guest who already had the event gets an update.
			inviteErrors.push(...await mail(recipients, (to) => addedKeys.has(guestKey(to)) ? "invite" : "update", event.title, event.description, () => file));
		}
		// Guests taken off the event hear that it is cancelled for them, described as they knew it before this save.
		const removed = cancellationRecipients(sendUpdates, previousGuests, attendees);
		if (removed.length) {
			const cancelFile = cancellationFile(existing, input.from!, removed);
			inviteErrors.push(...await sendToAttendees(removed, (to) => sendEmail(env, { userId: user.id, mailboxId: existing.mailboxId!, from: input.from!, to, ...invitationMessage("cancel", existing.title), attachments: [{ filename: "invite.ics", type: "text/calendar; charset=utf-8", content: cancelFile }] })));
		}
	}
	return NextResponse.json(inviteErrors.length ? { ok: true, inviteErrors: [...new Set(inviteErrors)] } : { ok: true });
}

export async function DELETE(request: Request, { params }: CalendarEventRouteParams) {
	const env = getEnv();
	const { user, key, error } = await authorizeCalendarRequest(env, request, "calendar:write");
	if (error) return error;
	const { eventId } = await params;
	const occurrence = parseCalendarOccurrenceId(eventId);
	const input = await request.json().catch(() => ({})) as CalendarEventInput;
	const effectiveFrom = input.effectiveFrom ? new Date(input.effectiveFrom) : occurrence?.startsAt;
	if (effectiveFrom && Number.isNaN(effectiveFrom.getTime())) return NextResponse.json({ error: "Invalid repeat start" }, { status: 400 });
	const db = getDb(env);
	const [existing] = await db.select().from(calendarEvents).where(and(eq(calendarEvents.id, occurrence?.seriesId ?? eventId), eq(calendarEvents.userId, user.id))).limit(1);
	if (!existing) return NextResponse.json({ error: "Event not found" }, { status: 404 });
	if (occurrence && (existing.repeat === "none" || occurrence.startsAt < existing.startsAt || (existing.repeatUntil && occurrence.startsAt >= existing.repeatUntil))) return NextResponse.json({ error: "Occurrence not found" }, { status: 404 });
	// Cutting a series short only ever shortens it: a later cut would bring back occurrences that were already removed.
	if (existing.repeat !== "none" && effectiveFrom && existing.repeatUntil && effectiveFrom >= existing.repeatUntil) return NextResponse.json({ error: "No future occurrences remain" }, { status: 404 });
	// An invitation received by mail is never announced to its guests from here; cancelling one only removes the row.
	const isInboundInvite = existing.responseStatus != null || existing.inviteMessageId != null;
	// Deleting has no "new guests" to choose: guests are mailed unless the caller says not to.
	const notify = parseSendUpdates(input.sendUpdates) === "all";
	const guests = parseStoredGuests(existing.attendees);
	if (notify && guests.length > 0 && !isInboundInvite && existing.mailboxId && input.from && !calendarKeyCanSendInvitations(key, existing.mailboxId)) return NextResponse.json({ error: "Sending invitations requires mail send permission for this mailbox" }, { status: 403 });
	const canMail = notify && !isInboundInvite && !!existing.mailboxId && !!input.from && guests.length > 0;
	const inviteErrors: string[] = [];
	if (existing.repeat !== "none" && effectiveFrom && effectiveFrom > existing.startsAt) {
		// Cutting a series short is an update to it: the guests' calendars keep every later occurrence until the series says it ends.
		const nextSequence = (existing.eventSequence ?? 0) + 1;
		await db.update(calendarEvents).set({ repeatUntil: effectiveFrom, eventSequence: nextSequence, updatedAt: new Date() }).where(eq(calendarEvents.id, existing.id));
		if (canMail) {
			const overrides = (await db.select().from(calendarEventOverrides).where(eq(calendarEventOverrides.eventId, existing.id))).filter((override) => override.occurrenceMs < effectiveFrom.getTime()).map((override) => ({ recurrenceId: new Date(override.occurrenceMs), startsAt: override.startsAt, endsAt: override.endsAt }));
			const file = createCalendarInvitation({ title: existing.title, description: existing.description, location: existing.location, startsAt: existing.startsAt, endsAt: existing.endsAt, uid: existing.id, organizer: input.from, attendees: guests, sequence: nextSequence, reminderMinutes: existing.reminderMinutes, repeat: existing.repeat, repeatDays: parseCalendarRepeatDays(existing.repeatDays), repeatAnchorDay: existing.repeatAnchorDay, repeatUntil: effectiveFrom, repeatInterval: existing.repeat === "weekdays" ? 1 : normalizeRepeatInterval(existing.repeatInterval), repeatWeekday: existing.repeatWeekday, repeatWeek: existing.repeatWeek, excludedOccurrences: parseExcludedOccurrences(existing.excludedOccurrences), overrides });
			inviteErrors.push(...await sendToAttendees(guests, (to) => sendEmail(env, { userId: user.id, mailboxId: existing.mailboxId!, from: input.from!, to, ...invitationMessage("update", existing.title, existing.description), attachments: [{ filename: "invite.ics", type: "text/calendar; charset=utf-8", content: file }] })));
		}
		return NextResponse.json(inviteErrors.length ? { ok: true, inviteErrors } : { ok: true });
	}
	await db.delete(calendarEvents).where(eq(calendarEvents.id, existing.id));
	if (canMail) {
		const file = cancellationFile(existing, input.from!, guests);
		inviteErrors.push(...await sendToAttendees(guests, (to) => sendEmail(env, { userId: user.id, mailboxId: existing.mailboxId!, from: input.from!, to, ...invitationMessage("cancel", existing.title), attachments: [{ filename: "invite.ics", type: "text/calendar; charset=utf-8", content: file }] })));
	}
	return NextResponse.json(inviteErrors.length ? { ok: true, inviteErrors } : { ok: true });
}
