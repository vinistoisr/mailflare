import { createCalendarInvitation } from "./utils";

/** Sends one message per attendee and returns the addresses that failed, so a saved event is never reported as a failed request. */
export async function sendToAttendees(attendees: string[], send: (to: string) => Promise<unknown>): Promise<string[]> {
	const results = await Promise.allSettled(attendees.map((to) => send(to)));
	const failed: string[] = [];
	results.forEach((result, index) => {
		if (result.status !== "rejected") return;
		failed.push(attendees[index]);
		console.warn(`Calendar invitation to ${attendees[index]} failed:`, result.reason instanceof Error ? result.reason.message : result.reason);
	});
	return failed;
}

/** The .ics attachment of a calendar mail. The method is stated in the content type as well as in the file, as RFC 6047 asks, so mail clients offer the right actions. */
export function calendarAttachment(method: "REQUEST" | "CANCEL", content: ArrayBuffer) {
	return { filename: "invite.ics", type: `text/calendar; method=${method}; charset=utf-8`, content };
}

/** The subject and plain-text body of a calendar mail: a first invitation, an update to one already sent, or a cancellation. */
export function invitationMessage(kind: "invite" | "update" | "cancel", title: string, description = ""): { subject: string; text: string } {
	if (kind === "invite") return { subject: `Invitation: ${title}`, text: description || `You are invited to ${title}.` };
	if (kind === "update") return { subject: `Updated invitation: ${title}`, text: description || `This event has been updated: ${title}.` };
	return { subject: `Cancelled: ${title}`, text: `This event has been cancelled: ${title}.` };
}

type StoredEvent = {
	id: string;
	title: string;
	description: string;
	location: string;
	startsAt: Date;
	endsAt: Date;
	eventSequence?: number | null;
};

/** METHOD:CANCEL for a whole event: its UID and a revision above every invitation already sent. */
export function cancellationFile(event: StoredEvent, organizer: string, attendees: string[]): ArrayBuffer {
	return createCalendarInvitation({
		title: event.title, description: event.description, location: event.location, startsAt: event.startsAt, endsAt: event.endsAt,
		uid: event.id, method: "CANCEL", organizer, attendees, sequence: (event.eventSequence ?? 0) + 1, reminderMinutes: null,
		repeat: "none", repeatDays: [], repeatAnchorDay: null, repeatUntil: null, repeatInterval: 1, repeatWeekday: null, repeatWeek: null, excludedOccurrences: [], overrides: [],
	});
}
